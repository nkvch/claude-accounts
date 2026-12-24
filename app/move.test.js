// The move's own rules of time, with a push that answers what the test says. Whole moves are in hook.test.js.
const { test } = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { createMover } = require("./move.js");

const SID = "local_a";
const MIN = 60 * 1000;

// `code`: what every push answers, until a test sets `s.push`.
function scene(t, code) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ccmove-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const { __ccRestart, __ccRestartWhy } = globalThis;
  t.after(() => Object.assign(globalThis, { __ccRestart, __ccRestartWhy }));
  globalThis.__ccRestart = globalThis.__ccRestartWhy = undefined;
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const running = path.join(dir, "running");
  const file = path.join(dir, SID);
  const session = { query: {}, inputStream: {} };
  const manager = { sessions: new Map([[SID, session]]) };
  const chosen = new Map();
  const s = {
    running, session, manager, chosen,
    runsOn: "default",
    picked: { account: "cr", wanted: "cr" },
    pushes: [],
    push: async () => ({ ok: false, code }),
  };
  const mover = createMover({
    running, chosen, log() {}, note() {}, manager: () => manager,
    swapper: {
      on: () => s.runsOn,
      swap: (sid, of, keeper, name, { personWaiting }) => { s.pushes.push({ name, personWaiting }); return s.push(); },
    },
    target: () => s.picked,
    writeAtomic: (to, text) => fs.writeFileSync(to, text),
  });
  const pick = () => {
    t.mock.timers.tick(1); // so that each pick has a time of its own
    fs.writeFileSync(file, "");
    fs.utimesSync(file, new Date(), new Date());
  };
  pick();
  const status = () => JSON.parse(fs.readFileSync(path.join(running, `${SID}.json`), "utf8"));
  return Object.assign(s, {
    mover, pick, status,
    step: () => mover.step(SID, file),
    asked: () => fs.existsSync(file),
    phase: () => status().phase,
    // The next push waits until the test calls what this returns.
    hang() {
      let done;
      const answer = new Promise((resolve) => { done = resolve; });
      s.push = () => answer;
      return done;
    },
    async pass(ms) {
      for (let done = 0; done < ms && fs.existsSync(file); done += MIN / 2) {
        t.mock.timers.tick(MIN / 2);
        await mover.step(SID, file);
      }
    },
  });
}

// The chat's process ends while the app restarts it, as our own restart can leave it.
async function loseToRestart(s) {
  s.push = async () => ({ ok: false, code: "error" });
  globalThis.__ccRestart = async () => { s.session.query = undefined; return false; };
  await s.step();
}

// Catches: a chat that did not answer called refused, though its process may have taken the new login.
test("a push without an answer is never given up, whatever becomes of the pick", async (t) => {
  for (const [what, code] of [["it stays available", null], ["its login is refused", "login"], ["its token is gone", "no-token"]]) {
    await t.test(what, async (t) => {
      const s = scene(t);
      s.push = async () => { s.runsOn = undefined; return { ok: false, code: "no-answer" }; };
      await s.step();
      if (code) s.picked = { account: "default", wanted: "cr", unavailable: { code } };
      await s.pass(90 * MIN);
      assert.deepStrictEqual([s.phase(), s.asked()], ["waiting", true]);
    });
  }
});

// Catches: a working chat restarted onto the fallback account because the pick was lost while the push was under way.
test("a chat is not restarted when the pick has become unavailable", async (t) => {
  for (const code of ["login", "no-token"]) {
    await t.test(code, async (t) => {
      const s = scene(t);
      let restarts = 0;
      globalThis.__ccRestart = async () => { restarts++; return true; };
      s.push = async () => {
        s.picked = { account: "default", wanted: "cr", unavailable: { code } };
        return { ok: false, code: "error" };
      };
      await s.step();
      await s.pass(MIN);
      assert.strictEqual(restarts, 0);
      assert.strictEqual(s.status().account, "default");
    });
  }
});

// Catches: a request that cannot be done tried for ever, or given up at its first failure.
test("a login that cannot be had is given up after half an hour, not before", async (t) => {
  const s = scene(t, "login");
  await s.pass(29 * MIN);
  assert.deepStrictEqual([s.phase(), s.asked()], ["waiting", true]);
  await s.pass(20 * MIN);
  assert.deepStrictEqual([s.phase(), s.asked()], ["refused", false]);
});

// Catches: a new pick given up at once because the one before it had been failing for long.
test("a newer pick gets its own half hour", async (t) => {
  const s = scene(t, "login");
  await s.pass(29 * MIN);
  s.pick();
  await s.pass(20 * MIN);
  assert.deepStrictEqual([s.phase(), s.asked()], ["waiting", true]);
});

// Catches: files that are not this app's statuses deleted from the folder, or old statuses kept for ever.
test("only old status files are cleaned up", (t) => {
  const s = scene(t, "login");
  const old = new Date(Date.now() - 40 * 24 * 60 * MIN);
  fs.mkdirSync(s.running);
  for (const name of ["local_b.json", "notes.txt", "local_c.json"]) {
    fs.writeFileSync(path.join(s.running, name), "{}");
    if (name !== "local_c.json") fs.utimesSync(path.join(s.running, name), old, old);
  }
  s.mover.prepare();
  assert.deepStrictEqual(fs.readdirSync(s.running).sort(), ["local_c.json", "notes.txt"]);
});

// Catches: a restart that did not happen, or left the chat on the old account, reported as done.
test("a restart that did not put the chat on the pick is not done", async (t) => {
  for (const [what, restart] of [
    ["the app cannot restart", undefined],
    ["the restart throws, the process lives", async () => { throw new Error("respawn"); }],
    ["restarted, still on the old account", async () => true],
  ]) {
    await t.test(what, async (t) => {
      const s = scene(t, "error");
      globalThis.__ccRestart = restart;
      await s.step();
      assert.strictEqual(s.asked(), true);
      assert.notStrictEqual(s.phase(), "on");
    });
  }
});

// Catches: the pane and `acct` naming the picked account for a chat that has not left the old one.
test("until the chat is moved, the status names the account it still runs on", async (t) => {
  const refused = { account: "default", wanted: "cr", unavailable: { code: "login" } };
  const unpushable = { account: "default", wanted: "cr", unavailable: { code: "no-token" } };
  const step = (s) => s.step();
  for (const [what, code, phase, run] of [
    ["a process being started", "login", "moving", (s) => { s.session.startResumeInFlight = true; return s.step(); }],
    ["a push under way", "login", "moving", (s) => { s.hang(); s.step(); }],
    ["a login that cannot be had", "login", "waiting", step],
    ["no token", "no-token", "waiting", step],
    ["no answer", "no-answer", "waiting", (s) => { s.runsOn = undefined; s.chosen.set(SID, "bk"); return s.step(); }],
    ["a phone link", "phone-link", "waiting", step],
    ["a replaced process", "replaced", "waiting", step],
    ["a busy chat that needs a restart", "error", "waiting", (s) => {
      globalThis.__ccRestart = async () => false;
      globalThis.__ccRestartWhy = () => "busy";
      return s.step();
    }],
    ["a lost process being started again", "error", "waiting", async (s) => {
      await loseToRestart(s);
      s.manager.warmSession = async () => {};
      await s.step();
    }],
    ["the pick has no token yet", "login", "waiting", (s) => { s.picked = unpushable; return s.step(); }],
    ["the pick is refused", "login", "refused", (s) => { s.picked = refused; return s.step(); }],
    ["given up", "login", "refused", (s) => s.pass(90 * MIN)],
  ]) {
    await t.test(what, async (t) => {
      const s = scene(t, code);
      s.runsOn = "bk";
      await run(s);
      assert.deepStrictEqual([s.status().phase, s.status().account], [phase, "bk"]);
    });
  }
});

// Catches: the request dropped, or a push made, while a process is being started with the old pick.
test("a chat whose process is being started keeps its request", async (t) => {
  for (const [what, start] of [
    ["a start in flight", (s) => { s.manager.inFlightStarts = { hasStartInFlight: () => true }; }],
    ["a resume in flight", (s) => { s.session.startResumeInFlight = true; }],
  ]) {
    await t.test(what, async (t) => {
      const s = scene(t, "login");
      s.session.query = undefined;
      start(s);
      await s.step();
      assert.deepStrictEqual([s.asked(), s.phase(), s.pushes.length], [true, "moving", 0]);
    });
  }
});

// Catches: a second pick made during a push deleted together with the first one's request.
test("a pick made while a push is under way keeps its request", async (t) => {
  for (const [what, change] of [
    ["the pick is written, its request not yet", (s) => { s.picked = { account: "bk", wanted: "bk" }; }],
    ["the request is written again", (s) => s.pick()],
  ]) {
    await t.test(what, async (t) => {
      const s = scene(t);
      const answer = s.hang();
      const step = s.step();
      change(s);
      answer({ ok: true });
      await step;
      assert.strictEqual(s.asked(), true);
    });
  }
});

// Catches: a new pick waiting out the pause of the failed one, so picking another subscription does nothing.
test("a newer pick is pushed at once after a failure", async (t) => {
  const s = scene(t, "no-token");
  await s.step();
  s.picked = { account: "bk", wanted: "bk" };
  s.pick();
  await s.step();
  assert.deepStrictEqual(s.pushes.map((p) => p.name), ["cr", "bk"]);
});

// Catches: a failing push repeated at every step, or never tried again.
test("a failed push is repeated only after a pause", async (t) => {
  const s = scene(t, "no-token");
  await s.step();
  t.mock.timers.tick(1);
  await s.step();
  assert.strictEqual(s.pushes.length, 1);
  t.mock.timers.tick(MIN);
  await s.step();
  assert.strictEqual(s.pushes.length, 2);
});

// Catches: one thrown error leaving the chat's requests unhandled until the app restarts.
test("a step that throws does not block the chat's next step", async (t) => {
  const s = scene(t, "login");
  s.push = async () => { throw new Error("boom"); };
  await assert.rejects(s.step());
  await assert.rejects(s.step());
  assert.strictEqual(s.pushes.length, 2);
});

// Catches: the folder watch and the tick pushing the same request twice.
test("two steps of one chat at the same time push once", async (t) => {
  const s = scene(t);
  const answer = s.hang();
  const steps = [s.step(), s.step()];
  answer({ ok: true });
  await Promise.all(steps);
  assert.strictEqual(s.pushes.length, 1);
});

// Catches: a chat our restart left without a process started again every second, for ever.
test("a chat lost by our restart is started again with growing pauses, then given up", async (t) => {
  const s = scene(t);
  await loseToRestart(s);
  const starts = [];
  s.manager.warmSession = async () => { starts.push(Date.now()); };
  for (let second = 0; second < 3600 && s.asked(); second++) {
    t.mock.timers.tick(1000);
    await s.step();
  }
  assert.deepStrictEqual([s.asked(), s.phase()], [false, "refused"]);
  const gaps = starts.slice(1).map((at, i) => at - starts[i]);
  assert.ok(gaps.length > 1 && gaps.every((gap, i) => i === 0 || gap >= gaps[i - 1]) && gaps.at(-1) > gaps[0], `pauses: ${gaps}`);
});

// Catches: a chat restarted although the failure is not one a restart cures (a phone-linked chat, a fallback login).
test("only a process that cannot take the push is restarted", async (t) => {
  for (const [code, restarts] of [
    ["replaced", 0], ["no-process", 0], ["no-token", 0], ["login", 0], ["no-answer", 0], ["phone-link", 0], ["error", 1],
  ]) {
    await t.test(code, async (t) => {
      const s = scene(t, code);
      let called = 0;
      globalThis.__ccRestart = async () => { called++; return false; };
      await s.step();
      assert.deepStrictEqual([called, s.asked()], [restarts, true]);
    });
  }
});

// Catches: a sign-in window opened by every retry, or never for the person who just picked.
test("a person is waiting for the first push of a pick, not for its retries", async (t) => {
  const s = scene(t, "login");
  await s.step();
  await s.pass(MIN);
  s.pick();
  await s.step();
  const waited = s.pushes.map((p) => p.personWaiting);
  assert.deepStrictEqual([waited[0], waited.slice(1, -1).some(Boolean), waited.at(-1)], [true, false, true]);
  assert.ok(waited.length > 2, "there was a retry");
});

// Catches: an archived chat's ending process given another login.
test("an archived chat is not pushed into, and its request ends", async (t) => {
  const s = scene(t, "login");
  s.session.isArchived = true;
  await s.step();
  assert.deepStrictEqual([s.pushes.length, s.asked()], [0, false]);
});

// Catches: a chat that once lost its process to us woken later, though it went to sleep by itself.
test("a chat that got over our restart and then sleeps is not started by a later request", async (t) => {
  for (const [what, recover] of [
    ["its request was finished without a process", async (s) => {
      s.session.isArchived = true;
      await s.step();
      s.session.isArchived = false;
      s.pick();
    }],
    ["its process came back", async (s) => {
      Object.assign(s.session, { query: {}, inputStream: {} });
      s.push = async () => ({ ok: false, code: "no-answer" });
      await s.step();
      s.session.query = undefined;
    }],
  ]) {
    await t.test(what, async (t) => {
      const s = scene(t);
      await loseToRestart(s);
      let started = 0;
      s.manager.warmSession = async () => { started++; };
      await recover(s);
      await s.step();
      assert.deepStrictEqual([started, s.asked()], [0, false]);
    });
  }
});
