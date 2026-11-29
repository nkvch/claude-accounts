// Loaded into Claude Desktop's main process by the patched copy of Claude.app.
// Thin on purpose: the choosing logic is in logic.js. patch.js copies hook.js, logic.js, idle.js and tokens.js into
// the app's own app.asar, so what runs here is what was built (a change needs a rebuild, which the
// launcher does); nothing is read from the repo folder at run time.
// The user's accounts, tokens and state live in HOME (~/.claude-accounts), never in the code.
const fs = require("fs");
const os = require("os");
const path = require("path");
const tokens = require("./tokens.js");

const HOME = process.env.CLAUDE_ACCOUNTS_HOME || path.join(os.homedir(), ".claude-accounts");
const RESTART = path.join(HOME, "state/restart"); // one empty file per session to restart
const state = { chosen: new Map(), desktopToken: undefined }; // chosen: session id -> account
const REFRESH_MS = 10 * 60 * 1000;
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

// Called right after the session env is built. Returns nothing; mutates env.
globalThis.__ccAcct = (sessionId, cwd, env) => {
  try {
    logic().acct(state, sessionId, cwd, env);
  } catch (e) {
    log(`error ${sessionId}: ${e && e.stack}`);
  }
  // logic.js runs from inside the app's archive here; the session's tools (`acct`, the plugin) need the repo's app/ folder.
  if (globalThis.__ccAppDir) env.CLAUDE_ACCOUNTS_APP = globalThis.__ccAppDir;
  if (Date.now() - lastRefresh > REFRESH_MS) refresh();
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

// A switch of subscription (`acct`, the pane's "Move chat here") leaves a request file; the
// session's process is restarted the app's own quiet way (__ccRestart, captured by the patch:
// the path it uses to apply a new output style), which waits until the session is idle and
// keeps what was typed. The new process starts on the new subscription.
// __ccRestart only answers true/false; __ccRestartWhy (same patch) says why it was false.
const retry = new Map(); // session id -> { fails, until }: respawn that throws is not retried every second
const RETRY_BASE_MS = 5000;
const RETRY_MAX_MS = 10 * 60 * 1000;
let restarting = false;
async function restartPending() {
  if (restarting) return;
  restarting = true;
  try {
    let files = [];
    try { files = fs.readdirSync(RESTART); } catch { return; }
    for (const sid of files) {
      const file = path.join(RESTART, sid);
      try {
        if (!globalThis.__ccRestart) return;
        const wait = retry.get(sid);
        if (wait && Date.now() < wait.until) continue;
        const age = Date.now() - fs.statSync(file).mtimeMs;
        let done;
        try {
          done = await globalThis.__ccRestart(sid);
        } catch (e) {
          const fails = (wait ? wait.fails : 0) + 1;
          const delay = Math.min(RETRY_BASE_MS * 2 ** (fails - 1), RETRY_MAX_MS);
          retry.set(sid, { fails, until: Date.now() + delay });
          log(`restart ${sid}: respawn failed (${fails}x), next try in ${Math.round(delay / 1000)} s: ${e && e.message}`);
          continue;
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
      } catch (e) {
        log(`restart ${sid}: ${e.message}`);
      }
    }
  } finally {
    restarting = false;
  }
}

// Timers and probes belong to Electron's main process only. This file can also be loaded by a
// plain node process (hook.log once showed "Cannot find module 'electron'" followed by "hook loaded").
function start() {
  setTimeout(refresh, 5000);
  setInterval(refresh, REFRESH_MS).unref?.();
  setInterval(() => restartPending().catch((e) => log(`restart: ${e && e.stack}`)), 1000).unref?.();
  setInterval(watchAccounts, 1000).unref?.();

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
  log("hook loaded");
}

exports.restartPending = restartPending;

if (process.type === "browser") start();
else log(`hook not started: process.type is ${process.type}, not the Electron main process`);
