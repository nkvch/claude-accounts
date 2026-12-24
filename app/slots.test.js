const { test } = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const path = require("path");
const { ensure, EVICT_GRACE_MS } = require("./slots.js");

// The app's own acquireSlot, memory check, idle guard and live-process count, cut from its bundle.
const FRAGMENT = fs.readFileSync(path.join(__dirname, "fixtures/slots-governor-fragment.js"), "utf8");
const quiet = { debug() {}, info() {}, warn() {}, error() {} };
const app = { rNn: quiet, mbn: 36, Nht: () => 0, uW: () => {} };
const { Governor, Me, Prewarmed } = new Function("t", "oo", "Wa", "Ya", `${FRAGMENT}\nreturn {Governor,Me,Prewarmed};`)(app, () => {}, 2, 6e4);

const CAP = 12;

function mutex() {
  let tail = Promise.resolve();
  return { runExclusive(fn) { const run = tail.then(fn); tail = run.catch(() => {}); return run; } };
}

function scene() {
  const sessions = new Map();
  const asleep = [];
  const lines = [];
  const cfg = {
    cap: () => CAP,
    countActive: () => Me({ heldSessions: () => sessions.values() }),
    // What the app's own choice leaves out: no process, stopping, on screen, running, Remote Control on
    // (but not a scheduled run's automatic one). Connecting and unsent input it does not look at.
    peekLruIdleVictim: (why, excluded) => {
      const left = [...sessions.values()].filter((s) => s.query && !s.isStopping && !s.visible && !s.isRunning
        && !(s.remoteControlEnabled && !s.scheduledAuto) && !excluded?.includes(s.sessionId));
      const s = left.sort((a, b) => b.idle - a.idle)[0];
      return s ? { sessionId: s.sessionId, idleSeconds: s.idle } : null;
    },
    // Like the real pause: asynchronous, so the chat still looks alive when this returns.
    evictVictim: (sid) => { asleep.push(sid); },
  };
  const gov = new Governor(cfg, mutex());
  gov.reapBelowTarget = () => false; // the sweep's other job, not under test
  const manager = { sessions, cliGovernor: gov };
  const spares = new Map();
  const prewarmed = new Prewarmed({ cliGovernor: () => gov, spares: () => spares, inFlightStarts: () => ({ hasStartInFlight: () => false }) });
  prewarmed.cliSlotSnapshot = () => ({ prewarm: [...sessions.values()].filter((s) => s.prewarmHidden).length });
  prewarmed.discardAllPrewarms = async () => { for (const s of sessions.values()) if (s.prewarmHidden) sessions.delete(s.sessionId); };
  manager.reclaimPrewarmSlots = (kind) => prewarmed.reclaimPrewarmSlots(kind);
  const add = (sid, more = {}) => sessions.set(sid, {
    sessionId: sid, query: {}, isStopping: false, isRunning: false, idle: 600,
    backend: { countsTowardLocalProcessCap: () => true }, ...more,
  });
  const many = (n, prefix, more = () => ({})) => { for (let i = 0; i < n; i++) add(`${prefix}${i}`, more(i)); };
  return { sessions, asleep, lines, gov, manager, add, many, on: () => ensure(manager, { log: (m) => lines.push(m) }) };
}

const rc = () => ({ remoteControlEnabled: true, idle: 9000 });
const ageing = (i) => ({ idle: 600 + i }); // the highest number is the longest idle

// Catches: Remote Control chats eating the limit, so an opened chat gets no process (today's empty panes).
test("ten phone chats and eleven ordinary ones: the opened chat starts and nobody is put to sleep", async () => {
  const s = scene();
  s.many(10, "rc", rc);
  s.many(CAP - 1, "o", ageing);
  assert.strictEqual((await s.gov.acquireSlot("warm")).yielded, true); // the app alone refuses
  s.on();
  assert.strictEqual((await s.gov.acquireSlot("warm")).yielded, false);
  assert.deepStrictEqual(s.asleep, []);
});

// Catches: no room made, or the wrong chat (not the longest idle, or a Remote Control one) put to sleep.
test("ordinary chats at the limit: the longest idle ordinary one sleeps and the opened one starts", async () => {
  const s = scene();
  s.many(3, "rc", rc);
  s.many(CAP, "o", ageing);
  s.on();
  assert.strictEqual((await s.gov.acquireSlot("warm")).yielded, false);
  assert.deepStrictEqual(s.asleep, [`o${CAP - 1}`]);
});

// Catches: the phone link dropping (the cap falls by all its places) and one opened chat putting all the others to sleep,
// or the count staying far above the limit for ever.
test("far above the limit: every start puts two to sleep", async () => {
  const s = scene();
  s.many(CAP + 9, "o", ageing);
  s.on();
  await s.gov.acquireSlot("warm");
  assert.deepStrictEqual(s.asleep, ["o20", "o19"]);
  await s.gov.acquireSlot("warm");
  assert.deepStrictEqual(s.asleep, ["o20", "o19", "o18", "o17"]);
});

// Catches: the cap growing with every phone chat, so no ordinary chat ever sleeps and memory runs out.
test("phone chats raise the cap to twice the app's own at most", async () => {
  const s = scene();
  s.many(3 * CAP, "rc", rc);
  s.add("o");
  s.on();
  assert.strictEqual((await s.gov.acquireSlot("warm")).yielded, false);
  assert.deepStrictEqual(s.asleep, ["o"]);
});

// Catches: putting to sleep a chat whose Remote Control is connecting or was turned on by a scheduled run.
test("connecting and automatic Remote Control are passed over", async () => {
  const s = scene();
  s.many(CAP - 2, "o", ageing);
  s.add("connecting", { idle: 9006, remoteControlConnecting: true });
  s.add("auto", { idle: 9005, remoteControlEnabled: true, scheduledAuto: true });
  s.add("plain", { idle: 9000 });
  s.add("o-extra", { idle: 100 });
  s.on();
  await s.gov.acquireSlot("warm");
  assert.deepStrictEqual(s.asleep, ["plain"]);
});

// Catches: a chat with a new-chat draft or an undelivered message put to sleep, and the message lost.
for (const [field, held] of [
  ["prewarmHidden", true],
  ["sendMutex", { pending: 1 }],
  ["inputStream", { pendingMessages: () => [{}] }],
  ["deferredSends", [{}]],
  ["sendsHeldAfterError", [{}]],
  ["heldAcrossLoss", [{}]],
  ["heldSteers", { entries: [{}] }],
  ["heldUploads", new Set([1])],
  ["heldTurnStarts", new Set([1])],
  ["peerMessagesHeld", new Set([1])],
  ["sendsOnTheirWay", new Set([1])],
]) {
  test(`the longest idle chat with ${field} stays awake and the next one sleeps`, async () => {
    const s = scene();
    s.many(CAP - 1, "o", ageing);
    s.add("held", { idle: 9000, [field]: held });
    s.on();
    await s.gov.acquireSlot("warm");
    assert.deepStrictEqual(s.asleep, [`o${CAP - 2}`]);
  });
}

// Catches: the opened chat left without a process when nobody can be put to sleep, or a fresh chat stopped.
test("nobody idle long enough: the chat starts anyway and nobody sleeps", async () => {
  const s = scene();
  s.many(CAP, "o", () => ({ idle: 30 }));
  s.on();
  assert.strictEqual((await s.gov.acquireSlot("warm")).yielded, false);
  assert.deepStrictEqual(s.asleep, []);
});

// Catches: a process added under critical memory without one being given back.
test("critical memory with a victim: one sleeps even though there is room, then the chat starts", async () => {
  const s = scene();
  s.many(3, "o", ageing);
  s.gov.observedLevel = "critical";
  s.on();
  assert.strictEqual((await s.gov.acquireSlot("warm")).yielded, false);
  assert.deepStrictEqual(s.asleep, ["o2"]);
});

// Catches: forcing a start past the limit while memory is critical and nothing can be freed.
test("critical memory without a victim: the app's own answer", async () => {
  const s = scene();
  s.many(CAP, "o", () => ({ idle: 30 }));
  s.gov.observedLevel = "critical";
  s.on();
  assert.strictEqual((await s.gov.acquireSlot("warm")).yielded, true);
  assert.deepStrictEqual(s.asleep, []);
});

// Catches: two simultaneous starts choosing the same chat, or both seeing the one free place.
test("two starts at once with one place left: one sleeps, not none and not two", async () => {
  const s = scene();
  s.many(CAP - 1, "o", ageing);
  s.on();
  await Promise.all([s.gov.acquireSlot("warm"), s.gov.acquireSlot("warm")]);
  assert.deepStrictEqual(s.asleep, ["o10"]);
});

// Catches: the second of two starts putting to sleep the chat the first one already did.
test("two starts at once at the limit: two different chats sleep", async () => {
  const s = scene();
  s.many(CAP, "o", ageing);
  s.on();
  await Promise.all([s.gov.acquireSlot("warm"), s.gov.acquireSlot("warm")]);
  assert.deepStrictEqual(s.asleep, ["o11", "o10"]);
});

// Catches: a chat that is still stopping counted as alive, so the next start puts one more to sleep.
test("a chat put to sleep does not count while it is stopping", async () => {
  const s = scene();
  s.many(CAP, "o", ageing);
  s.on();
  (await s.gov.acquireSlot("warm")).release();
  await s.gov.acquireSlot("warm");
  assert.deepStrictEqual(s.asleep, ["o11"]);
});

// Catches: a chat the app refused to stop staying invisible to the count for ever.
test("a chat still alive long after it was put to sleep counts again", async (t) => {
  t.mock.timers.enable({ apis: ["Date"] });
  const s = scene();
  s.many(CAP, "o", ageing);
  s.on();
  (await s.gov.acquireSlot("warm")).release();
  t.mock.timers.tick(EVICT_GRACE_MS + 1);
  await s.gov.acquireSlot("warm");
  assert.strictEqual(s.asleep.length, 2);
});

// Catches: background "prewarm" starts still refused because of Remote Control chats.
test("phone chats leave a background start its place", async () => {
  const s = scene();
  s.many(CAP, "rc", rc);
  s.on();
  assert.strictEqual((await s.gov.acquireSlot("prewarm")).yielded, false);
});

// Catches: resume after quit or after a lost process putting the person's chats to sleep.
test("a background start never puts a chat to sleep", async () => {
  const s = scene();
  s.many(CAP, "o", ageing);
  s.on();
  assert.strictEqual((await s.gov.acquireSlot("prewarm")).yielded, true);
  assert.deepStrictEqual(s.asleep, []);
});

// Catches: the extra places staying after the phone is disconnected.
test("a phone chat that turns Remote Control off counts as ordinary again", async () => {
  const s = scene();
  s.many(10, "rc", rc);
  s.many(CAP - 1, "o", ageing);
  s.on();
  s.sessions.get("rc0").remoteControlEnabled = false;
  s.sessions.get("rc0").idle = 0;
  await s.gov.acquireSlot("warm");
  assert.deepStrictEqual(s.asleep, [`o${CAP - 2}`]);
});

// Catches: places added for phone chats that the app does not count (no process, stopping, remote host).
test("phone chats the app does not count add no places", async () => {
  const s = scene();
  s.add("gone", { ...rc(), query: null });
  s.add("stopping", { ...rc(), isStopping: true });
  s.add("elsewhere", { ...rc(), backend: { countsTowardLocalProcessCap: () => false } });
  s.many(CAP, "o", ageing);
  s.on();
  await s.gov.acquireSlot("warm");
  assert.deepStrictEqual(s.asleep, [`o${CAP - 1}`]);
});

// Catches: parked phone chats, which the app counts, filling the cap again.
test("a phone chat the app holds outside the listed sessions adds its place too", async () => {
  const s = scene();
  s.many(CAP - 1, "o", ageing);
  const parked = { sessionId: "parked", query: {}, isStopping: false, ...rc(), backend: { countsTowardLocalProcessCap: () => true } };
  s.manager.heldSessions = function* () { yield* s.sessions.values(); yield parked; };
  s.gov.cfg.countActive = () => Me(s.manager);
  s.on();
  await s.gov.acquireSlot("warm");
  assert.deepStrictEqual(s.asleep, []);
});

// Catches: the app's memory sweep still trimming ordinary chats only because phone chats are many.
test("the app's pressure sweep leaves ordinary chats alone while only phone chats exceed the old cap", () => {
  const s = scene();
  s.many(10, "rc", rc);
  s.many(CAP - 2, "o", ageing); // the sweep itself keeps two places free
  s.on();
  s.gov.onPressure("warn", true);
  assert.deepStrictEqual(s.asleep, []);
});

// Catches: the new chat's hidden process thrown away whenever another chat starts at the cap.
for (const kind of ["user", "warm"]) {
  test(`the new chat's hidden process stays when a "${kind}" start reclaims at the cap`, async () => {
    const s = scene();
    s.add("new", { prewarmHidden: true });
    s.many(CAP - 1, "o", ageing);
    s.on();
    await s.manager.reclaimPrewarmSlots(kind);
    assert.strictEqual(s.sessions.has("new"), true);
  });
}

// Catches: the hidden process kept while the Mac is out of memory.
test("the new chat's hidden process is given up under critical memory", async () => {
  const s = scene();
  s.add("new", { prewarmHidden: true });
  s.many(CAP - 1, "o", ageing);
  s.gov.observedLevel = "critical";
  s.on();
  await s.manager.reclaimPrewarmSlots("user");
  assert.strictEqual(s.sessions.has("new"), false);
});

// Catches: an error in the raised cap reaching the app, or the same line logged at every read.
test("a session the cap cannot read leaves the app's own cap and one log line", () => {
  const s = scene();
  s.add("odd", { ...rc(), backend: undefined });
  s.on();
  assert.strictEqual(s.gov.currentCap(), CAP);
  assert.strictEqual(s.gov.currentCap(), CAP);
  assert.strictEqual(s.lines.length, 1);
});

// Catches: user and spare starts putting chats to sleep, which the app never did for them.
test("user and spare starts behave as before", async () => {
  const s = scene();
  s.many(CAP, "o", ageing);
  s.on();
  assert.strictEqual((await s.gov.acquireSlot("user")).yielded, false);
  assert.strictEqual((await s.gov.acquireSlot("spare")).yielded, false);
  assert.deepStrictEqual(s.asleep, []);
});

// Catches: a slot object whose release no longer lowers the app's own count.
test("releasing the slot gives the app its place back", async () => {
  const s = scene();
  s.on();
  const slot = await s.gov.acquireSlot("warm");
  assert.strictEqual(s.gov.effective(), 1);
  slot.release();
  assert.strictEqual(s.gov.effective(), 0);
});

// Catches: a later app version breaking starts, or a log line every second.
test("a limiter without a needed property stays the app's own and is reported once", async () => {
  const s = scene();
  s.many(CAP, "o", ageing);
  s.gov.passesIdleGuard = undefined;
  const own = s.gov.acquireSlot;
  s.on();
  s.on();
  assert.strictEqual(s.gov.acquireSlot, own);
  assert.strictEqual(s.lines.length, 1);
});

// Catches: an exception or a false alarm when the hook ticks before the app's manager exists.
test("no manager yet: nothing happens and nothing is logged", () => {
  const lines = [];
  ensure(undefined, { log: (m) => lines.push(m) });
  assert.deepStrictEqual(lines, []);
});

// Catches: an error inside the added rule reaching the app instead of its own answer.
test("an exception inside the rule gives the app's own answer", async () => {
  const s = scene();
  s.many(CAP, "o", () => ({ idle: 30 }));
  s.gov.memoryIsCritical = () => { throw new Error("changed"); };
  s.on();
  assert.strictEqual((await s.gov.acquireSlot("warm")).yielded, true);
});

// Catches: a chat that is already stopping taken off the count twice, so no room is made for the next one.
test("a chat that is stopping is taken off the count once", async () => {
  const s = scene();
  s.many(CAP, "o", ageing);
  s.on();
  (await s.gov.acquireSlot("warm")).release();
  s.sessions.get(`o${CAP - 1}`).isStopping = true;
  s.add("opened", { idle: 0 });
  await s.gov.acquireSlot("warm");
  assert.deepStrictEqual(s.asleep, [`o${CAP - 1}`, `o${CAP - 2}`]);
});

// Catches: every tick of the hook wrapping the limiter again, so the cap and the processes grow without end.
test("calling ensure again and again changes nothing", async () => {
  const s = scene();
  s.many(10, "rc", rc);
  s.many(CAP, "o", ageing);
  for (let i = 0; i < 5; i++) s.on();
  assert.strictEqual(s.gov.currentCap(), CAP + 10); // one place per phone chat
  await s.gov.acquireSlot("warm");
  assert.deepStrictEqual(s.asleep, [`o${CAP - 1}`]);
});

// Catches: one failed start leaving every later chat open rejected until the app restarts.
test("a start the app's limiter fails is rejected and the next one still starts", async () => {
  const s = scene();
  const count = s.gov.cfg.countActive;
  let broken = true;
  s.gov.cfg.countActive = () => { if (broken) throw new Error("COUNT-BROKE-7"); return count(); };
  s.on();
  await assert.rejects(s.gov.acquireSlot("warm"), /COUNT-BROKE-7/);
  broken = false;
  assert.strictEqual((await s.gov.acquireSlot("warm")).yielded, false);
});

// Catches: under critical memory a second eviction, or the opened chat refused, after room was already made.
test("critical memory at the limit with a victim: exactly one sleeps and the opened chat starts", async () => {
  const s = scene();
  s.many(CAP, "o", ageing);
  s.gov.observedLevel = "critical";
  s.on();
  assert.strictEqual((await s.gov.acquireSlot("warm")).yielded, false);
  assert.deepStrictEqual(s.asleep, [`o${CAP - 1}`]);
});

// Catches: a woken chat still marked as leaving: one process too many, and it cannot be chosen.
test("a chat woken again counts and can be put to sleep again", async () => {
  const s = scene();
  s.many(CAP, "o", ageing);
  s.on();
  (await s.gov.acquireSlot("warm")).release();
  s.sessions.get(`o${CAP - 1}`).query = {};
  await s.gov.acquireSlot("warm");
  assert.deepStrictEqual(s.asleep, [`o${CAP - 1}`, `o${CAP - 1}`]);
});
