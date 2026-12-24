const { test } = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const path = require("path");
const { patchIdleDefault, patchIdleConfig, IDLE_MS } = require("./idle.js");

// Real fragments of the app's bundle (19.39161.4): the default idle timeout function (one chunk) and the
// session config that calls it (another chunk).
const DEFAULT = fs.readFileSync(path.join(__dirname, "fixtures/idle-default-fragment.js"), "utf8");
const CONFIG = fs.readFileSync(path.join(__dirname, "fixtures/idle-config-fragment.js"), "utf8");
const patchIdle = (d, c) => [patchIdleDefault(d, once), patchIdleConfig(c, once)];
const once = (src, re, replace, what) => {
  const hits = src.match(new RegExp(re.source, "g"));
  if (!hits || hits.length !== 1) throw new Error(`${what}: expected 1 match, got ${hits ? hits.length : 0}`);
  return src.replace(re, replace);
};

// Stubs for the app's helpers the fragments call; `t` is passed in, Pit is wired to the default-timeout function itself.
function appStubs({ flag }) {
  return `const _g=(id)=>id==="4041267332"?${JSON.stringify(flag)}:null;
    const Ci={S:(e)=>!!e.scheduledTaskId&&!e.scheduledRunContinued&&!!e.remoteControlAutoEnabled&&!e.remoteControlUserToggled};
    const Jh=()=>!1;
    t.Pit=DYa;`;
}

// Runs the (patched) fragments; returns idleTimeoutMs(sessionId).
function timeoutFor([def, cfg], { flag, session }) {
  let config;
  const X = { yt: function (c) { config = c; return { getState: () => ({ unused: false }) }; }, xt: () => false };
  const manager = { held: () => (session ? { ...session } : undefined) };
  const t = { lb: (id, held) => held(id)?.scheduledTaskId !== undefined, Mrt: () => false, Ztt: () => false, utn() {} };
  new Function("t", "X", "manager", `${def}\n${cfg}\n${appStubs({ flag })}\nreturn qxe(manager);`)(t, X, manager);
  return config.idleTimeoutMs("local_1");
}

const patched = patchIdle(DEFAULT, CONFIG);
const MIN30 = IDLE_MS;

test("normal session: 30 minutes when the server flag gives none", () => {
  assert.strictEqual(timeoutFor(patched, { flag: 0, session: {} }), MIN30);
  assert.strictEqual(timeoutFor(patched, { flag: null, session: {} }), MIN30);
});

test("normal session that is no longer held (already paused): 30 minutes", () => {
  assert.strictEqual(timeoutFor(patched, { flag: 0, session: undefined }), MIN30);
});

test("session with Remote Control on or connecting: no timer", () => {
  assert.strictEqual(timeoutFor(patched, { flag: 0, session: { remoteControlEnabled: true } }), 0);
  assert.strictEqual(timeoutFor(patched, { flag: 0, session: { remoteControlConnecting: true } }), 0);
});

test("scheduled session keeps the app's own 15 minutes", () => {
  assert.strictEqual(timeoutFor(patched, { flag: 0, session: { scheduledTaskId: "x" } }), 900000);
});

test("scheduled session with automatic Remote Control keeps the app's own 1 hour", () => {
  assert.strictEqual(timeoutFor(patched, { flag: 0, session: { scheduledTaskId: "x", remoteControlEnabled: true, remoteControlAutoEnabled: true } }), 36e5);
});

test("a positive server value wins over the 30 minutes", () => {
  assert.strictEqual(timeoutFor(patched, { flag: 600000, session: {} }), 600000);
});

test("unpatched fragment gives no timer (the test harness is not trivially true)", () => {
  assert.strictEqual(timeoutFor([DEFAULT, CONFIG], { flag: 0, session: {} }), 0);
});

// 19.56994.1: both parts in one chunk, "unattended" checked before "unused", no startsOnIntent.
const ONE_CHUNK = fs.readFileSync(path.join(__dirname, "fixtures/idle-one-chunk-fragment.js"), "utf8");

function oneChunkTimeout(src, { flag, session, unused = false }) {
  let config;
  const X = { Ot: function (c) { config = c; return { getState: () => ({ unused }) }; }, At: () => false };
  const manager = { held: () => (session ? { ...session } : undefined) };
  const t = { ix: (id, held) => held(id)?.scheduledTaskId !== undefined, fmn: (id) => (id === "4041267332" ? flag : null), ecn() {} };
  const s = { D: (e) => !!e.scheduledTaskId && !!e.remoteControlAutoEnabled };
  new Function("t", "X", "s", "dh", "manager", `${src}\nreturn JSe(manager);`)(t, X, s, () => false, manager);
  return config.idleTimeoutMs("local_1");
}

test("one-chunk bundle: only a normal session without Remote Control gets the 30 minutes", () => {
  const src = patchIdleConfig(patchIdleDefault(ONE_CHUNK, once), once);
  assert.strictEqual(oneChunkTimeout(ONE_CHUNK, { flag: 0, session: {} }), 0); // unpatched
  assert.strictEqual(oneChunkTimeout(src, { flag: 0, session: {} }), MIN30);
  assert.strictEqual(oneChunkTimeout(src, { flag: 600000, session: {} }), 600000);
  assert.strictEqual(oneChunkTimeout(src, { flag: 0, session: { remoteControlEnabled: true } }), 0);
  assert.strictEqual(oneChunkTimeout(src, { flag: 0, session: { remoteControlConnecting: true } }), 0);
  assert.strictEqual(oneChunkTimeout(src, { flag: 0, session: { scheduledTaskId: "x" } }), 900000);
});

test("patch refuses a bundle whose structure changed", () => {
  assert.throws(() => patchIdleDefault(DEFAULT.replace("if(e.unattended)", "if(e.attended)"), once));
  assert.throws(() => patchIdleDefault(DEFAULT.replace("Number.isNaN", "isNaN"), once));
  assert.throws(() => patchIdleConfig(CONFIG.replace("unused:a,", "unusedx:a,"), once));
  assert.throws(() => patchIdleConfig(CONFIG.replace(".held(n)", ".get(n)"), once));
});

// Remote Control switched on or off after the idle timer was armed (real WarmLifecycle class and
// the manager's emitSessionUpdated from the same bundle).
const WARM = fs.readFileSync(path.join(__dirname, "fixtures/idle-warm-class.js"), "utf8");
const MANAGER = fs.readFileSync(path.join(__dirname, "fixtures/idle-manager-fragment.js"), "utf8");
const { patchIdleRemoteChange } = require("./idle.js");

function scene(rcPatch) {
  const timers = new Set();
  const log = { debug() {}, info() {}, warn() {}, error() {} };
  const t = { lb: () => false, Mrt: () => false, Ztt: () => false, OZt: log, VPt: () => false, utn() {} };
  const h = { n() {}, r() {}, c() {} };
  const session = { sessionId: "local_1", isRunning: false };
  const held = { local_1: session };
  const fakeSetTimeout = (fn, ms) => { const id = { fn, ms }; timers.add(id); return id; };
  const fakeClearTimeout = (id) => { timers.delete(id); };
  const manager = (rcPatch ? patchIdleRemoteChange(MANAGER, once) : MANAGER);
  const [def, cfg] = patchIdle(DEFAULT, CONFIG);
  const src = `${WARM}\nvar X={yt:Ve,xt:()=>!1};${def}\n${cfg}\n${appStubs({ flag: 0 })}\nvar i1=qxe;${manager}\nreturn M;`;
  const M = new Function("t", "h", "setTimeout", "clearTimeout", src)(t, h, fakeSetTimeout, fakeClearTimeout);
  const m = new M();
  m.held = (id) => held[id];
  m.pauseSession = () => {};
  m.sideQuery = { hasSideChat: () => false };
  m.warmLifecycle.ensureRevokeSubscription = () => {};
  m.warmLifecycle.registerSession("local_1");
  m.warmLifecycle.config.hasActiveQuery = () => true;
  m.warmLifecycle.onVisibilityChange("local_1", true);
  m.warmLifecycle.onVisibilityChange("local_1", false); // tab hidden: the app arms the timer
  session.armed = () => [...timers].filter((x) => x.ms === MIN30).length;
  return { m, session };
}

test("Remote Control switched on after the timer was armed: the timer is gone", () => {
  const { m, session } = scene(true);
  assert.strictEqual(session.armed(), 1);
  session.remoteControlConnecting = true;
  m.emitSessionUpdated(session);
  assert.strictEqual(session.armed(), 0);
  assert.strictEqual(m.warmLifecycle.isArmed("local_1"), false);
});

test("Remote Control switched off again: the timer is armed again", () => {
  const { m, session } = scene(true);
  session.remoteControlEnabled = true;
  m.emitSessionUpdated(session);
  assert.strictEqual(session.armed(), 0);
  session.remoteControlEnabled = false;
  m.emitSessionUpdated(session);
  assert.strictEqual(session.armed(), 1);
});

test("Remote Control switched off while the session is running: not armed mid-turn", () => {
  const { m, session } = scene(true);
  session.remoteControlEnabled = true;
  m.emitSessionUpdated(session);
  session.isRunning = true;
  session.remoteControlEnabled = false;
  m.emitSessionUpdated(session);
  assert.strictEqual(session.armed(), 0);
});

test("session updates without a Remote Control change leave the timer alone", () => {
  const { m, session } = scene(true);
  m.emitSessionUpdated(session);
  m.emitSessionUpdated(session);
  assert.strictEqual(session.armed(), 1);
});

test("without the Remote Control change patch the armed timer survives (harness is not trivially true)", () => {
  const { m, session } = scene(false);
  session.remoteControlEnabled = true;
  m.emitSessionUpdated(session);
  assert.strictEqual(session.armed(), 1);
});

test("Remote Control change patch refuses a bundle whose structure changed", () => {
  assert.throws(() => patchIdleRemoteChange(MANAGER.replaceAll("sessionUpdates", "updates"), once));
});
