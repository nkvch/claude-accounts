const { test, beforeEach } = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), "cchook-"));
process.env.CLAUDE_ACCOUNTS_HOME = HOME;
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
