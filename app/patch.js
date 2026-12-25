// Patch the app.asar of a Claude.app copy so Code sessions can run on another
// subscription (see hook.js). Usage: node patch.js "/path/to/Claude copy.app"
// Every edit must match exactly once; otherwise exit non-zero and touch nothing.
const asar = require("@electron/asar");
const { patchIdleDefault, patchIdleConfig, patchIdleRemoteChange } = require("./idle.js");
const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { execFileSync } = require("child_process");

// Everything that runs inside the patched app is copied into its app.asar (the repo folder is
// writable by any process of the user, the signed bundle is not). build.sh's stamp covers these too.
const BUNDLED = ["hook.js", "logic.js", "idle.js", "tokens.js", "swap.js", "move.js", "slots.js", "newchat.js", "next.js"];
const BUNDLE_DIR = "cc-accounts";

// Hash of everything that decides what a build looks like: this patcher and the bundled files.
function stampOf(dir) {
  const h = crypto.createHash("sha256");
  for (const f of ["patch.js", ...BUNDLED]) h.update(f).update("\0").update(fs.readFileSync(path.join(dir, f))).update("\0");
  return h.digest("hex").slice(0, 16);
}

// The only file of `files` that satisfies `test`; none or several is a failed build, not a guess.
function pickOne(files, test, what) {
  const hits = files.filter(test);
  if (hits.length !== 1) throw new Error(`${what}: expected 1 chunk, got ${hits.length}`);
  return hits[0];
}

// The hook is a thing the user relies on: when it cannot load, say so (hook.log + one dialog) instead of
// letting every session quietly run on the desktop login.
function hookLoader(appDir) {
  return `try{globalThis.__ccAppDir=${JSON.stringify(appDir)};require(require("path").join(__dirname,${JSON.stringify(BUNDLE_DIR + "/hook.js")}))}catch(e){` +
    `let m="Claude Accounts: the hook did not load, so every session runs on the desktop login. "+(e&&e.message);console.error(m,e);` +
    `try{let f=require("fs"),h=process.env.CLAUDE_ACCOUNTS_HOME||require("path").join(require("os").homedir(),".claude-accounts");f.mkdirSync(h+"/state",{recursive:true});f.appendFileSync(h+"/state/hook.log",new Date().toISOString()+" HOOK FAILED TO LOAD: "+(e&&e.stack)+"\\n")}catch(w){console.error("hook.log",w)}` +
    `try{let E=require("electron");E.app.whenReady().then(()=>E.dialog.showErrorBox("Claude Accounts",m))}catch(w){console.error("hook dialog",w)}}`;
}

// The token-keeper call goes through hook.js (__ccTrack), which picks the account first; without the hook it
// is the app's own call.
function patchSpawn(src, { SID, CWD, ENV, START }) {
  return once(src, /(?<![.\w$])([\w$]+)=this\.deps\.cliOAuthTokenKeeper\(\)\.trackCliOAuthToken\(/,
    (m, result) => `${result}=(globalThis.__ccAcct?.(${SID},${CWD},${ENV},${START}),globalThis.__ccTrack??((s,e,k,...a)=>k.trackCliOAuthToken(...a)))(${SID},${ENV},this.deps.cliOAuthTokenKeeper(),`, "token keeper");
}

if (require.main !== module) {
  module.exports = { stampOf, pickOne, BUNDLED, hookLoader, patchSpawn };
  return;
}
if (process.argv[2] === "--stamp") { console.log(stampOf(__dirname)); process.exit(0); }

const app = process.argv[2];
const res = path.join(app, "Contents/Resources");
const archive = path.join(res, "app.asar");

function once(src, re, replace, what) {
  const hits = src.match(new RegExp(re.source, re.flags.includes("g") ? re.flags : re.flags + "g"));
  if (!hits || hits.length !== 1) throw new Error(`${what}: expected 1 match, got ${hits ? hits.length : 0}`);
  return src.replace(re, replace);
}

const work = fs.mkdtempSync(path.join(os.tmpdir(), "ccacct-"));
const fail = (e) => { fs.rmSync(work, { recursive: true, force: true }); console.error(e && e.message); process.exit(1); };
try {
const dir = path.join(work, "app");
asar.extractAll(archive, dir);
const build = path.join(dir, ".vite/build");

// 1. Load the hook first thing in the main process.
const pre = path.join(build, "index.pre.js");
let s = fs.readFileSync(pre, "utf8");
s = once(s, /^"use strict";/, () => `"use strict";${hookLoader(__dirname)}`, "hook load");
fs.writeFileSync(pre, s);
fs.mkdirSync(path.join(build, BUNDLE_DIR));
for (const f of BUNDLED) fs.copyFileSync(path.join(__dirname, f), path.join(build, BUNDLE_DIR, f));

// 2. Session spawn: pick the account, and keep the desktop's own token out.
const chunks = fs.readdirSync(build).filter((f) => f.endsWith(".js")).map((f) => path.join(build, f));
const read = (f) => fs.readFileSync(f, "utf8");
const spawnFile = pickOne(chunks, (f) => read(f).includes("this.deps.buildSessionEnv("), "spawn chunk");
s = fs.readFileSync(spawnFile, "utf8");
const envM = s.match(/\{env:([\w$]+),secrets:[\w$]+[^}]*\}[^;]*?=await Promise\.all\(\[[^;]*?this\.deps\.buildSessionEnv\(([\w$]+),/);
if (!envM) throw new Error("env/session names not found");
const [, ENV, SID] = envM;
const cwdM = s.match(/\{cwd:([\w$]+),model:[^,]*\|\|"default",/);
if (!cwdM) throw new Error("cwd name not found");
const CWD = cwdM[1];
// The app's own argument of the start: it tells who is starting the chat.
const startM = s.match(/async buildStartSdkOptions\(([\w$]+)\)\{let\{sessionId:/);
if (!startM) throw new Error("start argument name not found");
s = patchSpawn(s, { SID, CWD, ENV, START: startM[1] });
// Older bundled CLIs (< 2.1.312) get the token keeper pushed through options.getOAuthToken after the env is built.
s = once(s, /([\w$]+\.getOAuthToken)=this\.deps\.cliOAuthTokenKeeper\(\)\.trackCliOAuthToken\(/,
  `$1=globalThis.__ccAcctOv?.(${SID})?void 0:this.deps.cliOAuthTokenKeeper().trackCliOAuthToken(`, "token keeper (older CLI)");
// Newer bundled CLIs (>= 2.1.326) get the desktop's token into the env only here, after the env is built:
// hand it to the hook, which keeps it to probe the desktop login's limits.
s = once(s, /spawnToken:([\w$]+)\.CLAUDE_CODE_OAUTH_TOKEN,everyday:!1\}/,
  "spawnToken:globalThis.__ccDesktopToken?.($1.CLAUDE_CODE_OAUTH_TOKEN)??$1.CLAUDE_CODE_OAUTH_TOKEN,everyday:!1}", "desktop token (newer CLI)");
s = once(s, new RegExp(`getHostAuthToken:([\\w$]+\\.[\\w$]+)\\(\\{spawnEnv:${ENV.replace(/\$/g, "\\$")},`),
  `getHostAuthToken:globalThis.__ccAcctOv?.(${SID})?void 0:$1({spawnEnv:${ENV},`, "host auth");
// One Code session folder for every login, so switching account hides nothing.
s = once(s, /getStorageDir\(\)\{return!this\.deps\.state\.currentAccountId\|\|!this\.deps\.state\.currentOrgId\?null:\(0,([\w$]+)\.join\)\(this\.deps\.userDataPath\(\),this\.deps\.baseDir\(\),this\.deps\.state\.currentAccountId,this\.deps\.state\.currentOrgId\)\}/,
  "getStorageDir(){return!this.deps.state.currentAccountId||!this.deps.state.currentOrgId?null:(0,$1.join)(this.deps.userDataPath(),this.deps.baseDir(),...(globalThis.__ccStore?.()??[this.deps.state.currentAccountId,this.deps.state.currentOrgId]))}", "session store");
// The app's own quiet restart of a session's process (used to apply a new output style:
// waits until the session is idle, keeps typed input, no "interrupted" notice). Exposed so a
// switch of subscription restarts the session onto it (hook.js restartPending).
const mgrFile = pickOne(chunks, (f) => /refreshOutputStyles:\(\.\.\.([\w$]+)\)=>this\.refreshOutputStyles\(\.\.\.\1\)/.test(f === spawnFile ? s : read(f)), "session manager chunk");
let m = mgrFile === spawnFile ? s : fs.readFileSync(mgrFile, "utf8");
m = once(m, /refreshOutputStyles:\(\.\.\.([\w$]+)\)=>this\.refreshOutputStyles\(\.\.\.\1\)/,
  // __ccRestartWhy: refreshOutputStyles answers false for several reasons; this names the first that applies (for the hook's log).
  `refreshOutputStyles:(globalThis.__ccManager=this,globalThis.__ccRestart=(sid)=>this.refreshOutputStyles(sid),globalThis.__ccRestartWhy=(sid)=>{let n=this.sessions.get(sid);return!n?"gone":n.isArchived?"archived":n.sshConfig||n.backend?.kind!=="local"?"not a local session":n.remoteControlEnabled?"remote control on":n.isRunning||n.pendingCycle?"busy":"blocked (input pending, unsaved work or another restart)"},` +
  // __ccRcLive / __ccRcOn: which sessions have Remote Control on now, and the app's own switch to turn it on
  // (the one the session's toggle uses), so hook.js turns it back on after a restart for exactly those sessions.
  `globalThis.__ccRcLive=()=>[...this.sessions.values()].filter(n=>(n.remoteControlEnabled===!0||n.remoteControlConnecting===!0)&&!n.isArchived).map(n=>n.sessionId),` +
  // A session whose process is not running is started first, the way the app's own restore after an update does
  // (warmSession with warmTrigger "launch_quit_resume"): Remote Control refuses a session without one.
  `globalThis.__ccRcOn=async(sid)=>{let n=this.sessions.get(sid);if(!n)return{ok:!1,error:"gone"};if(n.isArchived)return{ok:!1,error:"archived"};if(n.query==null){if(!this.sessionLifecycle?.warmSession)return{ok:!1,error:"cannot start the session: sessionLifecycle.warmSession is missing"};await this.sessionLifecycle.warmSession(sid,{warmTrigger:"launch_quit_resume"})}return this.toggleRemoteControl(sid,!0,{inThisApp:!0})},` +
  // __ccSay: a message into a local session as the person's own turn, the call the composer's send ends in
  // (LocalSessions.sendMessage -> manager.sendMessage with initiator "user"); "unpressed" because nobody pressed Enter.
  // hook.js feeds it from state/say (the Telegram answer of call-stas), so it works with the screen locked.
  `globalThis.__ccSay=async(sid,text)=>{let n=this.sessions.get(sid);if(!n)return{ok:!1,error:"gone"};if(n.isArchived)return{ok:!1,error:"archived"};if(n.query==null){if(!this.sessionLifecycle?.warmSession)return{ok:!1,error:"cannot start the session: sessionLifecycle.warmSession is missing"};await this.sessionLifecycle.warmSession(sid,{warmTrigger:"launch_quit_resume"})}let r=await this.sendMessage(sid,text,void 0,{initiator:"user",unpressed:!0});return r&&r.delivered?{ok:!0}:{ok:!1,error:(r&&r.reason)||"not delivered"}},` +
  `(...$1)=>this.refreshOutputStyles(...$1))`, "quiet restart");
if (mgrFile === spawnFile) s = m; else fs.writeFileSync(mgrFile, m);
fs.writeFileSync(spawnFile, s);

// 2b. Pause idle normal sessions after 30 minutes (the server flag says never), except with Remote Control on.
const idleDefaultFile = pickOne(chunks, (f) => /function [\w$]+\(([\w$]+)\)\{(?:if\(\1\.(?:unused|unattended)\)(?:\{[^{}]*\}|return [\w$]+;)){2}let/.test(read(f)), "idle default chunk");
fs.writeFileSync(idleDefaultFile, patchIdleDefault(fs.readFileSync(idleDefaultFile, "utf8"), once));
const idleConfigFile = pickOne(chunks, (f) => /idleTimeoutMs:[\w$]+=>\{let [\w$]+=[\w$]+===void 0\?void 0:[\w$]+\.held\(/.test(read(f)), "idle config chunk");
fs.writeFileSync(idleConfigFile, patchIdleConfig(fs.readFileSync(idleConfigFile, "utf8"), once));

// 2c. Remote Control switched on later takes the idle timer off the session; switched off arms it again.
const rcFile = pickOne(chunks, (f) => /emitSessionUpdated\([\w$]+\)\{this\.sessionUpdates\.announce\(/.test(read(f)), "session update chunk");
fs.writeFileSync(rcFile, patchIdleRemoteChange(fs.readFileSync(rcFile, "utf8"), once));

// 3. This copy must never update itself (an update would drop the patch);
//    build.sh rebuilds it from the official /Applications/Claude.app instead.
const updFile = pickOne(chunks, (f) => /installed:[\w$]+\(\),disabledByPolicy:/.test(read(f)), "updater chunk");
s = fs.readFileSync(updFile, "utf8");
const INSTALLED = s.match(/installed:([\w$]+)\(\),disabledByPolicy:/)[1];
s = once(s, new RegExp(`function ${INSTALLED.replace(/\$/g, "\\$")}\\(\\)\\{`), () => `function ${INSTALLED}(){return!1;`, "updater off");
fs.writeFileSync(updFile, s);

// 4. Repack with the same files left outside the archive, and fix the integrity hash.
const unpackedBefore = listUnpacked(archive + ".unpacked");
const out = path.join(work, "app.asar");
const patterns = [...new Set(unpackedBefore.map((p) => "*" + (path.extname(p) || path.basename(p))))];
asar.createPackageWithOptions(dir, out, { unpack: `{${patterns.join(",")}}` }).then(() => {
  const unpackedAfter = listUnpacked(out + ".unpacked");
  if (unpackedAfter.join("\n") !== unpackedBefore.join("\n")) {
    throw new Error(`unpacked set differs:\nbefore ${unpackedBefore.join(" ")}\nafter ${unpackedAfter.join(" ")}`);
  }
  // asar writes the unpacked files without their modes; node-pty's spawn-helper must stay executable
  // or every terminal in the app dies with "posix_spawn failed: Permission denied".
  for (const p of unpackedBefore) {
    fs.chmodSync(path.join(out + ".unpacked", p), fs.statSync(path.join(archive + ".unpacked", p)).mode & 0o777);
  }
  fs.rmSync(archive + ".unpacked", { recursive: true });
  fs.renameSync(out + ".unpacked", archive + ".unpacked");
  fs.copyFileSync(out, archive);
  const hash = crypto.createHash("sha256").update(asar.getRawHeader(archive).headerString).digest("hex");
  execFileSync("/usr/libexec/PlistBuddy", ["-c", `Set :ElectronAsarIntegrity:Resources/app.asar:hash ${hash}`, path.join(app, "Contents/Info.plist")]);
  fs.rmSync(work, { recursive: true, force: true });
  console.log(`patched: ${path.basename(spawnFile)} (env=${ENV} sid=${SID} cwd=${CWD}), updater ${INSTALLED}()`);
}).catch(fail);
} catch (e) { fail(e); }

function listUnpacked(root) {
  const outList = [];
  (function walk(d) {
    if (!fs.existsSync(d)) return;
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      e.isDirectory() ? walk(p) : outList.push(path.relative(root, p));
    }
  })(root);
  return outList.sort();
}
