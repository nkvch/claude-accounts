const { test, beforeEach } = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), "cchook-"));
process.env.CLAUDE_ACCOUNTS_HOME = HOME;
globalThis.fetch = () => new Promise(() => {}); // no test probes a subscription over the network
const hook = require("./hook.js"); // here process.type is not "browser": nothing is started
const RESTART = path.join(HOME, "state/restart");
const LOG = path.join(HOME, "state/hook.log");
const readLog = () => (fs.existsSync(LOG) ? fs.readFileSync(LOG, "utf8") : "");

beforeEach(() => {
  fs.rmSync(RESTART, { recursive: true, force: true });
  fs.mkdirSync(RESTART, { recursive: true });
  fs.rmSync(LOG, { force: true });
  delete globalThis.__ccRestart;
  delete globalThis.__ccRestartWhy;
});

const request = (sid, minutesOld = 0) => {
  const f = path.join(RESTART, sid);
  fs.writeFileSync(f, "");
  const t = new Date(Date.now() - minutesOld * 60000);
  fs.utimesSync(f, t, t);
  return f;
};

test("loaded outside Electron's main process, the hook starts no timers and the process can exit", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "cchook-child-"));
  // A started hook has a 5 s timer that is not unref'd: the process would still be alive after 3 s.
  const r = spawnSync(process.execPath, ["-e", `require(${JSON.stringify(path.join(__dirname, "hook.js"))})`],
    { env: { ...process.env, CLAUDE_ACCOUNTS_HOME: home }, timeout: 3000 });
  assert.strictEqual(r.error, undefined, "process was still running: timers were started");
  assert.strictEqual(r.status, 0);
});

test("restart: done when the app restarts the session", async () => {
  const f = request("local_a");
  globalThis.__ccRestart = async () => true;
  await hook.restartPending();
  assert.ok(!fs.existsSync(f));
});

test("restart: a session that is busy keeps its request", async () => {
  const f = request("local_a", 5);
  globalThis.__ccRestart = async () => false;
  await hook.restartPending();
  assert.ok(fs.existsSync(f));
});

test("restart: giving up logs the reason the app side reports", async () => {
  const f = request("local_a", 31);
  globalThis.__ccRestart = async () => false;
  globalThis.__ccRestartWhy = () => "reason-from-the-app";
  await hook.restartPending();
  assert.ok(!fs.existsSync(f));
  assert.match(readLog(), /reason-from-the-app/);
});

test("restart: a respawn that throws is not retried at once, and the request stays", async () => {
  const f = request("local_b");
  let calls = 0;
  globalThis.__ccRestart = async () => { calls++; throw new Error("respawn boom"); };
  await hook.restartPending();
  await hook.restartPending();
  await hook.restartPending();
  assert.strictEqual(calls, 1);
  assert.ok(fs.existsSync(f));
  assert.match(readLog(), /respawn boom/);
});

test("restart: overlapping ticks do not restart the same session twice", async () => {
  request("local_c");
  let calls = 0;
  globalThis.__ccRestart = async () => { calls++; await new Promise((r) => setTimeout(r, 50)); return true; };
  await Promise.all([hook.restartPending(), hook.restartPending()]);
  assert.strictEqual(calls, 1);
});

test("session env points the session's tools at the repo's app folder, not the bundled copy", () => {
  globalThis.__ccAppDir = "/repo/app";
  const env = {};
  globalThis.__ccAcct("local_env", os.tmpdir(), env);
  assert.strictEqual(env.CLAUDE_ACCOUNTS_APP, "/repo/app");
});

test("session store: a usable setting is split, an unusable one is logged and ignored", () => {
  const acc = path.join(HOME, "accounts.json");
  fs.writeFileSync(acc, JSON.stringify({ sessionStore: "acc/org" }));
  assert.deepStrictEqual(globalThis.__ccStore(), ["acc", "org"]);
  fs.writeFileSync(acc, JSON.stringify({ sessionStore: 5 }));
  assert.strictEqual(globalThis.__ccStore(), undefined);
  fs.writeFileSync(acc, "{ half written");
  assert.strictEqual(globalThis.__ccStore(), undefined);
  assert.match(readLog(), /store:/);
  fs.rmSync(acc);
  assert.strictEqual(globalThis.__ccStore(), undefined);
});

test("hook.log that exists with mode 644 is tightened to 600 by the next write", async () => {
  fs.mkdirSync(path.dirname(LOG), { recursive: true });
  fs.writeFileSync(LOG, "old line\n", { mode: 0o644 });
  fs.chmodSync(LOG, 0o644);
  request("local_a", 31);
  globalThis.__ccRestart = async () => false;
  await hook.restartPending();
  assert.match(readLog(), /given up/);
  assert.strictEqual(fs.statSync(LOG).mode & 0o777, 0o600);
});

const RC_FILE = path.join(HOME, "state/rc-live.json");
// A fresh app start: nothing restored yet, not quitting, the app's globals as given.
const appStart = ({ live = [], on } = {}) => {
  Object.assign(hook.rcState, { restored: false, quitting: false, last: undefined });
  globalThis.__ccRcLive = () => live;
  globalThis.__ccRcOn = on;
};
const runApp = async (live) => {
  appStart({ live, on: async () => ({ ok: true }) });
  await hook.rcRestore({ waitMs: 0 });
  hook.rcSnapshot();
};

test("remote control: after a restart only the sessions that had it on get it back", async () => {
  fs.rmSync(RC_FILE, { force: true });
  await runApp(["local_on"]);
  hook.rcQuit();
  const asked = [];
  appStart({ on: async (sid) => { asked.push(sid); return { ok: true }; } });
  await hook.rcRestore({ waitMs: 0 });
  assert.deepStrictEqual(asked, ["local_on"]);
});

test("remote control: sessions dropping it while the app quits still get it back", async () => {
  fs.rmSync(RC_FILE, { force: true });
  await runApp(["local_on"]);
  hook.rcQuit();
  globalThis.__ccRcLive = () => [];
  hook.rcSnapshot();
  const asked = [];
  appStart({ on: async (sid) => { asked.push(sid); return { ok: true }; } });
  await hook.rcRestore({ waitMs: 0 });
  assert.deepStrictEqual(asked, ["local_on"]);
});

test("remote control: turned off by the user before quitting, it stays off", async () => {
  fs.rmSync(RC_FILE, { force: true });
  await runApp(["local_on"]);
  globalThis.__ccRcLive = () => [];
  hook.rcSnapshot();
  hook.rcQuit();
  const asked = [];
  appStart({ on: async (sid) => { asked.push(sid); return { ok: true }; } });
  await hook.rcRestore({ waitMs: 0 });
  assert.deepStrictEqual(asked, []);
});

test("remote control: the empty list right after start does not erase what is to be restored", async () => {
  fs.rmSync(RC_FILE, { force: true });
  await runApp(["local_on"]);
  hook.rcQuit();
  appStart({ live: [], on: undefined });
  hook.rcSnapshot(); // sessions not loaded yet, restore not done
  const asked = [];
  appStart({ on: async (sid) => { asked.push(sid); return { ok: true }; } });
  await hook.rcRestore({ waitMs: 0 });
  assert.deepStrictEqual(asked, ["local_on"]);
});

test("remote control: a session the app has not loaded yet is tried again until it is there", async () => {
  fs.rmSync(RC_FILE, { force: true });
  await runApp(["local_late"]);
  hook.rcQuit();
  let calls = 0;
  appStart({ on: async () => (++calls < 3 ? { ok: false, error: "gone" } : { ok: true }) });
  await hook.rcRestore({ waitMs: 1000, stepMs: 1 });
  assert.strictEqual(calls, 3);
  assert.match(readLog(), /remote control back on for local_late/);
});

test("remote control: an archived session is not retried", async () => {
  fs.rmSync(RC_FILE, { force: true });
  await runApp(["local_arch"]);
  hook.rcQuit();
  let calls = 0;
  appStart({ on: async () => { calls++; return { ok: false, error: "archived" }; } });
  await hook.rcRestore({ waitMs: 1000, stepMs: 1 });
  assert.strictEqual(calls, 1);
});

const ALWAYS = path.join(HOME, "rc-always.json");
const setAlways = (ids) => fs.writeFileSync(ALWAYS, JSON.stringify(ids));
// App running after its start restore: the keeper's own state is fresh.
const appRunning = ({ live = [], on }) => {
  appStart({ live, on });
  hook.rcState.restored = true;
  hook.rcKeeper.fails.clear();
  hook.rcKeeper.told.clear();
  hook.rcKeeper.archived.clear();
  hook.rcKeeper.sig = undefined;
};
const withClock = async (fn) => {
  const real = Date.now;
  let t = real();
  Date.now = () => t;
  try { await fn((ms) => { t += ms; }); } finally { Date.now = real; }
};

test("remote control always list: a listed session that is off gets it turned on", async () => {
  setAlways(["local_a"]);
  const asked = [];
  appRunning({ live: [], on: async (sid) => { asked.push(sid); return { ok: true }; } });
  await hook.rcKeep();
  assert.deepStrictEqual(asked, ["local_a"]);
  assert.match(readLog(), /remote control back on for local_a \(always list\)/);
});

test("remote control always list: a listed session that is already on is not touched, an unlisted one never", async () => {
  setAlways(["local_a"]);
  const asked = [];
  appRunning({ live: ["local_a"], on: async (sid) => { asked.push(sid); return { ok: true }; } });
  globalThis.__ccRcLive = () => ["local_a"]; // local_other is off and not listed
  await hook.rcKeep();
  assert.deepStrictEqual(asked, []);
});

test("remote control always list: no file means nothing is touched and nothing is logged", async () => {
  fs.rmSync(ALWAYS, { force: true });
  const asked = [];
  appRunning({ live: [], on: async (sid) => { asked.push(sid); return { ok: true }; } });
  await hook.rcKeep();
  assert.deepStrictEqual(asked, []);
  assert.strictEqual(readLog(), "");
});

test("remote control always list: an unusable file is logged once and treated as empty", async () => {
  fs.writeFileSync(ALWAYS, '{"not":"a list"}');
  const asked = [];
  appRunning({ live: [], on: async (sid) => { asked.push(sid); return { ok: true }; } });
  await hook.rcKeep();
  await hook.rcKeep();
  assert.deepStrictEqual(asked, []);
  assert.strictEqual(readLog().match(/unusable/g).length, 1);
});

test("remote control always list: an edit of the file applies without a restart", async () => {
  setAlways([]);
  const asked = [];
  appRunning({ live: [], on: async (sid) => { asked.push(sid); return { ok: true }; } });
  await hook.rcKeep();
  setAlways(["local_new"]);
  await hook.rcKeep();
  assert.deepStrictEqual(asked, ["local_new"]);
});

test("remote control always list: an archived session is not retried until the list changes", async () => {
  setAlways(["local_arch"]);
  let calls = 0;
  appRunning({ live: [], on: async () => { calls++; return { ok: false, error: "archived" }; } });
  await hook.rcKeep();
  await hook.rcKeep();
  await hook.rcKeep();
  assert.strictEqual(calls, 1);
  setAlways(["local_arch", "local_b"]);
  await hook.rcKeep();
  assert.strictEqual(calls, 3); // both are asked once more after the edit
});

test("remote control always list: a failing session is retried after a pause, not every tick, and logged once", async () => {
  setAlways(["local_f"]);
  let calls = 0;
  let ok = false;
  appRunning({ live: [], on: async () => { calls++; return ok ? { ok: true } : { ok: false, error: "Claude.ai login expired" }; } });
  await withClock(async (advance) => {
    await hook.rcKeep();
    await hook.rcKeep(); // the next tick: still waiting
    assert.strictEqual(calls, 1);
    advance(10 * 1000);
    await hook.rcKeep();
    assert.strictEqual(calls, 1);
    advance(10 * 60 * 1000);
    await hook.rcKeep(); // pause is over: tried again, same error
    assert.strictEqual(calls, 2);
    assert.strictEqual(readLog().match(/login expired/g).length, 1);
    advance(10 * 60 * 1000 + 1); // the pause never grows past the cap
    ok = true; // the user logged in again
    await hook.rcKeep();
    assert.strictEqual(calls, 3);
    assert.match(readLog(), /back on for local_f \(always list\)/);
  });
});

test("remote control always list: the pause grows with every failure", async () => {
  setAlways(["local_g"]);
  let calls = 0;
  appRunning({ live: [], on: async () => { calls++; return { ok: false, error: "x" }; } });
  await withClock(async (advance) => {
    await hook.rcKeep(); // 1st failure
    advance(31 * 1000);
    await hook.rcKeep(); // 2nd failure, the pause doubled
    assert.strictEqual(calls, 2);
    advance(31 * 1000);
    await hook.rcKeep();
    assert.strictEqual(calls, 2);
  });
});

test("remote control always list: however long it keeps failing, it is tried again within ten minutes", async () => {
  setAlways(["local_h"]);
  let calls = 0;
  appRunning({ live: [], on: async () => { calls++; return { ok: false, error: "x" }; } });
  await withClock(async (advance) => {
    for (let i = 0; i < 8; i++) { await hook.rcKeep(); advance(60 * 60 * 1000); }
    const before = calls;
    await hook.rcKeep(); // the 9th failure
    advance(10 * 60 * 1000 + 1);
    await hook.rcKeep();
    assert.strictEqual(calls, before + 2);
  });
});

test("remote control always list: runs do not overlap and do not run while the app quits", async () => {
  setAlways(["local_a"]);
  let calls = 0;
  let release;
  appRunning({ live: [], on: () => { calls++; return new Promise((r) => { release = () => r({ ok: true }); }); } });
  const first = hook.rcKeep();
  await hook.rcKeep(); // overlapping tick returns at once
  assert.strictEqual(calls, 1);
  release();
  await first;
  hook.rcKeeper.fails.clear();
  hook.rcState.quitting = true;
  await hook.rcKeep();
  assert.strictEqual(calls, 1);
});

test("remote control: restore at start covers the union of the live list and the always list", async () => {
  fs.rmSync(RC_FILE, { force: true });
  await runApp(["local_live", "local_both"]);
  hook.rcQuit();
  setAlways(["local_both", "local_always"]);
  const asked = [];
  appStart({ on: async (sid) => { asked.push(sid); return { ok: true }; } });
  await hook.rcRestore({ waitMs: 0 });
  assert.deepStrictEqual(asked.sort(), ["local_always", "local_both", "local_live"]);
});

const SAY = path.join(HOME, "state/say");
const sayRequest = (id, body, mode = 0o600) => {
  fs.mkdirSync(SAY, { recursive: true });
  const f = path.join(SAY, `${id}.json`);
  fs.writeFileSync(f, typeof body === "string" ? body : JSON.stringify(body));
  fs.chmodSync(f, mode);
  return f;
};
const sayResult = (id) => JSON.parse(fs.readFileSync(path.join(SAY, `${id}.result`), "utf8"));

test("say: a request is sent through the app's own send and answered once", async () => {
  const sent = [];
  globalThis.__ccSay = async (sid, text) => { sent.push([sid, text]); return { ok: true }; };
  sayRequest("a1", { session: "local_ab-12", text: "Да, катим" });
  await hook.sayPending();
  await hook.sayPending();
  assert.deepStrictEqual(sent, [["local_ab-12", "Да, катим"]]);
  assert.strictEqual(sayResult("a1").ok, true);
  assert.strictEqual(fs.existsSync(path.join(SAY, "a1.json")), false);
});

test("say: the app's refusal comes back to the sender with its reason", async () => {
  globalThis.__ccSay = async () => ({ ok: false, error: "archived" });
  sayRequest("a2", { session: "local_ab-12", text: "x" });
  await hook.sayPending();
  assert.deepStrictEqual(sayResult("a2"), { ok: false, error: "archived" });
});

test("say: an app without the send switch says it is unavailable, so the sender can type instead", async () => {
  delete globalThis.__ccSay;
  sayRequest("a3", { session: "local_ab-12", text: "x" });
  await hook.sayPending();
  assert.strictEqual(sayResult("a3").error, "unavailable");
});

test("say: requests that are not a private file of this user, or name no real session, are never sent", async () => {
  const sent = [];
  globalThis.__ccSay = async (sid, text) => { sent.push(sid); return { ok: true }; };
  sayRequest("b1", { session: "local_ab-12", text: "from someone else" }, 0o666);
  sayRequest("b2", { session: "../../etc", text: "x" });
  sayRequest("b3", { session: "local_ab-12", text: "   " });
  sayRequest("b4", "not json");
  await hook.sayPending();
  assert.deepStrictEqual(sent, []);
  for (const id of ["b1", "b2", "b3", "b4"]) assert.strictEqual(sayResult(id).ok, false);
});

test("say: the sender can see the app side is alive, and the folder is private", async () => {
  await hook.sayPending();
  assert.ok(Date.now() - fs.statSync(path.join(SAY, "alive")).mtimeMs < 5000);
  assert.strictEqual(fs.statSync(SAY).mode & 0o077, 0);
});

// Always-on list from the shared registry (accounts.json rcRegistry).
const ACCOUNTS_FILE = path.join(HOME, "accounts.json");
const REG_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "ccreg-"));
const A = "local_4f0b4258-82d5-4a2f-bc1f-b7f4874c2717";
const B = "local_065e78cf-60aa-48e5-8a19-d836eafbaacf";
const C = "local_961a9fb8-1ee6-44d6-bfa0-896087097c40";
const registry = (sessions) => JSON.stringify({ _: "note", sessions });
const askedFor = async (sessionsOn = []) => {
  const asked = [];
  appRunning({ live: sessionsOn, on: async (sid) => { asked.push(sid); return { ok: true }; } });
  await hook.rcKeep();
  return asked;
};
const withRegistry = async (key, fn) => {
  fs.writeFileSync(ACCOUNTS_FILE, JSON.stringify(key === undefined ? { accounts: {} } : { accounts: {}, rcRegistry: key }));
  try { await fn(); } finally { fs.rmSync(ACCOUNTS_FILE, { force: true }); }
};

test("registry: only sessions with remote true are kept on, remote false and missing are left alone", async () => {
  const file = path.join(REG_DIR, "r1.json");
  fs.writeFileSync(file, registry([{ id: A, remote: true }, { id: B, remote: false }, { id: C }]));
  await withRegistry(file, async () => assert.deepStrictEqual(await askedFor(), [A]));
});

test("registry: a session turned to remote false in the registry is no longer forced on without a restart", async () => {
  const file = path.join(REG_DIR, "r2.json");
  fs.writeFileSync(file, registry([{ id: A, remote: true }]));
  await withRegistry(file, async () => {
    assert.deepStrictEqual(await askedFor(), [A]);
    fs.writeFileSync(file, registry([{ id: A, remote: false }]));
    assert.deepStrictEqual(await askedFor(), []);
  });
});

test("registry: restore at start also turns on the remote true sessions", async () => {
  const file = path.join(REG_DIR, "r3.json");
  fs.writeFileSync(file, registry([{ id: A, remote: true }, { id: B, remote: false }]));
  fs.rmSync(RC_FILE, { force: true });
  await withRegistry(file, async () => {
    const asked = [];
    appStart({ on: async (sid) => { asked.push(sid); return { ok: true }; } });
    await hook.rcRestore({ waitMs: 0 });
    assert.deepStrictEqual(asked, [A]);
  });
});

test("registry: a malformed id is ignored, the valid ones still work, and the problem is logged once", async () => {
  const file = path.join(REG_DIR, "r4.json");
  fs.writeFileSync(file, registry([{ id: "../../etc", remote: true }, { id: A, remote: true }, { remote: true }]));
  await withRegistry(file, async () => {
    assert.deepStrictEqual(await askedFor(), [A]);
    assert.deepStrictEqual(await askedFor(), [A]);
    assert.strictEqual(readLog().match(/ignoring session id "\.\.\/\.\.\/etc"/g).length, 1);
    assert.strictEqual(readLog().match(/ignoring session id/g).length, 2); // one line per distinct problem
  });
});

test("registry: a wrong shape is logged once and treated as empty", async () => {
  const file = path.join(REG_DIR, "r5.json");
  fs.writeFileSync(file, JSON.stringify({ sessions: "nope" }));
  await withRegistry(file, async () => {
    assert.deepStrictEqual(await askedFor(), []);
    assert.deepStrictEqual(await askedFor(), []);
    assert.strictEqual(readLog().match(/unusable/g).length, 1);
  });
});

test("registry: a missing registry file is empty and silent", async () => {
  await withRegistry(path.join(REG_DIR, "absent.json"), async () => {
    assert.deepStrictEqual(await askedFor(), []);
    assert.strictEqual(readLog(), "");
  });
});

test("registry: the rcRegistry key wins over rc-always.json, and without the key rc-always.json is used", async () => {
  const file = path.join(REG_DIR, "r6.json");
  fs.writeFileSync(file, registry([{ id: A, remote: true }]));
  setAlways([B]);
  await withRegistry(file, async () => assert.deepStrictEqual(await askedFor(), [A]));
  await withRegistry(undefined, async () => assert.deepStrictEqual(await askedFor(), [B]));
  assert.deepStrictEqual(await askedFor(), [B]); // no accounts.json at all
  fs.rmSync(ALWAYS, { force: true });
});

test("registry: a ~/ path in rcRegistry is read from the home folder", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "cchome-"));
  fs.writeFileSync(path.join(home, "sessions.json"), registry([{ id: C, remote: true }]));
  const real = os.homedir;
  os.homedir = () => home;
  try {
    await withRegistry("~/sessions.json", async () => assert.deepStrictEqual(await askedFor(), [C]));
  } finally { os.homedir = real; }
});

test("registry: the old list format of rc-always.json still works", async () => {
  setAlways([A, B]);
  assert.deepStrictEqual(await askedFor(), [A, B]);
  fs.rmSync(ALWAYS, { force: true });
});

// Moves against the app's session manager (__ccManager).
const MRUNNING = path.join(HOME, "state/running");
const statusOf = (sid) => JSON.parse(fs.readFileSync(path.join(MRUNNING, `${sid}.json`), "utf8"));
const tickOnce = () => new Promise((r) => setTimeout(r, 10));
const pick = (map) => {
  fs.mkdirSync(path.join(HOME, "state"), { recursive: true });
  fs.writeFileSync(path.join(HOME, "state/overrides.json"), JSON.stringify(map));
};
// A running chat prepared through __ccTrack, whose process applies a pushed login at once unless told to hang.
function chat(sid, { hang = false, extra = {} } = {}) {
  const waiting = new Map();
  const c = { sessionId: sid, pushed: [], release: undefined };
  c.query = { awaitControlResponse: (id) => new Promise((resolve) => waiting.set(id, resolve)) };
  c.inputStream = {
    enqueueControl: (frame) => {
      c.pushed.push(frame);
      const answer = () => waiting.get(frame.request_id)({ response: { applied: ["CLAUDE_CODE_OAUTH_TOKEN"] } });
      if (hang) c.release = answer; else answer();
      return true;
    },
  };
  return Object.assign(c, extra);
}
const app = (chats, more = {}) => {
  fs.rmSync(MRUNNING, { recursive: true, force: true });
  fs.writeFileSync(path.join(HOME, "accounts.json"), JSON.stringify({ accounts: { cr: { tokenKey: "K_CR" }, bk: { tokenKey: "K_BK" } } }));
  fs.writeFileSync(path.join(HOME, "tokens.env"), "K_CR=fake-cr\nK_BK=fake-bk\n");
  fs.rmSync(path.join(HOME, "tokens.enc"), { force: true });
  const keeper = {
    cliOAuthTokens: new WeakMap(),
    trackCliOAuthToken: (stream, opts) => { keeper.cliOAuthTokens.set(stream, { token: opts.spawnToken }); return async () => "desktop-token"; },
    getCcdOauthTokenWithMargin: async () => ({ ok: true, token: "fake-desktop" }),
  };
  const manager = { sessions: new Map(chats.map((c) => [c.sessionId, c])), spares: new Map(), cliOAuthTokenKeeper: keeper, ...more };
  for (const c of chats) {
    delete globalThis.__ccDecrypt;
    globalThis.__ccTrack(c.sessionId, {}, keeper, c.inputStream, {});
  }
  globalThis.__ccManager = manager;
  return manager;
};
const inApp = async (fn) => {
  const decrypt = globalThis.__ccDecrypt;
  try { await fn(); } finally {
    delete globalThis.__ccManager;
    globalThis.__ccDecrypt = decrypt;
    for (const f of ["accounts.json", "tokens.env", "state/overrides.json", "state/limits.json"]) fs.rmSync(path.join(HOME, f), { force: true });
  }
};
const pushedTokens = (c) => c.pushed.map((f) => f.variables.CLAUDE_CODE_OAUTH_TOKEN);

// Catches: a move done by restarting, or not reported to the pane and `acct`.
test("move: a picked subscription is pushed into the running chat, the request is done, the status says so", () => inApp(async () => {
  const c = chat("local_1a");
  app([c]);
  globalThis.__ccRestart = async () => assert.fail("restarted");
  pick({ local_1a: "cr" });
  const f = request("local_1a");
  await hook.restartPending();
  assert.deepStrictEqual(pushedTokens(c), ["fake-cr"]);
  assert.ok(!fs.existsSync(f));
  const s = statusOf("local_1a");
  assert.deepStrictEqual([s.account, s.wanted, s.phase], ["cr", "cr", "on"]);
  assert.strictEqual(fs.statSync(path.join(MRUNNING, "local_1a.json")).mode & 0o777, 0o600);
  assert.ok(!fs.readFileSync(path.join(MRUNNING, "local_1a.json"), "utf8").includes("fake-"));
  assert.ok(!readLog().includes("fake-"));
}));

// A chat already moved to `bk`, with `cr` picked next.
const onBkPickedCr = async (sid) => {
  const c = chat(sid);
  app([c]);
  globalThis.__ccRestart = async () => assert.fail("restarted");
  pick({ [sid]: "bk" });
  request(sid);
  await hook.restartPending();
  pick({ [sid]: "cr" });
  return c;
};

// Catches: a running chat moved to the desktop login because accounts.json is half-written for a moment.
test("move: a chat stays where it is while the accounts cannot be read, and moves once they can", (t) => inApp(async () => {
  const c = await onBkPickedCr("local_1b");
  const f = request("local_1b");
  const accounts = path.join(HOME, "accounts.json");
  const whole = fs.readFileSync(accounts, "utf8");
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  fs.writeFileSync(accounts, whole.slice(0, 20));
  await hook.restartPending();
  assert.deepStrictEqual(pushedTokens(c), ["fake-bk"]);
  assert.deepStrictEqual([statusOf("local_1b").account, statusOf("local_1b").phase], ["bk", "waiting"]);
  fs.writeFileSync(accounts, whole);
  t.mock.timers.tick(60 * 1000);
  await hook.restartPending();
  assert.deepStrictEqual(pushedTokens(c), ["fake-bk", "fake-cr"]);
  assert.ok(!fs.existsSync(f));
}));

// Catches: a pick whose login is refused moving a running chat to the login a start would fall back to.
test("move: a subscription that refuses its login leaves a running chat where it is and answers the pick", () => inApp(async () => {
  const c = await onBkPickedCr("local_1c");
  const f = request("local_1c");
  fs.writeFileSync(path.join(HOME, "state/limits.json"), JSON.stringify({ cr: { error: "HTTP 401", at: Date.now() } }));
  await hook.restartPending();
  assert.deepStrictEqual(pushedTokens(c), ["fake-bk"]);
  const s = statusOf("local_1c");
  assert.deepStrictEqual([s.account, s.wanted, s.phase, s.code], ["bk", "cr", "refused", "login"]);
  assert.ok(!fs.existsSync(f));
}));

// Catches: an app version without the token keeper failing at every tick instead of using the restart.
test("move: without the app's token keeper the chat is restarted", () => inApp(async () => {
  const manager = app([chat("local_1d")]);
  delete manager.cliOAuthTokenKeeper;
  let restarts = 0;
  globalThis.__ccRestart = async () => { restarts++; return true; };
  pick({ local_1d: "cr" });
  request("local_1d");
  await hook.restartPending();
  assert.strictEqual(restarts, 1);
}));

// Catches: whatever lies in the request folder being deleted as if it were a request.
test("move: files that are not requests are left alone", () => inApp(async () => {
  app([]);
  const f = request("local_1e");
  const other = path.join(path.dirname(f), "notes.txt");
  fs.writeFileSync(other, "mine");
  await hook.restartPending();
  assert.deepStrictEqual([fs.existsSync(f), fs.existsSync(other)], [false, true]);
  fs.rmSync(other);
}));

// Catches: the second of two quick picks being dropped with the first one's request.
test("move: a second pick while the first is running is moved to as well", () => inApp(async () => {
  const c = chat("local_2a", { hang: true });
  app([c]);
  pick({ local_2a: "cr" });
  const f = request("local_2a", 1);
  const first = hook.restartPending();
  await tickOnce();
  pick({ local_2a: "bk" });
  request("local_2a");
  c.release();
  await first;
  assert.ok(fs.existsSync(f));
  const second = hook.restartPending();
  await tickOnce();
  c.release();
  await second;
  assert.deepStrictEqual(pushedTokens(c), ["fake-cr", "fake-bk"]);
  assert.strictEqual(statusOf("local_2a").account, "bk");
  assert.ok(!fs.existsSync(f));
}));

// Catches: one silent chat holding up every other chat's move.
test("move: a chat that hangs does not hold up another", () => inApp(async () => {
  const stuck = chat("local_3a", { hang: true });
  const c = chat("local_3b");
  app([stuck]);
  pick({ local_3a: "cr", local_3b: "cr" });
  request("local_3a");
  const first = hook.restartPending();
  await tickOnce();
  globalThis.__ccManager.sessions.set("local_3b", c);
  globalThis.__ccTrack("local_3b", {}, globalThis.__ccManager.cliOAuthTokenKeeper, c.inputStream, {});
  const f = request("local_3b");
  hook.restartPending();
  await tickOnce();
  assert.ok(!fs.existsSync(f));
  stuck.release();
  await first;
}));

// Catches: "no process" after our own restart being counted as success, so the chat stays closed and unmoved.
test("move: a process lost by our own restart is started again, and the request is not done until it runs on the pick", () => inApp(async () => {
  const c = chat("local_4a");
  delete c.inputStream.enqueueControl;
  const warmed = [];
  const manager = app([c], { warmSession: async (sid, opts) => { warmed.push([sid, opts.userInitiated]); } });
  manager.cliOAuthTokenKeeper.cliOAuthTokens.delete(c.inputStream); // not prepared: only a restart can move it
  globalThis.__ccRestart = async () => { c.query = null; return false; };
  pick({ local_4a: "cr" });
  const f = request("local_4a", 40); // older than the time after which a failing request is given up
  await hook.restartPending();
  await hook.restartPending();
  assert.deepStrictEqual(warmed, [["local_4a", true]]);
  assert.ok(fs.existsSync(f));
  assert.deepStrictEqual([statusOf("local_4a").phase, statusOf("local_4a").code], ["waiting", "no-process"]);
}));

// Catches: a restart that changed nothing (the new process is still on the old account) reported as moved.
test("move: a restart counts only when the new process runs on the picked subscription", () => inApp(async () => {
  const c = chat("local_5a");
  const manager = app([c]);
  manager.cliOAuthTokenKeeper.cliOAuthTokens.delete(c.inputStream);
  globalThis.__ccRestart = async () => true;
  pick({ local_5a: "cr" });
  const f = request("local_5a");
  await hook.restartPending();
  assert.ok(fs.existsSync(f));
  assert.strictEqual(statusOf("local_5a").phase, "waiting");
}));

// Catches: a busy chat's pick expiring like a broken one.
test("move: a busy chat that cannot be pushed keeps its request for any length of time", () => inApp(async () => {
  const c = chat("local_6a");
  const manager = app([c]);
  manager.cliOAuthTokenKeeper.cliOAuthTokens.delete(c.inputStream);
  globalThis.__ccRestart = async () => false;
  globalThis.__ccRestartWhy = () => "busy";
  pick({ local_6a: "cr" });
  const f = request("local_6a", 120);
  await hook.restartPending();
  assert.ok(fs.existsSync(f));
  assert.strictEqual(statusOf("local_6a").code, "busy");
}));

// Catches: a chat that only a restart can move being pushed again every second, its status flickering meanwhile.
test("move: a busy chat that cannot be moved in place is not tried again at every tick", () => inApp(async () => {
  const c = chat("local_6b");
  const manager = app([c]);
  manager.cliOAuthTokenKeeper.cliOAuthTokens.delete(c.inputStream);
  globalThis.__ccRestart = async () => false;
  globalThis.__ccRestartWhy = () => "busy";
  pick({ local_6b: "cr" });
  request("local_6b");
  await hook.restartPending();
  const { at } = statusOf("local_6b");
  await tickOnce();
  await hook.restartPending();
  assert.strictEqual(statusOf("local_6b").at, at, "the status was written again");
}));

// Catches: a sleeping or archived chat's request lingering, or being started for nothing.
test("move: a chat without a process is left to its next start, an archived one is dropped", () => inApp(async () => {
  const asleep = chat("local_7a", { extra: { query: null } });
  const gone = chat("local_7b", { extra: { isArchived: true } });
  const warmed = [];
  app([asleep, gone], { warmSession: async (sid) => { warmed.push(sid); } });
  pick({ local_7a: "cr", local_7b: "cr" });
  const files = [request("local_7a"), request("local_7b")];
  await hook.restartPending();
  assert.deepStrictEqual(files.map((f) => fs.existsSync(f)), [false, false]);
  assert.deepStrictEqual([warmed, pushedTokens(gone)], [[], []]);
}));

// Catches: a process being started on the old pick counted as "nothing runs", so the request is lost.
test("move: a start in flight keeps the request and says moving", () => inApp(async () => {
  const c = chat("local_8a", { extra: { query: null } });
  app([c], { inFlightStarts: { hasStartInFlight: () => true } });
  pick({ local_8a: "cr" });
  const f = request("local_8a");
  await hook.restartPending();
  assert.ok(fs.existsSync(f));
  assert.strictEqual(statusOf("local_8a").phase, "moving");
}));

// Catches: a pick in a parked new chat shown as waiting, or dropped before the chat exists.
test("move: a parked hidden process shows the pick at once and keeps the request until it is a chat", () => inApp(async () => {
  const c = chat("local_8b");
  app([c], { spares: new Map([["local_8b", {}]]) });
  pick({ local_8b: "cr" });
  const f = request("local_8b");
  await hook.restartPending();
  assert.deepStrictEqual(pushedTokens(c), []);
  assert.ok(fs.existsSync(f));
  assert.deepStrictEqual([statusOf("local_8b").account, statusOf("local_8b").phase], ["cr", "on"]);
}));

// Catches: a hidden new chat started on its own after our restart, instead of by its first message.
test("move: a hidden chat that our restart left without a process is not started", () => inApp(async () => {
  const c = chat("local_8c", { extra: { prewarmHidden: true } });
  const manager = app([c], { warmSession: async () => assert.fail("started") });
  manager.cliOAuthTokenKeeper.cliOAuthTokens.delete(c.inputStream);
  globalThis.__ccRestart = async () => { c.query = null; return false; };
  pick({ local_8c: "cr" });
  const f = request("local_8c");
  await hook.restartPending();
  await hook.restartPending();
  assert.ok(!fs.existsSync(f));
}));

// Catches: the switch back to restarts not working, so an unproven split login cannot be turned off without a rebuild.
test("moveInPlace false: a start is left to the app, a broken accounts.json counts as on", () => inApp(async () => {
  const manager = app([]);
  const startWith = (accounts) => {
    fs.writeFileSync(path.join(HOME, "accounts.json"), accounts);
    const env = {};
    globalThis.__ccTrack("local_9a", env, manager.cliOAuthTokenKeeper, {}, {});
    return Object.keys(env).length;
  };
  assert.strictEqual(startWith(JSON.stringify({ moveInPlace: false })), 0);
  assert.strictEqual(startWith("{ half written"), 2);
}));

const startChat = (sid, start) => {
  delete globalThis.__ccDecrypt; // the tests' tokens are in the plain tokens.env
  const env = { CLAUDE_CODE_OAUTH_TOKEN: "fake-desktop" };
  globalThis.__ccAcct(sid, os.tmpdir(), env, start);
  return env;
};
const statusNow = (sid) => { const { account, wanted, phase, code } = statusOf(sid); return { account, wanted, phase, code }; };

// Catches: a chat's start not reported, so the pane and `acct` show nothing or a stale account.
test("a start on a working subscription writes the status: it runs on it", () => inApp(async () => {
  app([]);
  pick({ local_b1: "cr" });
  startChat("local_b1");
  assert.deepStrictEqual(statusNow("local_b1"), { account: "cr", wanted: "cr", phase: "on", code: "" });
}));

// Catches: a subscription that refuses its login shown as the one the new process runs on.
test("a start on a subscription whose last check failed is reported as refused, with the account it really got", () => inApp(async () => {
  app([]);
  pick({ local_b2: "cr" });
  fs.writeFileSync(path.join(HOME, "state/limits.json"), JSON.stringify({
    cr: { error: "HTTP 401", at: Date.now() },
    bk: { five: 0, seven: 0, sevenReset: Date.now() + 86400000, status: "allowed", at: Date.now() },
  }));
  startChat("local_b2");
  assert.deepStrictEqual(statusNow("local_b2"), { account: "bk", wanted: "cr", phase: "refused", code: "login" });
}));

// Catches: the way back to the desktop login not working in the assembled hook, so the chat stays on the subscription.
test("move: a chat on a subscription moves back to the desktop login", () => inApp(async () => {
  const c = await onBkPickedCr("local_b3");
  pick({ local_b3: "default" });
  const f = request("local_b3");
  await hook.restartPending();
  assert.deepStrictEqual(pushedTokens(c), ["fake-bk", "fake-desktop"]);
  assert.deepStrictEqual(statusNow("local_b3"), { account: "default", wanted: "default", phase: "on", code: "" });
  assert.ok(!fs.existsSync(f));
}));

// Catches: the start's argument lost on the way, so the pick made on the new-chat page is not inherited.
test("a new-chat page's start through the hook inherits the pick of the hidden chat it replaces", () => inApp(async () => {
  app([]);
  require("./next.js").note(HOME, { sid: "local_c1", name: "bk", now: Date.now() });
  const env = startChat("local_c2", { hiddenPrewarm: true, options: {} });
  assert.strictEqual(env.CC_ACCOUNT, "bk");
}));

// Catches: the app's token keeper recording the borrowed token as the desktop login's.
test("a borrowed chat's start tells the app's keeper the desktop's token", () => inApp(async () => {
  const manager = app([]);
  const keeper = manager.cliOAuthTokenKeeper;
  const told = [];
  const record = keeper.trackCliOAuthToken;
  keeper.trackCliOAuthToken = (stream, opts) => { told.push(opts.spawnToken); return record(stream, opts); };
  pick({ local_c3: "cr" });
  const env = startChat("local_c3");
  assert.strictEqual(env.CLAUDE_CODE_OAUTH_TOKEN, "fake-cr");
  globalThis.__ccTrack("local_c3", env, keeper, {}, { spawnToken: env.CLAUDE_CODE_OAUTH_TOKEN });
  assert.deepStrictEqual(told, ["fake-desktop"]);
}));

const runAsMainProcess = (accounts) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "cchook-main-"));
  fs.writeFileSync(path.join(home, "accounts.json"), JSON.stringify(accounts));
  const r = spawnSync(process.execPath, [path.join(__dirname, "fixtures/main-process.js"), __dirname],
    { env: { ...process.env, CLAUDE_ACCOUNTS_HOME: home }, encoding: "utf8" });
  assert.strictEqual(r.status, 0, r.stderr);
  return JSON.parse(r.stdout);
};

// Catches: room for opened chats or the new-chat pane never started in the app.
test("in the main process, room for opened chats is installed once the manager appears and the new-chat page script runs", () => {
  const got = runAsMainProcess({});
  assert.deepStrictEqual([got.roomInstalled, got.pageScripts], [true, 1]);
});

// Catches: the switch that turns the new-chat pane off being ignored.
test("newChatPane false keeps the script out of the new-chat page", () => {
  assert.strictEqual(runAsMainProcess({ newChatPane: false }).pageScripts, 0);
});
