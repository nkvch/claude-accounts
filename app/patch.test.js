const { test } = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const asar = require("@electron/asar");
const { spawnSync } = require("child_process");
const { stampOf, pickOne, BUNDLED, hookLoader, patchSpawn } = require("./patch.js");

const tmp = (p) => fs.mkdtempSync(path.join(os.tmpdir(), p));

test("pickOne: no match and several matches both fail, exactly one is returned", () => {
  const files = ["a.js", "b.js", "c.js"];
  assert.strictEqual(pickOne(files, (f) => f === "b.js", "x"), "b.js");
  assert.throws(() => pickOne(files, () => false, "x"), /0/);
  assert.throws(() => pickOne(files, (f) => f !== "a.js", "x"), /2/);
});

test("rebuild stamp changes with every bundled file and with the patcher, not with unrelated files", () => {
  const dir = tmp("ccstamp-");
  for (const f of ["patch.js", ...BUNDLED]) fs.writeFileSync(path.join(dir, f), `// ${f}\n`);
  const base = stampOf(dir);
  fs.writeFileSync(path.join(dir, "acct"), "unrelated");
  assert.strictEqual(stampOf(dir), base);
  for (const f of ["patch.js", ...BUNDLED]) {
    const p = path.join(dir, f);
    const before = fs.readFileSync(p);
    fs.appendFileSync(p, "// changed\n");
    assert.notStrictEqual(stampOf(dir), base, `${f} does not count`);
    fs.writeFileSync(p, before);
    assert.strictEqual(stampOf(dir), base);
  }
});

test("patch fails loudly on two matching chunks, leaves the app alone and cleans its temp dir", async () => {
  const root = tmp("ccpatch-");
  const src = path.join(root, "src/.vite/build");
  fs.mkdirSync(src, { recursive: true });
  fs.writeFileSync(path.join(src, "index.pre.js"), '"use strict";var a=1;');
  const spawnLike = "class X{m(){this.deps.buildSessionEnv(1)}}";
  fs.writeFileSync(path.join(src, "one.js"), spawnLike);
  fs.writeFileSync(path.join(src, "two.js"), spawnLike);
  const app = path.join(root, "Fake.app");
  fs.mkdirSync(path.join(app, "Contents/Resources"), { recursive: true });
  const archive = path.join(app, "Contents/Resources/app.asar");
  await asar.createPackage(path.join(root, "src"), archive);
  const before = fs.readFileSync(archive);
  const tmpdir = path.join(root, "tmpdir");
  fs.mkdirSync(tmpdir);

  const r = spawnSync(process.execPath, [path.join(__dirname, "patch.js"), app], { env: { ...process.env, TMPDIR: tmpdir }, encoding: "utf8" });
  assert.notStrictEqual(r.status, 0);
  assert.match(r.stderr, /spawn chunk/);
  assert.deepStrictEqual(fs.readFileSync(archive), before);
  assert.deepStrictEqual(fs.readdirSync(tmpdir), [], "temp work dir left behind");
});

// Runs the code patch.js puts first into index.pre.js, as the app's main process would.
function runLoader(bundleFiles) {
  const dir = tmp("ccload-");
  const home = tmp("ccload-home-");
  fs.writeFileSync(path.join(dir, "index.pre.js"), hookLoader("/repo/app"));
  if (bundleFiles) {
    fs.mkdirSync(path.join(dir, "cc-accounts"));
    for (const [n, c] of Object.entries(bundleFiles)) fs.writeFileSync(path.join(dir, "cc-accounts", n), c);
  }
  const r = spawnSync(process.execPath, ["-e", `require(${JSON.stringify(path.join(dir, "index.pre.js"))});console.log("APPDIR=" + globalThis.__ccAppDir + " LOADED=" + globalThis.__loaded)`],
    { env: { ...process.env, CLAUDE_ACCOUNTS_HOME: home }, encoding: "utf8" });
  const logFile = path.join(home, "state/hook.log");
  return { r, log: fs.existsSync(logFile) ? fs.readFileSync(logFile, "utf8") : "" };
}

test("hook that cannot load is written to hook.log and does not stop the app", () => {
  const { r, log } = runLoader(undefined);
  assert.strictEqual(r.status, 0);
  assert.ok(log.length > 0, "nothing logged");
  assert.match(log, /cc-accounts\/hook\.js/); // names the file that failed
});

test("hook that loads is loaded from the bundle, told where the repo is, and logs no failure", () => {
  const { r, log } = runLoader({ "hook.js": "globalThis.__loaded = 'yes'" });
  assert.match(r.stdout, /APPDIR=\/repo\/app LOADED=yes/);
  assert.strictEqual(log, "");
});

test("build.sh refuses to build into the live copy", () => {
  const home = tmp("ccbuild-home-");
  const live = path.join(os.homedir(), "Applications/Claude Accounts.app");
  const r = spawnSync("bash", [path.join(__dirname, "build.sh")], { env: { ...process.env, CLAUDE_ACCOUNTS_HOME: home, CLAUDE_ACCOUNTS_DST: live }, encoding: "utf8" });
  assert.notStrictEqual(r.status, 0);
  assert.deepStrictEqual(fs.readdirSync(home), [], "build.sh wrote state before refusing");
});

// The app's own lines around the two places (19.56994.1), with a stand-in keeper and manager.
const SPAWN = "function spawn(n,qn,H,fi,Lr,st){let pi=this.deps.cliOAuthTokenKeeper().trackCliOAuthToken(H,{...fi,spawnToken:qn.T,everyday:Lr});return pi}";
const spawnWith = (globals) => {
  const spawn = new Function("globalThis", "Ve", `${patchSpawn(SPAWN, { SID: "n", CWD: "Ve", ENV: "qn", START: "st" })};return spawn`)(globals, "/cwd");
  const calls = [];
  const keeper = { trackCliOAuthToken: (...a) => { calls.push(a); return "app-callback"; } };
  const env = { T: "desktop" };
  const got = spawn.call({ deps: { cliOAuthTokenKeeper: () => keeper } }, "local_1", env, "stream", { sessionId: "local_1" }, false, "start-arg");
  return { got, calls, env, keeper };
};

// Catches: the patched spawn line breaking a session when the hook is not there.
test("without the hook the patched token keeper line is the app's own call", () => {
  const { got, calls } = spawnWith({});
  assert.strictEqual(got, "app-callback");
  assert.deepStrictEqual(calls, [["stream", { sessionId: "local_1", spawnToken: "desktop", everyday: false }]]);
});

// Catches: the keeper being told the token from before the account was picked, or the hook not getting the stream.
test("with the hook the account is picked first, and the hook gets the session, its env, the keeper and the call", () => {
  const seen = [];
  const { got, env, keeper } = spawnWith({
    __ccAcct: (sid, cwd, e, start) => { e.T = "borrowed"; seen.push([sid, cwd, start]); },
    __ccTrack: (...a) => { seen.push(a); return "hook-callback"; },
  });
  assert.strictEqual(got, "hook-callback");
  assert.deepStrictEqual(seen, [["local_1", "/cwd", "start-arg"], ["local_1", env, keeper, "stream", { sessionId: "local_1", spawnToken: "borrowed", everyday: false }]]);
});

// Catches: a file of ours left out of BUNDLED, so in the built app the hook, or a feature it loads later, is missing.
test("the bundled files alone are enough to run the hook in the main process", () => {
  const dir = tmp("ccbundle-");
  for (const f of BUNDLED) fs.copyFileSync(path.join(__dirname, f), path.join(dir, f));
  const r = spawnSync(process.execPath, [path.join(__dirname, "fixtures/main-process.js"), dir],
    { env: { ...process.env, CLAUDE_ACCOUNTS_HOME: tmp("ccbundle-home-") }, encoding: "utf8" });
  assert.strictEqual(r.status, 0, r.stderr);
  assert.deepStrictEqual(JSON.parse(r.stdout).missing, []);
});

// Patches a stand-in app made of the app's own fragments and returns the patched chunk that starts a chat.
async function patchedStart() {
  const root = tmp("ccsites-");
  const build = path.join(root, "src/.vite/build");
  fs.mkdirSync(build, { recursive: true });
  fs.writeFileSync(path.join(build, "index.pre.js"), '"use strict";');
  for (const f of ["app-start", "idle-default", "idle-config", "idle-manager"]) {
    fs.copyFileSync(path.join(__dirname, `fixtures/${f}-fragment.js`), path.join(build, `${f}.js`));
  }
  // patch.js expects files outside the archive, of two kinds as in the app
  for (const f of ["x.node", "spawn-helper"]) fs.writeFileSync(path.join(root, "src", f), "native");
  const app = path.join(root, "Fake.app");
  fs.mkdirSync(path.join(app, "Contents/Resources"), { recursive: true });
  const archive = path.join(app, "Contents/Resources/app.asar");
  await asar.createPackageWithOptions(path.join(root, "src"), archive, { unpack: "{*.node,*spawn-helper}" });
  fs.writeFileSync(path.join(app, "Contents/Info.plist"), '<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict>' +
    "<key>ElectronAsarIntegrity</key><dict><key>Resources/app.asar</key><dict><key>hash</key><string>old</string></dict></dict></dict></plist>");
  const r = spawnSync(process.execPath, [path.join(__dirname, "patch.js"), app], { encoding: "utf8" });
  assert.strictEqual(r.status, 0, r.stderr);
  return asar.extractFile(archive, ".vite/build/app-start.js").toString();
}

// Catches: the patched start handing the hook the wrong values, or the hook never getting the app's session manager.
test("the patched start hands the hook the session, cwd, env and start, and exposes the session manager", async () => {
  const code = await patchedStart();
  const seen = [];
  const hooks = {
    __ccAcct: (...a) => seen.push(["acct", ...a]),
    __ccTrack: (...a) => { seen.push(["track", ...a]); return "hook-callback"; },
  };
  const env = { CLAUDE_CODE_OAUTH_TOKEN: "desktop" };
  const keeper = { trackCliOAuthToken: () => "app-callback" };
  const stream = {};
  // The app's names the fragment leaves free.
  const free = {
    ege: class {}, Fe: { y: (timing, what, promise) => promise }, F: {}, u: {}, Hs: stream, Lr: false, Old: false,
    et: "/work/dir", Ye: false, Ri: {}, pt: { i: () => "host-auth" },
  };
  const Manager = new Function("globalThis", ...Object.keys(free), `${code};return Manager`)(hooks, ...Object.values(free));
  const restarted = [];
  const manager = new Manager({ buildSessionEnv: async () => ({ env }), cliOAuthTokenKeeper: () => keeper });
  manager.refreshOutputStyles = (sid) => restarted.push(sid);
  const start = { sessionId: "local_1", options: {} };
  const got = await manager.buildStartSdkOptions(start);

  assert.strictEqual(got.getOAuthToken, "hook-callback");
  assert.deepStrictEqual(seen, [
    ["acct", "local_1", "/work/dir", env, start],
    ["track", "local_1", env, keeper, stream, { sessionId: "local_1", spawnToken: "desktop", everyday: false }],
  ]);
  assert.strictEqual(seen[0][3], env, "the hook changes the env the process gets, not a copy");
  assert.strictEqual(hooks.__ccManager, manager);
  hooks.__ccRestart("local_1");
  assert.deepStrictEqual(restarted, ["local_1"]);
});
