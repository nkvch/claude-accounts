// One move request (state/restart/<sid>) handled against the running app: push the new login into the chat's
// process (swap.js), restart it when that cannot work, and say every step in state/running/<sid>.json.
const fs = require("fs");
const path = require("path");
const { SID } = require("./logic.js");

const PAUSE_MS = 5000;
const PAUSE_MAX_MS = 10 * 60 * 1000;
const GIVE_UP_MS = 30 * 60 * 1000;
const REVIVE_TRIES = 5;
const KEEP_STATUS_MS = 30 * 24 * 3600 * 1000;

const pause = (fails) => Math.min(PAUSE_MS * 2 ** (fails - 1), PAUSE_MAX_MS);

function createMover({ running, swapper, chosen, target, note, writeAtomic, log, manager }) {
  const busy = new Set();
  const told = new Map(); // sid -> what the status file says, without `at`
  // sid -> the request being handled: { asked, fails, until, failingSince, noted, pushed }; a newer pick starts afresh
  const requests = new Map();
  const lost = new Map(); // sid -> { tries, until }: our restart left the chat without a process
  const restartOnly = new WeakMap(); // input stream -> the account its process cannot be moved to in place

  // `since`: the status must not be older than the request it answers.
  function status(sid, { account, wanted, phase, code = "", detail = "" }, since = 0) {
    if (!SID.test(sid)) return;
    const body = { account, wanted, phase, code, detail };
    const text = JSON.stringify(body);
    const last = told.get(sid);
    if (last && last.text === text && last.at >= since) return;
    const at = Date.now();
    try {
      fs.mkdirSync(running, { recursive: true, mode: 0o700 });
      writeAtomic(path.join(running, `${sid}.json`), JSON.stringify({ ...body, at }), 0o600);
      told.set(sid, { text, at });
    } catch (e) {
      log(`status ${sid}: ${e.message}`);
    }
  }

  // The folder tells the pane and `acct` that this app has the feature.
  function prepare() {
    fs.mkdirSync(running, { recursive: true, mode: 0o700 });
    for (const entry of fs.readdirSync(running, { withFileTypes: true })) {
      if (!entry.isFile() || !SID.test(path.basename(entry.name, ".json"))) continue;
      const file = path.join(running, entry.name);
      if (Date.now() - fs.statSync(file).mtimeMs > KEEP_STATUS_MS) fs.rmSync(file, { force: true });
    }
  }

  async function handle(sid, file) {
    const app = manager();
    const asked = fs.statSync(file).mtimeMs;
    const session = app.sessions.get(sid);
    const choice = target(sid);
    const { wanted, unavailable: u } = choice;
    if (requests.get(sid)?.asked !== asked) requests.set(sid, { asked, fails: 0, until: 0 });
    const request = requests.get(sid);
    const account = () => swapper.on(sid) ?? chosen.get(sid) ?? "default";
    const say = (phase, code, detail, on = account()) => status(sid, { account: on, wanted, phase, code, detail }, asked);
    // Removed only when no newer pick arrived while this one was handled.
    const finish = () => {
      requests.delete(sid);
      lost.delete(sid);
      if (fs.statSync(file).mtimeMs === asked && target(sid).wanted === wanted) fs.rmSync(file, { force: true });
    };
    const arrived = (on) => {
      if (u) say("refused", u.code, u.detail, on);
      else say("on", "", "", on);
      finish();
    };
    // A push that got no answer may still have arrived: the chat may already be on the pick.
    const unknown = () => swapper.on(sid) === undefined;
    // Cannot now. A busy chat gets free, and where a chat runs is not known after an unanswered push, so neither is
    // ever called refused; anything else is given up after GIVE_UP_MS.
    const wait = (code, detail = "") => {
      if (code === "busy" || unknown()) {
        request.failingSince = undefined;
        return say("waiting", code, detail);
      }
      request.failingSince ??= Date.now();
      if (Date.now() - request.failingSince < GIVE_UP_MS) return say("waiting", code, detail);
      log(`${sid} move to ${wanted} given up: ${code}${detail && `, ${detail}`}; the next start applies it`);
      say("refused", code, detail);
      finish();
    };
    const later = (code, detail) => {
      request.fails += 1;
      request.until = Date.now() + pause(request.fails);
      wait(code, detail);
    };

    if (session?.isArchived) return arrived(choice.account); // its process ends; the next start reads the pick
    // A process being started was built with the old pick.
    if (app.inFlightStarts?.hasStartInFlight(sid) || session?.startResumeInFlight) return say("moving");
    const parked = app.spares?.has(sid) === true;
    if ((parked || session?.prewarmHidden) && !request.noted) {
      request.noted = true;
      note(sid, wanted);
    }
    // Nothing has run in a parked process and its claim fails on another account, so the first message goes
    // to the pick either way; the request stays until the chat is a session.
    if (parked) return say(u ? "refused" : "on", u?.code, u?.detail, choice.account);
    if (!session?.query) {
      const gone = lost.get(sid);
      // A hidden chat is started by its first message.
      if (session && gone && !session.prewarmHidden) return revive(sid, gone, app, say, finish);
      return arrived(choice.account); // nothing runs: the next start reads the pick
    }
    lost.delete(sid);
    if (Date.now() < request.until) return;

    if (swapper.on(sid) === wanted) {
      say("on");
      return finish();
    }
    // `choice.account` is then a fallback for starts. A running chat stays where it is: the login may be back in a
    // second (a file read half-written), and a refused one is the person's to replace.
    if (u?.code === "no-token" || (u && unknown())) return later(u.code, u.detail);
    if (u) {
      say("refused", u.code, u.detail);
      return finish();
    }

    const stream = session.inputStream;
    if (restartOnly.get(stream) !== wanted) {
      say("moving");
      const personWaiting = !request.pushed; // only the first try has a person waiting
      request.pushed = true;
      const r = await swapper.swap(sid, session, app.cliOAuthTokenKeeper, wanted, { personWaiting });
      if (r.ok) {
        log(`${sid} moved to ${wanted}`);
        return arrived(wanted);
      }
      if (r.code === "replaced" || r.code === "no-process") return say("waiting", "no-process");
      if (["no-token", "no-answer", "login", "phone-link"].includes(r.code)) return later(r.code, r.detail);
      restartOnly.set(stream, wanted);
      log(`${sid} cannot be moved in place (${r.detail}); restarting its process`);
    }
    // The push takes seconds. A pick that has become unavailable meanwhile would send the restarted chat to a fallback.
    const now = target(sid).unavailable;
    if (now) return later(now.code, now.detail);
    await restart(sid, app, wanted, { wait, later, arrived });
  }

  // The app's own quiet restart. Done only when a process then runs on the wanted account.
  async function restart(sid, app, wanted, { wait, later, arrived }) {
    if (!globalThis.__ccRestart) return later("error", "this app cannot restart a chat");
    const alive = () => Boolean(app.sessions.get(sid)?.query);
    const losing = () => {
      lost.set(sid, { tries: 0, until: 0 });
      wait("no-process");
    };
    let done;
    try {
      done = await globalThis.__ccRestart(sid);
    } catch (e) {
      log(`restart ${sid}: respawn failed: ${e?.message}`);
      return alive() ? later("error", "the restart failed") : losing();
    }
    if (!alive()) return losing();
    if (done && swapper.on(sid) === wanted) {
      log(`${sid} restarted onto its new subscription`);
      return arrived(wanted);
    }
    if (done) return later("error", "the restarted chat is not on the picked subscription");
    let why = "unknown";
    try { why = globalThis.__ccRestartWhy?.(sid) ?? why; } catch (e) { why = `unknown (${e.message})`; }
    if (why === "busy") return wait("busy");
    return wait(why === "remote control on" ? "phone-link" : "error", why);
  }

  async function revive(sid, gone, app, say, finish) {
    if (Date.now() < gone.until) return;
    if (gone.tries >= REVIVE_TRIES) {
      log(`${sid} has no process after ${gone.tries} starts; opening the chat starts it`);
      say("refused", "no-process");
      return finish();
    }
    gone.tries += 1;
    gone.until = Date.now() + pause(gone.tries);
    say("waiting", "no-process");
    try {
      await app.warmSession(sid, { userInitiated: true });
    } catch (e) {
      log(`${sid} start after our restart failed: ${e?.message}`);
    }
  }

  // One run per chat at a time: a chat that hangs holds up only itself, and its request stays.
  async function step(sid, file) {
    if (busy.has(sid)) return;
    busy.add(sid);
    try {
      await handle(sid, file);
    } finally {
      busy.delete(sid);
    }
  }

  return { step, status, prepare };
}

exports.createMover = createMover;
