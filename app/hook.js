// Loaded into Claude Desktop's main process by the patched copy of Claude.app.
// Thin on purpose: the choosing logic is in logic.js. patch.js copies hook.js, logic.js, idle.js and tokens.js into
// the app's own app.asar, so what runs here is what was built (a change needs a rebuild, which the
// launcher does); nothing is read from the repo folder at run time.
// The user's accounts, tokens and state live in HOME (~/.claude-accounts), never in the code.
const fs = require("fs");
const os = require("os");
const path = require("path");
const tokens = require("./tokens.js");
const swapping = require("./swap.js");
const moving = require("./move.js");

const HOME = process.env.CLAUDE_ACCOUNTS_HOME || path.join(os.homedir(), ".claude-accounts");
const RESTART = path.join(HOME, "state/restart"); // one empty file per session to restart
const RUNNING = path.join(HOME, "state/running"); // what each chat runs on, for the pane and `acct`
const state = { chosen: new Map(), desktopToken: undefined }; // chosen: session id -> account
const REFRESH_MS = 10 * 60 * 1000;
const PUSH_TIMEOUT_MS = 5000; // also for reading the desktop login before a push of it; `acct` waits 8 s for the status
const RESTART_GIVE_UP_MS = 30 * 60 * 1000;

function logic() {
  return require("./logic.js");
}

function log(msg) {
  try {
    fs.mkdirSync(path.join(HOME, "state"), { recursive: true });
    const fd = fs.openSync(path.join(HOME, "state/hook.log"), "a", 0o600);
    try { fs.fchmodSync(fd, 0o600); fs.writeSync(fd, `${new Date().toISOString()} ${msg}\n`); } finally { fs.closeSync(fd); }
  } catch {}
}

// Tokens are encrypted with Electron's safeStorage (the app's own "Claude Safe Storage" Keychain item), so only
// this process can read them. Where that does not work it is said loudly (hook.log + one dialog); a token is
// never read from a plain file instead.
let dialogShown = false;
const toldUnusable = new Set();
function tokensUnusable(why) {
  if (!toldUnusable.has(why)) { toldUnusable.add(why); log(`TOKENS UNUSABLE: ${why}; sessions that need a subscription token run on the desktop login`); }
  if (dialogShown) return;
  dialogShown = true;
  try {
    const { app, dialog } = require("electron");
    app.whenReady().then(() => dialog.showMessageBox({
      type: "error", message: "Claude Accounts cannot read its tokens",
      detail: `${why}\n\nSessions that need a subscription token run on the desktop login until this is fixed. Details: ${path.join(HOME, "state/hook.log")}`,
    })).catch((e) => log(`dialog: ${e.message}`));
  } catch (e) { log(`dialog: ${e.message}`); }
}

function getCrypt() {
  try {
    const { app, safeStorage } = require("electron");
    if (!app.isReady()) throw new Error("the app is not ready yet");
    if (!safeStorage.isEncryptionAvailable()) throw new Error("safeStorage is not available (the Keychain item \"Claude Safe Storage\" cannot be used)");
    return {
      encrypt: (text) => safeStorage.encryptString(text).toString("base64"),
      decrypt: (b64) => safeStorage.decryptString(Buffer.from(b64, "base64")),
    };
  } catch (e) {
    tokensUnusable(e.message);
    throw e;
  }
}

// For logic.js: plain token out of a tokens.enc entry. Throws when it cannot.
globalThis.__ccDecrypt = (b64) => getCrypt().decrypt(b64);

let refreshing, lastRefresh = 0, refreshAgain = false;
function refresh() {
  if (refreshing) { refreshAgain = true; return; }
  lastRefresh = Date.now();
  try {
    refreshing = logic().refreshLimits(state).catch((e) => log(`limits: ${e.message}`)).finally(() => {
      refreshing = undefined;
      if (refreshAgain) { refreshAgain = false; refresh(); }
    });
  } catch (e) {
    log(`limits: ${e && e.stack}`);
  }
}

// A subscription added (or removed) in accounts.json gets its numbers at once, not at the next 10-minute round.
const ACCOUNTS = path.join(HOME, "accounts.json");
let accountsMtime;
function watchAccounts() {
  let m;
  try { m = fs.statSync(ACCOUNTS).mtimeMs; } catch { m = undefined; }
  if (accountsMtime !== undefined && m !== undefined && m !== accountsMtime) refresh();
  accountsMtime = m;
}

const swapper = swapping.create({ chosen: state.chosen, tokenFor: (name) => logic().tokenFor(name),
  settingsOf: (name) => logic().settingsOf(name), log, timeoutMs: PUSH_TIMEOUT_MS,
  inPlace: () => logic().config().moveInPlace !== false }); // the way back without a rebuild
const mover = moving.createMover({
  running: RUNNING, swapper, chosen: state.chosen, log,
  manager: () => globalThis.__ccManager,
  target: (sid) => logic().target(state, sid),
  note: (sid, name) => {
    try { require("./next.js").note(HOME, { sid, name, now: Date.now() }); } catch (e) { log(`new-chat pick: ${e.message}`); }
  },
  writeAtomic: (...a) => logic().writeAtomic(...a),
});
const startToken = new Map(); // session id -> the desktop's token in this start's env, for the app's token keeper

// Called right after the session env is built. Returns nothing; mutates env.
globalThis.__ccAcct = (sessionId, cwd, env, start) => {
  try {
    const own = env.CLAUDE_CODE_OAUTH_TOKEN;
    const choice = logic().acct(state, sessionId, cwd, env, start);
    startToken.set(sessionId, own && own === state.desktopToken ? own : undefined);
    const u = choice.unavailable;
    mover.status(sessionId, { account: choice.account, wanted: choice.wanted, phase: u ? "refused" : "on", code: u?.code, detail: u?.detail }, Date.now());
  } catch (e) {
    log(`error ${sessionId}: ${e && e.stack}`);
  }
  // logic.js runs from inside the app's archive here; the session's tools (`acct`, the plugin) need the repo's app/ folder.
  if (globalThis.__ccAppDir) env.CLAUDE_ACCOUNTS_APP = globalThis.__ccAppDir;
  if (Date.now() - lastRefresh > REFRESH_MS) refresh();
};

// The app's token-keeper call goes through here (patch.js): see swap.js.
globalThis.__ccTrack = (sessionId, env, keeper, stream, opts) => {
  try {
    return swapper.track(sessionId, env, keeper, stream, opts, startToken.get(sessionId));
  } catch (e) {
    log(`track ${sessionId}: ${e && e.stack}`);
    return globalThis.__ccAcctOv(sessionId) ? undefined : keeper.trackCliOAuthToken(stream, opts);
  }
};

// True when the session runs on a borrowed token: the desktop must not push
// or refresh its own account's token into it.
globalThis.__ccAcctOv = (sessionId) => {
  const c = state.chosen.get(sessionId);
  return c !== undefined && c !== "default";
};

// Newer CLIs get the desktop's token into the env late (see patch.js); keep it for the limits probe.
globalThis.__ccDesktopToken = (token) => {
  try {
    return logic().noteDesktopToken(state, token);
  } catch (e) {
    log(`desktop token: ${e && e.stack}`);
    return token;
  }
};

// ["<accountDir>", "<orgDir>"] of the shared Code session folder, or undefined
// to keep the desktop's per-login folder.
let lastStoreError;
globalThis.__ccStore = () => {
  let raw;
  try { raw = fs.readFileSync(ACCOUNTS, "utf8"); } catch (e) {
    if (e.code !== "ENOENT") logStoreError(`cannot read accounts.json: ${e.message}`);
    return undefined;
  }
  try {
    const store = JSON.parse(raw).sessionStore;
    if (store === undefined) return undefined;
    if (typeof store !== "string") throw new Error("sessionStore is not a string");
    return store.split("/");
  } catch (e) {
    logStoreError(`accounts.json sessionStore unusable, sessions use the desktop's per-login folder: ${e.message}`);
    return undefined;
  }
};
function logStoreError(msg) {
  if (msg === lastStoreError) return; // asked on every getStorageDir: say it once per distinct problem
  lastStoreError = msg;
  log(`store: ${msg}`);
}

// A switch of subscription (`acct`, the pane's "Move chat here") leaves a request file. With the app's session
// manager (__ccManager, from the patch) move.js pushes the new login into the running process. Without it the
// process is restarted the app's own quiet way (__ccRestart, the path it uses to apply a new output style),
// which waits until the session is idle and keeps what was typed.
// __ccRestart only answers true/false; __ccRestartWhy (same patch) says why it was false.
const retry = new Map(); // session id -> { fails, until }: respawn that throws is not retried every second
const RETRY_BASE_MS = 5000;
const RETRY_MAX_MS = 10 * 60 * 1000;
const restarting = new Set(); // one run per chat; chats do not wait for each other

async function restartOne(sid, file) {
  if (restarting.has(sid)) return;
  restarting.add(sid);
  try {
    const wait = retry.get(sid);
    if (wait && Date.now() < wait.until) return;
    const age = Date.now() - fs.statSync(file).mtimeMs;
    let done;
    try {
      done = await globalThis.__ccRestart(sid);
    } catch (e) {
      const fails = (wait ? wait.fails : 0) + 1;
      const delay = Math.min(RETRY_BASE_MS * 2 ** (fails - 1), RETRY_MAX_MS);
      retry.set(sid, { fails, until: Date.now() + delay });
      log(`restart ${sid}: respawn failed (${fails}x), next try in ${Math.round(delay / 1000)} s: ${e && e.message}`);
      return;
    }
    if (done) {
      retry.delete(sid);
      fs.rmSync(file, { force: true });
      log(`${sid} restarted onto its new subscription`);
    } else if (age > RESTART_GIVE_UP_MS) {
      retry.delete(sid);
      fs.rmSync(file, { force: true });
      let why = "unknown";
      try { why = globalThis.__ccRestartWhy?.(sid) ?? why; } catch (e) { why = `unknown (${e.message})`; }
      log(`${sid} restart given up after ${Math.round(age / 60000)} min, reason: ${why}; the next app start applies it`);
    }
  } finally {
    restarting.delete(sid);
  }
}

async function restartPending() {
  let entries = [];
  try { entries = fs.readdirSync(RESTART, { withFileTypes: true }); } catch { return; }
  const { SID } = logic();
  await Promise.all(entries.filter((e) => e.isFile() && SID.test(e.name)).map(async ({ name: sid }) => {
    const file = path.join(RESTART, sid);
    try {
      if (globalThis.__ccManager?.sessions) await mover.step(sid, file);
      else if (globalThis.__ccRestart) await restartOne(sid, file);
    } catch (e) {
      if (e.code !== "ENOENT") log(`restart ${sid}: ${e.message}`);
    }
  }));
}

// The pick is acted on at once, not at the next tick; the tick stays for what has to wait.
function watchRequests(run) {
  try {
    fs.mkdirSync(RESTART, { recursive: true });
    fs.watch(RESTART, run).on("error", (e) => log(`restart watch: ${e.message}`));
  } catch (e) {
    log(`restart watch: ${e.message}`);
  }
}

// Room for a chat the person opens (slots.js), installed once the manager is there.
function makeRoom() {
  if (!globalThis.__ccManager) return;
  try { require("./slots.js").ensure(globalThis.__ccManager, { log }); } catch (e) { log(`slots: ${e.message}`); }
}

// Remote Control kept across app restarts. The app itself turns Remote Control back on after a restart only when
// it quit to install an update; after any other quit the sessions come back without it. So the sessions that
// have it on are written to state/rc-live.json while the app runs (__ccRcLive, from the patch), the list is
// frozen once the app starts quitting (Remote Control goes off as sessions close, that is not the user turning
// it off), and at the next start exactly those sessions get it back through the app's own switch (__ccRcOn).
// A session without Remote Control stays without it.
// The always-on list is different: those sessions are restored at every start whether or not they were on, and a
// keeper (rcKeep) turns Remote Control back on whenever one of them is found off while the app runs (a failed
// restore, a restart onto another subscription). Where the list lives: the optional key `rcRegistry` of accounts.json
// (an absolute or ~-prefixed path), normally the shared sessions registry, {"sessions": [{"id": "local_<uuid>",
// "remote": true|false, ...}]}; only entries with remote === true are on the list. Without the key it is
// HOME/rc-always.json (a JSON list of session ids, the older format, also accepted in the registry's place, ids not checked).
// Taking a session off the list (remote: false, or removing it) is how to stop forcing it on. The keeper never turns
// Remote Control off and ignores unlisted sessions.
const RC_FILE = path.join(HOME, "state/rc-live.json");
const RC_ALWAYS_FILE = path.join(HOME, "rc-always.json");
const RC_SESSION_ID = /^local_[0-9a-f-]+$/;
// 30 s: a drop is healed within a minute, and a tick is one cheap list read when nothing is off.
const RC_KEEP_MS = 30 * 1000;
const RC_KEEP_MAX_MS = 10 * 60 * 1000;
const RC_WAIT_MS = 3 * 60 * 1000;
const RC_STEP_MS = 3000;
const rc = { restored: false, quitting: false, last: undefined };

function rcReadList(file, say) {
  let raw;
  try { raw = fs.readFileSync(file, "utf8"); } catch (e) {
    if (e.code !== "ENOENT") say(`remote control: cannot read ${file}: ${e.message}`);
    return [];
  }
  try {
    const ids = JSON.parse(raw);
    if (!Array.isArray(ids) || !ids.every((x) => typeof x === "string")) throw new Error("not a list of session ids");
    return ids;
  } catch (e) {
    say(`remote control: ${file} unusable, nothing restored from it: ${e.message}`);
    return [];
  }
}

const rcRead = () => rcReadList(RC_FILE, log);

const rcTold = new Set();
const rcTell = (msg) => {
  if (rcTold.has(msg)) return;
  rcTold.add(msg);
  log(msg);
};

function rcAlwaysFile() {
  let key;
  try { key = JSON.parse(fs.readFileSync(ACCOUNTS, "utf8")).rcRegistry; } catch (e) {
    if (e.code !== "ENOENT") rcTell(`remote control: cannot read rcRegistry from accounts.json, using ${RC_ALWAYS_FILE}: ${e.message}`);
    return RC_ALWAYS_FILE;
  }
  if (key === undefined) return RC_ALWAYS_FILE;
  if (typeof key !== "string" || !(path.isAbsolute(key) || key.startsWith("~/"))) {
    rcTell(`remote control: accounts.json rcRegistry must be an absolute or ~/ path, using ${RC_ALWAYS_FILE}`);
    return RC_ALWAYS_FILE;
  }
  return key.startsWith("~/") ? path.join(os.homedir(), key.slice(2)) : key;
}

// Read on every check, so an edit applies without restarting the app; each distinct problem is logged once.
function rcAlways() {
  const file = rcAlwaysFile();
  let raw;
  try { raw = fs.readFileSync(file, "utf8"); } catch (e) {
    if (e.code !== "ENOENT") rcTell(`remote control: cannot read ${file}: ${e.message}`);
    return [];
  }
  let data;
  try { data = JSON.parse(raw); } catch (e) {
    rcTell(`remote control: ${file} unusable, nothing restored from it: ${e.message}`);
    return [];
  }
  let ids;
  if (Array.isArray(data)) {
    if (!data.every((x) => typeof x === "string")) {
      rcTell(`remote control: ${file} unusable, nothing restored from it: not a list of session ids`);
      return [];
    }
    return data;
  } else if (data && Array.isArray(data.sessions) && data.sessions.every((x) => x && typeof x === "object")) {
    ids = data.sessions.filter((x) => x.remote === true).map((x) => x.id);
  } else {
    rcTell(`remote control: ${file} unusable, nothing restored from it: neither a list of session ids nor {"sessions": [...]}`);
    return [];
  }
  return ids.filter((id) => {
    if (typeof id === "string" && RC_SESSION_ID.test(id)) return true;
    rcTell(`remote control: ${file}: ignoring session id ${JSON.stringify(id)}, not local_<uuid>`);
    return false;
  });
}

function rcSnapshot() {
  if (!rc.restored || rc.quitting || !globalThis.__ccRcLive) return;
  const ids = [...new Set(globalThis.__ccRcLive())].sort();
  const next = JSON.stringify(ids);
  if (next === rc.last) return;
  fs.mkdirSync(path.dirname(RC_FILE), { recursive: true });
  logic().writeAtomic(RC_FILE, next, 0o600);
  rc.last = next;
  log(`remote control on: ${ids.length ? ids.join(", ") : "none"}`);
}

function rcQuit() {
  if (rc.quitting) return;
  try { rcSnapshot(); } catch (e) { log(`remote control snapshot at quit: ${e && e.stack}`); }
  rc.quitting = true;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Turns Remote Control back on for the sessions recorded before the restart. The app loads its sessions some
// time after the hook starts, so a session not found yet (or a switch that fails) is tried again until RC_WAIT_MS.
async function rcRestore({ waitMs = RC_WAIT_MS, stepMs = RC_STEP_MS } = {}) {
  const pending = new Map([...new Set([...rcRead(), ...rcAlways()])].map((sid) => [sid, "the app's switch did not appear"]));
  const deadline = Date.now() + waitMs;
  try {
    while (pending.size) {
      if (globalThis.__ccRcOn) {
        for (const sid of [...pending.keys()]) {
          let r;
          try { r = await globalThis.__ccRcOn(sid); } catch (e) { r = { ok: false, error: e && e.message }; }
          if (r && r.ok) {
            pending.delete(sid);
            log(`remote control back on for ${sid}`);
          } else if (r && r.error === "archived") {
            pending.delete(sid);
            log(`remote control not restored for ${sid}: the session is archived`);
          } else {
            pending.set(sid, (r && r.error) || "no answer");
          }
        }
      }
      if (!pending.size || Date.now() >= deadline) break;
      await sleep(stepMs);
    }
    for (const [sid, why] of pending) log(`remote control not restored for ${sid} after ${Math.round(waitMs / 1000)} s: ${why}`);
  } finally {
    rc.restored = true;
  }
}

// Keeps the sessions of the always-on list on. Per session: archived is skipped until the list changes; a failure is
// logged once per distinct error and retried with a growing pause (like `retry` in restartPending), so Remote Control
// returns by itself once the cause (an expired login) is gone.
const keeper = { busy: false, fails: new Map(), told: new Map(), archived: new Set(), sig: undefined };

async function rcKeep() {
  if (keeper.busy || !rc.restored || rc.quitting || !globalThis.__ccRcLive || !globalThis.__ccRcOn) return;
  keeper.busy = true;
  try {
    const ids = [...new Set(rcAlways())];
    const sig = JSON.stringify(ids);
    if (sig !== keeper.sig) { keeper.sig = sig; keeper.archived.clear(); }
    const on = new Set(globalThis.__ccRcLive());
    for (const sid of ids) {
      if (rc.quitting) return;
      if (on.has(sid)) { keeper.fails.delete(sid); keeper.told.delete(sid); continue; }
      if (keeper.archived.has(sid)) continue;
      const wait = keeper.fails.get(sid);
      if (wait && Date.now() < wait.until) continue;
      let r;
      try { r = await globalThis.__ccRcOn(sid); } catch (e) { r = { ok: false, error: e && e.message }; }
      if (r && r.ok) {
        keeper.fails.delete(sid);
        keeper.told.delete(sid);
        log(`remote control back on for ${sid} (always list)`);
      } else if (r && r.error === "archived") {
        keeper.archived.add(sid);
        log(`remote control not kept for ${sid}: the session is archived`);
      } else {
        const error = (r && r.error) || "no answer";
        const fails = (wait ? wait.fails : 0) + 1;
        const delay = Math.min(RC_KEEP_MS * 2 ** (fails - 1), RC_KEEP_MAX_MS);
        keeper.fails.set(sid, { fails, until: Date.now() + delay });
        if (keeper.told.get(sid) !== error) {
          keeper.told.set(sid, error);
          log(`remote control not kept for ${sid} (always list), trying again later: ${error}`);
        }
      }
    }
  } finally {
    keeper.busy = false;
  }
}

// Messages into a chat from outside the UI (call-stas: Stas's Telegram answer). A request is a file
// state/say/<id>.json {session, text}, written atomically by chat_say.sh; the app's own send (__ccSay, from the patch)
// delivers it as Stas's turn, and the outcome is written to <id>.result. `alive` is touched on every tick so the
// sender can tell the app path is up. The folder is 0700 and a request that is not a plain file of this user is dropped.
const SAY = path.join(HOME, "state/say");
const SAY_MAX = 20000;
const SAY_RESULT_KEEP_MS = 10 * 60 * 1000;
let saying = false;

function sayResult(id, result) {
  logic().writeAtomic(path.join(SAY, `${id}.result`), JSON.stringify(result), 0o600);
}

async function sayPending() {
  if (saying) return;
  saying = true;
  try {
    fs.mkdirSync(SAY, { recursive: true, mode: 0o700 });
    fs.chmodSync(SAY, 0o700);
    fs.closeSync(fs.openSync(path.join(SAY, "alive"), "w", 0o600));
    for (const name of fs.readdirSync(SAY)) {
      const file = path.join(SAY, name);
      if (name.endsWith(".result")) {
        try { if (Date.now() - fs.statSync(file).mtimeMs > SAY_RESULT_KEEP_MS) fs.rmSync(file, { force: true }); } catch {}
        continue;
      }
      if (!/^[\w-]+\.json$/.test(name)) continue;
      const id = name.slice(0, -5);
      let req;
      try {
        const st = fs.lstatSync(file);
        if (!st.isFile() || st.uid !== process.getuid() || (st.mode & 0o077) !== 0) throw new Error("not a private file of this user");
        req = JSON.parse(fs.readFileSync(file, "utf8"));
        if (!req || !/^local_[0-9a-f-]+$/.test(req.session) || typeof req.text !== "string" || !req.text.trim() || req.text.length > SAY_MAX) throw new Error("bad request");
      } catch (e) {
        log(`say ${id}: dropped, ${e.message}`);
        fs.rmSync(file, { force: true });
        sayResult(id, { ok: false, error: "bad request" });
        continue;
      }
      fs.rmSync(file, { force: true }); // taken: whatever happens next, it is never sent twice
      let r;
      try {
        r = globalThis.__ccSay ? await globalThis.__ccSay(req.session, req.text) : { ok: false, error: "unavailable" };
      } catch (e) {
        r = { ok: false, error: (e && e.message) || "send failed" };
      }
      log(`say ${req.session}: ${r && r.ok ? "delivered" : `not delivered (${r && r.error})`}`);
      sayResult(id, { ok: !!(r && r.ok), error: r && r.error });
    }
  } finally {
    saying = false;
  }
}

// Timers and probes belong to Electron's main process only. This file can also be loaded by a
// plain node process (hook.log once showed "Cannot find module 'electron'" followed by "hook loaded").
function start() {
  setTimeout(refresh, 5000);
  setInterval(refresh, REFRESH_MS).unref?.();
  const moves = () => restartPending().catch((e) => log(`restart: ${e && e.stack}`));
  try { mover.prepare(); } catch (e) { log(`status folder: ${e.message}`); }
  watchRequests(moves);
  setInterval(() => { makeRoom(); moves(); }, 1000).unref?.();
  setInterval(watchAccounts, 1000).unref?.();
  setInterval(() => sayPending().catch((e) => log(`say: ${e && e.stack}`)), 500).unref?.();
  setInterval(() => { try { rcSnapshot(); } catch (e) { log(`remote control snapshot: ${e && e.stack}`); } }, 2000).unref?.();
  try {
    const { app } = require("electron");
    app.on("before-quit", rcQuit);
    app.whenReady().then(() => rcRestore()).catch((e) => log(`remote control restore: ${e && e.stack}`));
    setInterval(() => rcKeep().catch((e) => log(`remote control keeper: ${e && e.stack}`)), RC_KEEP_MS).unref?.();
  } catch (e) {
    log(`remote control setup: ${e.message}`);
  }

  // Optional page tweaks of the user's own: HOME/inject.js runs in every page of the app on
  // load and again whenever the file is saved.
  try {
    const { app, webContents } = require("electron");
    const INJECT = path.join(HOME, "inject.js");
    const inject = (wc) => {
      if (!fs.existsSync(INJECT)) return;
      try { wc.executeJavaScript(fs.readFileSync(INJECT, "utf8")).catch((e) => log(`inject: ${e.message}`)); } catch (e) { log(`inject: ${e.message}`); }
    };
    app.on("web-contents-created", (_, wc) => wc.on("dom-ready", () => inject(wc)));
    let pending;
    fs.mkdirSync(HOME, { recursive: true });
    fs.watch(HOME, (_, name) => {
      if (name !== "inject.js") return;
      clearTimeout(pending);
      pending = setTimeout(() => webContents.getAllWebContents().forEach(inject), 200);
    });
  } catch (e) {
    log(`ui inject setup: ${e.message}`);
  }
  // Tokens: move a plain tokens.env into tokens.enc once, then take what add_subscription drops into state/incoming.
  try {
    require("electron").app.whenReady().then(() => {
      tokens.migrate({ home: HOME, getCrypt, log });
      setInterval(() => tokens.consumeIncoming({ home: HOME, getCrypt, log }), 1000).unref?.();
    }).catch((e) => log(`tokens: ${e && e.stack}`));
  } catch (e) {
    log(`tokens setup: ${e.message}`);
  }
  try {
    const { app } = require("electron");
    require("./newchat.js").start({ app, log, enabled: () => logic().config().newChatPane !== false });
  } catch (e) {
    log(`new-chat pane setup: ${e.message}`);
  }
  log("hook loaded");
}

exports.restartPending = restartPending;
exports.rcRestore = rcRestore;
exports.sayPending = sayPending;
exports.rcSnapshot = rcSnapshot;
exports.rcQuit = rcQuit;
exports.rcState = rc;
exports.rcKeep = rcKeep;
exports.rcKeeper = keeper;

if (process.type === "browser") start();
else log(`hook not started: process.type is ${process.type}, not the Electron main process`);
