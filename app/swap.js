// One chat's process and its login: what the app is told at its start, what it gets when it asks for a token, and
// the push of another token into the running process. Nothing is restarted here.
const crypto = require("crypto");

const VAR = "CLAUDE_CODE_OAUTH_TOKEN";
// With both set the CLI asks for Remote Control's own login separately (kind sessions), so the model token can change.
const SPLIT = { CLAUDE_CODE_SDK_HAS_SESSIONS_OAUTH_REFRESH: "1", CLAUDE_CODE_SDK_HAS_QUIET_SESSIONS_ASK: "1" };
const DESKTOP_KINDS = new Set(["sessions", "sessions_quiet", "gateway"]);

// `chosen`: session id -> account its process runs on. `tokenFor(name)`: a subscription's stored token.
// `settingsOf(name)`: what else the account sets in a process, as a text to compare.
function create({ chosen, tokenFor, settingsOf = () => "", log, timeoutMs, inPlace = () => true }) {
  const moving = new Map(); // sid -> { name, inFlight }: pushed or being pushed, not confirmed
  const held = new Map(); // sid -> the borrowed token the process holds
  const taken = new WeakMap(); // stream -> record we took out of the app's map
  const prepared = new WeakMap(); // record of a process started with SPLIT and our callback -> its account's settings
  const pushWas = new WeakMap(); // record out of the app's map -> its pushSupported
  let toldNoRecord = false;

  const current = (sid) => chosen.get(sid) ?? "default";

  // The app holds a record across an await, so one out of its map also says it takes no push.
  function takeOut(keeper, stream, record) {
    keeper.cliOAuthTokens.delete(stream);
    taken.set(stream, record);
    pushWas.set(record, record.pushSupported);
    record.pushSupported = false;
  }

  function putBack(keeper, stream, record) {
    record.pushSupported = pushWas.get(record);
    keeper.cliOAuthTokens.set(stream, record);
    taken.delete(stream);
  }

  // The desktop login of the account the process was started with, within the time limit of a push. A process that ran
  // on the app's everyday login (inference only, Remote Control asks for its own) gets that one back, if it is to be had.
  async function desktopLogin(keeper, record, personWaiting) {
    const { spawnIdentity: accountUuid, spawnOrgId: orgId } = record;
    const account = accountUuid && accountUuid !== "?" && orgId ? { accountUuid, orgId } : undefined;
    let timer;
    try {
      const late = new Promise((done) => { timer = setTimeout(done, timeoutMs, { result: { ok: false, reason: { type: "no answer" } } }); });
      const got = record.everyday && keeper.getCcdSpawnCredentialWithMargin
        ? keeper.getCcdSpawnCredentialWithMargin({ personWaiting }, account)
        : keeper.getCcdOauthTokenWithMargin({ personWaiting }, account).then((result) => ({ result, kind: "sessions" }));
      return await Promise.race([got, late]);
    } catch (e) {
      return { result: { ok: false, reason: { type: e.name } } };
    } finally {
      clearTimeout(timer);
    }
  }

  // The account an ask is answered for. While a push waits for its answer, borrowed on either side wins.
  function askAccount(sid) {
    const target = moving.get(sid);
    if (!target) return current(sid);
    if (target.inFlight && target.name === "default") return current(sid);
    return target.name;
  }

  function borrowedAnswer(sid, name, ask) {
    try {
      const token = tokenFor(name);
      if (token && token !== held.get(sid)) { held.set(sid, token); return token; }
    } catch (e) {
      log(`${sid} ask: cannot read the token of ${name}: ${e.message}`);
    }
    try { ask?.onDecline?.("refresh_failed"); } catch (e) { log(`${sid} ask: decline failed: ${e.message}`); }
    return null;
  }

  // The app's token-keeper line (patch.js). Returns the callback the process asks for tokens with.
  function track(sid, env, keeper, stream, opts, desktopToken) {
    const borrowed = current(sid) !== "default";
    moving.delete(sid); // a new process: nothing of an earlier push is left
    if (opts.sshHostKey !== undefined || !inPlace()) return borrowed ? undefined : keeper.trackCliOAuthToken(stream, opts);
    const appAsk = keeper.trackCliOAuthToken(stream, borrowed ? { ...opts, spawnToken: desktopToken } : opts);
    try {
      const record = keeper.cliOAuthTokens?.get(stream);
      if (!record) {
        if (!toldNoRecord) log("swap: the app's token keeper keeps no record here; chats are moved by a restart");
        toldNoRecord = true;
        return borrowed ? undefined : appAsk;
      }
      record.answersSessionsAsk = true;
      prepared.set(record, settingsOf(current(sid)));
      if (borrowed) {
        takeOut(keeper, stream, record);
        held.set(sid, env[VAR]);
      } else {
        held.delete(sid);
      }
      Object.assign(env, SPLIT);
    } catch (e) {
      log(`${sid} swap: cannot prepare the process: ${e.message}`);
      return borrowed ? undefined : appAsk;
    }
    return async (ask) => {
      if (DESKTOP_KINDS.has(ask?.kind)) return appAsk(ask);
      const name = askAccount(sid);
      if (name !== "default") return borrowedAnswer(sid, name, ask);
      const answer = await appAsk(ask);
      const now = askAccount(sid); // a move to a subscription may have begun while the app was answering
      return now === "default" ? answer : borrowedAnswer(sid, now, ask);
    };
  }

  // { ok: true } or { ok: false, code, detail }. Codes: the status file's, plus "replaced" (try again).
  async function swap(sid, session, keeper, name, { personWaiting = false } = {}) {
    const { query, inputStream: stream } = session;
    if (!query || !stream) return { ok: false, code: "no-process" };
    const record = keeper?.cliOAuthTokens?.get(stream) ?? taken.get(stream);
    if (!record || !prepared.has(record)) {
      const phone = session.remoteControlEnabled === true || session.remoteControlConnecting === true;
      return { ok: false, code: phone ? "phone-link" : "error", detail: "the process was not prepared for a move" };
    }
    // The process sends a pushed token where its start told it to: another host or proxy needs a new process.
    if (prepared.get(record) !== settingsOf(name)) {
      return { ok: false, code: "error", detail: `${name} has other settings than the process was started with` };
    }
    const replaced = () => session.query !== query || session.inputStream !== stream;

    let token, everyday;
    if (name === "default") {
      const { result: r, kind } = await desktopLogin(keeper, record, personWaiting);
      if (!r.ok || !r.token) return { ok: false, code: "login", detail: `desktop login: ${r.reason?.type ?? "no token"}` };
      token = r.token;
      everyday = kind === "everyday" || undefined;
    } else {
      token = tokenFor(name);
      if (!token) return { ok: false, code: "no-token" };
    }
    if (replaced()) return { ok: false, code: "replaced" };

    const before = moving.get(sid);
    const target = { name, inFlight: true };
    const wasInMap = keeper.cliOAuthTokens.get(stream) === record;
    moving.set(sid, target);
    if (wasInMap) takeOut(keeper, stream, record);
    // Nothing changed in the process: the records and the asks are as before this push.
    const undo = (result) => {
      if (wasInMap) putBack(keeper, stream, record);
      if (before) moving.set(sid, before); else moving.delete(sid);
      return result;
    };
    const lost = () => {
      if (moving.get(sid) === target) moving.delete(sid);
      return { ok: false, code: "replaced" };
    };

    let timer;
    try {
      const id = crypto.randomUUID();
      const answer = query.awaitControlResponse(id).then((r) => ({ r }), (error) => ({ error }));
      if (!stream.enqueueControl({ type: "update_environment_variables", variables: { [VAR]: token }, request_id: id })) {
        return undo({ ok: false, code: "no-process" });
      }
      const got = await Promise.race([answer, new Promise((done) => { timer = setTimeout(done, timeoutMs, null); })]);
      if (replaced()) return lost();
      if (!got) { // unknown: asks treat the chat as on the new account until a later push is answered
        target.inFlight = false;
        return { ok: false, code: "no-answer" };
      }
      if (got.error || !got.r?.response?.applied?.includes(VAR)) {
        return undo({ ok: false, code: "error", detail: "the process refused the new login" });
      }
    } catch (e) {
      return undo({ ok: false, code: "error", detail: e.message });
    } finally {
      clearTimeout(timer);
    }

    chosen.set(sid, name);
    moving.delete(sid);
    if (name === "default") {
      record.token = token;
      record.pushed = undefined;
      record.expiresAt = undefined;
      record.everyday = everyday;
      putBack(keeper, stream, record);
      held.delete(sid);
    } else {
      held.set(sid, token);
    }
    return { ok: true };
  }

  // The account the process is known to run on; undefined after a push that got no answer.
  const on = (sid) => (moving.has(sid) ? undefined : current(sid));

  return { track, swap, on };
}

exports.create = create;
