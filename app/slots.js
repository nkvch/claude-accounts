// A chat the person opens gets its process: phone (Remote Control) chats raise the app's cap instead of filling it,
// the longest idle ordinary chats sleep to make room, no other start takes the new chat's hidden process. See ensure().
const EVICT_GRACE_MS = 30 * 1000; // a chat put to sleep that is still alive after this was not stopped
// A start frees its own place and one more: a cap that falls (the phone link dropped) is reached step by step.
const SLEEP_MAX = 2;

const wrappers = new WeakSet();
const reported = new WeakSet();

// What the app counts against its cap.
const counted = (s) => Boolean(s?.query && !s.isStopping && s.backend.countsTowardLocalProcessCap());
const remote = (s) => s.remoteControlEnabled === true || s.remoteControlConnecting === true;
// Parked sessions are in the app's count too, not only the listed ones.
const held = (manager) => [...(manager.heldSessions?.() ?? manager.sessions.values())];

// A new chat's typed draft, or a message the app accepted and has not delivered.
const unsent = (s) => Boolean(s.prewarmHidden || s.sendMutex?.pending || s.inputStream?.pendingMessages?.().length
  || s.deferredSends?.length || s.sendsHeldAfterError?.length || s.heldAcrossLoss?.length || s.heldSteers?.entries?.length
  || s.heldUploads?.size || s.heldTurnStarts?.size || s.peerMessagesHeld?.size || s.sendsOnTheirWay?.size);

const usable = (manager) => {
  const gov = manager.cliGovernor;
  return typeof manager.sessions?.values === "function" && typeof manager.reclaimPrewarmSlots === "function"
    && ["acquireSlot", "effective", "memoryIsCritical", "passesIdleGuard"].every((k) => typeof gov?.[k] === "function")
    && ["cap", "peekLruIdleVictim", "evictVictim"].every((k) => typeof gov.cfg?.[k] === "function");
};

// Returns the kind to ask the app's limiter with: "user" (never refused) or the caller's own.
function decide(manager, gov, kind, leaving, log) {
  const byId = new Map(held(manager).map((s) => [s.sessionId, s]));
  for (const [sid, { query, at }] of leaving) {
    if (byId.get(sid)?.query !== query || Date.now() - at > EVICT_GRACE_MS) leaving.delete(sid);
  }
  const stillCounted = [...leaving.keys()].filter((sid) => counted(byId.get(sid))).length;
  const excess = gov.effective() - stillCounted - gov.cfg.cap() + 1; // the cap already covers phone chats
  const critical = gov.memoryIsCritical();
  const wanted = Math.min(SLEEP_MAX, critical ? Math.max(1, excess) : excess);

  const excluded = [...leaving.keys()];
  let slept = 0;
  while (slept < wanted) {
    const victim = gov.cfg.peekLruIdleVictim("warm", excluded);
    if (!victim || excluded.includes(victim.sessionId) || !gov.passesIdleGuard(victim)) break;
    excluded.push(victim.sessionId);
    const s = byId.get(victim.sessionId);
    if (!s || s.isRunning || remote(s) || unsent(s)) continue;
    leaving.set(victim.sessionId, { query: s.query, at: Date.now() });
    gov.cfg.evictVictim(victim.sessionId);
    log(`slots: putting ${victim.sessionId} to sleep for a ${kind} start`);
    slept++;
  }
  // Without room and without a victim the chat starts anyway: the person is looking at it.
  return critical && !slept ? kind : "user";
}

function ensure(manager, { log }) {
  if (!manager || wrappers.has(manager.cliGovernor?.acquireSlot)) return;
  if (!usable(manager)) {
    if (!reported.has(manager)) log("slots: the app's limiter has changed, left as it is");
    reported.add(manager);
    return;
  }
  const gov = manager.cliGovernor;
  const { acquireSlot: own } = gov;
  const { cap: ownCap } = gov.cfg;
  const { reclaimPrewarmSlots: ownReclaim } = manager;
  const leaving = new Map(); // sid -> the process being put to sleep
  let queue = Promise.resolve(); // one start at a time: the next must see this one's slot and victims
  let capFailed = false;

  gov.cfg.cap = () => {
    const base = ownCap.call(gov.cfg);
    try {
      const phones = held(manager).filter((s) => counted(s) && remote(s)).length;
      return base + Math.min(phones, base); // never without end: each process takes memory
    } catch (e) {
      if (!capFailed) log(`slots: ${e.message}; the app's own cap is used`);
      capFailed = true;
      return base;
    }
  };

  // The app drops the new chat's hidden process for any other start at the cap; only critical memory may.
  manager.reclaimPrewarmSlots = async (...args) => {
    if (gov.memoryIsCritical()) await ownReclaim.apply(manager, args);
  };

  const acquireSlot = (kind) => {
    if (kind !== "warm") return own.call(gov, kind); // "prewarm" is a background start: nobody sleeps for it
    const run = queue.then(() => {
      let asked = kind;
      try {
        asked = decide(manager, gov, kind, leaving, log);
      } catch (e) {
        log(`slots: ${e.message}; the app's own answer is used`);
      }
      return own.call(gov, asked);
    });
    queue = run.catch(() => {}); // the caller gets the rejection from `run`
    return run;
  };
  wrappers.add(acquireSlot);
  gov.acquireSlot = acquireSlot;
}

exports.ensure = ensure;
exports.EVICT_GRACE_MS = EVICT_GRACE_MS;
