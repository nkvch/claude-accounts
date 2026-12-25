const { test } = require("node:test");
const assert = require("node:assert");
const swapping = require("./swap.js");

const VAR = "CLAUDE_CODE_OAUTH_TOKEN";
const tick = () => new Promise((r) => setImmediate(r));

// The app's token keeper: a record per stream, and a callback that hands out the desktop login's token.
function fakeKeeper() {
  const keeper = {
    cliOAuthTokens: new WeakMap(),
    opts: [],
    trackCliOAuthToken(stream, opts) {
      keeper.opts.push(opts);
      keeper.cliOAuthTokens.set(stream, { token: opts.spawnToken, pushed: "old", expiresAt: 1, pushSupported: true, spawnIdentity: "acc-1", spawnOrgId: "org-1", ...(opts.everyday && { everyday: true }) });
      return async () => { keeper.appAsks++; return "desktop-token"; };
    },
    appAsks: 0,
    reads: [],
    desktop: async () => ({ ok: true, token: "desktop-new" }),
    getCcdOauthTokenWithMargin: (opts, account) => { keeper.reads.push([opts.personWaiting, account]); return keeper.desktop(); },
  };
  return keeper;
}

// One chat process: its input stream records the pushed frames, its query answers them when the test says.
function fakeSession() {
  const waiting = new Map();
  const pushed = [];
  return {
    pushed,
    query: { awaitControlResponse: (id) => new Promise((resolve, reject) => waiting.set(id, { resolve, reject })) },
    inputStream: { enqueueControl: (frame) => { pushed.push(frame); return true; } },
    remoteControlEnabled: false,
    answer(applied = [VAR]) {
      const frame = pushed.at(-1);
      waiting.get(frame.request_id).resolve({ subtype: "success", response: { applied } });
    },
    reject() { waiting.get(pushed.at(-1).request_id).reject(new Error("the CLI answered with an error")); },
  };
}

function setup({ account = "default", tokens = { cr: "fake-cr", bk: "fake-bk" }, timeoutMs = 1000, sessionExtra, settingsOf, inPlace = true } = {}) {
  const chosen = new Map([["local_a", account]]);
  const lines = [];
  const sw = swapping.create({ chosen, tokenFor: (n) => tokens[n], settingsOf, log: (m) => lines.push(m), timeoutMs, inPlace: () => inPlace });
  const keeper = fakeKeeper();
  const session = { ...fakeSession(), ...sessionExtra };
  const env = account === "default" ? { [VAR]: "desktop-token" } : { [VAR]: tokens[account] };
  const ask = sw.track("local_a", env, keeper, session.inputStream, { spawnToken: env[VAR] }, "desktop-token");
  const inMap = () => keeper.cliOAuthTokens.get(session.inputStream);
  const declined = [];
  const asked = (kind) => ask({ kind, onDecline: (r) => declined.push(r) });
  return { sw, chosen, keeper, session, env, ask, asked, declined, inMap, lines, tokens };
}

// Catches: a start that does not prepare the process for Remote Control asking for its own login.
test("a started process is prepared: it asks for the phone link's login separately", () => {
  const s = setup();
  assert.strictEqual(s.env.CLAUDE_CODE_SDK_HAS_SESSIONS_OAUTH_REFRESH, "1");
  assert.strictEqual(s.env.CLAUDE_CODE_SDK_HAS_QUIET_SESSIONS_ASK, "1");
  assert.strictEqual(s.inMap().answersSessionsAsk, true);
});

// Catches: a chat started on a borrowed subscription staying in the app's map, which pushes the desktop token into it.
test("a borrowed start is kept out of the app's records, and the app is told the desktop's token, not the borrowed one", () => {
  const s = setup({ account: "cr" });
  assert.strictEqual(s.inMap(), undefined);
  assert.strictEqual(s.keeper.opts[0].spawnToken, "desktop-token");
});

// Catches: a 401 on a borrowed chat answered with the desktop login, silently moving the chat back.
test("an ask on a borrowed chat is declined, never answered with the desktop token", async () => {
  const s = setup({ account: "cr" });
  assert.strictEqual(await s.asked(undefined), null);
  assert.deepStrictEqual(s.declined, ["refresh_failed"]);
  assert.strictEqual(s.keeper.appAsks, 0, "the app's own callback renews and records the desktop login");
});

// Catches: a subscription logged in again never reaching a running chat.
test("an ask on a borrowed chat gets the subscription's new token after it was added again", async () => {
  const s = setup({ account: "cr" });
  s.tokens.cr = "fake-cr-2";
  assert.strictEqual(await s.asked(undefined), "fake-cr-2");
  assert.strictEqual(await s.asked(undefined), null);
});

// Catches: Remote Control losing the phone because its own asks are declined on a borrowed chat.
test("Remote Control asks get the desktop login on a borrowed chat", async () => {
  const s = setup({ account: "cr" });
  for (const kind of ["sessions", "sessions_quiet"]) assert.strictEqual(await s.asked(kind), "desktop-token");
});

// Catches: a proxy gateway's ask declined because the chat's model login is borrowed.
test("a gateway ask on a borrowed chat goes to the app", async () => {
  const s = setup({ account: "cr" });
  assert.strictEqual(await s.asked("gateway"), "desktop-token");
});

// Catches: a move reported as done without the process's answer, or not remembered.
test("a move the process applies is done: pushed once, remembered, and the record leaves the app's map", async () => {
  const s = setup();
  const move = s.sw.swap("local_a", s.session, s.keeper, "cr");
  await tick();
  s.session.answer();
  assert.deepStrictEqual(await move, { ok: true });
  assert.deepStrictEqual(s.session.pushed.map((f) => [f.type, f.variables[VAR]]), [["update_environment_variables", "fake-cr"]]);
  assert.strictEqual(s.chosen.get("local_a"), "cr");
  assert.strictEqual(s.sw.on("local_a"), "cr");
  assert.strictEqual(s.inMap(), undefined);
  assert.strictEqual(await s.asked(undefined), null);
});

// Catches: a subscription's token pushed into a process that sends it to another account's host.
test("a subscription with settings of its own is not pushed into a process started without them", async () => {
  const s = setup({ settingsOf: (name) => (name === "bk" ? "another host" : "") });
  assert.strictEqual((await s.sw.swap("local_a", s.session, s.keeper, "bk")).ok, false);
  assert.deepStrictEqual(s.session.pushed, []);
  assert.strictEqual(s.sw.on("local_a"), "default");
});

// Catches: the way back leaving the chat unknown to the app, or with a stale token and expiry on its record.
test("there and back: the record returns with the new desktop token, and asks get the desktop login again", async () => {
  const s = setup();
  for (const name of ["cr", "default"]) {
    const move = s.sw.swap("local_a", s.session, s.keeper, name);
    await tick();
    s.session.answer();
    assert.deepStrictEqual(await move, { ok: true });
  }
  assert.strictEqual(s.session.pushed.at(-1).variables[VAR], "desktop-new");
  assert.strictEqual(s.inMap().token, "desktop-new");
  assert.strictEqual(s.inMap().pushed, undefined);
  assert.strictEqual(s.inMap().expiresAt, undefined);
  assert.strictEqual(await s.asked(undefined), "desktop-token");
});

// Catches: a refused push counted as a move, or the record lost.
test("a move the process refuses changes nothing", async () => {
  const s = setup();
  const before = s.inMap();
  const move = s.sw.swap("local_a", s.session, s.keeper, "cr");
  await tick();
  s.session.answer([]);
  assert.strictEqual((await move).ok, false);
  assert.strictEqual(s.chosen.get("local_a"), "default");
  assert.strictEqual(s.inMap(), before);
  assert.strictEqual(await s.asked(undefined), "desktop-token");
});

// Catches: an error from the process (the awaited answer rejects) counted as a move.
test("a push the process answers with an error is not done", async () => {
  const s = setup();
  const before = s.inMap();
  const move = s.sw.swap("local_a", s.session, s.keeper, "cr");
  await tick();
  s.session.reject();
  assert.strictEqual((await move).ok, false);
  assert.strictEqual(s.chosen.get("local_a"), "default");
  assert.strictEqual(s.inMap(), before);
});

// Catches: a push that could not be sent leaving the app without its record of the chat.
test("a push that throws while being sent leaves the app's record where it was", async () => {
  const s = setup();
  const before = s.inMap();
  s.session.inputStream.enqueueControl = () => { throw new Error("closed"); };
  assert.strictEqual((await s.sw.swap("local_a", s.session, s.keeper, "cr")).ok, false);
  assert.strictEqual(s.inMap(), before);
  assert.strictEqual(before.pushSupported, true);
});

// Catches: a refused second push forgetting that the first one may have arrived.
test("a refused push after an unanswered one leaves the chat's account unknown", async () => {
  const s = setup({ timeoutMs: 10 });
  await s.sw.swap("local_a", s.session, s.keeper, "cr");
  const move = s.sw.swap("local_a", s.session, s.keeper, "cr");
  await tick();
  s.session.answer([]);
  assert.strictEqual((await move).ok, false);
  assert.strictEqual(s.sw.on("local_a"), undefined);
  assert.strictEqual(await s.asked(undefined), "fake-cr");
});

// Catches: after an unanswered push, asks still served from the account the person moved the chat away from.
test("after a push without an answer, asks are served from the picked account, in both directions", async () => {
  for (const [from, to, token] of [["cr", "default", "desktop-token"], ["default", "cr", "fake-cr"]]) {
    const s = setup({ account: from, timeoutMs: 10 });
    assert.strictEqual((await s.sw.swap("local_a", s.session, s.keeper, to)).code, "no-answer");
    assert.strictEqual(await s.asked(undefined), token, `${from} to ${to}`);
  }
});

// Catches: an unanswered push of an old process deciding which login its replacement gets.
test("a new process of the chat forgets the unanswered push of the old one", async () => {
  const s = setup({ timeoutMs: 10 });
  await s.sw.swap("local_a", s.session, s.keeper, "cr");
  const ask = s.sw.track("local_a", { [VAR]: "desktop-token" }, s.keeper, fakeSession().inputStream, { spawnToken: "desktop-token" }, "desktop-token");
  assert.strictEqual(await ask({}), "desktop-token");
  assert.strictEqual(s.sw.on("local_a"), "default");
});

// Catches: a silent process counted as moved, or the desktop token handed to a chat that may already be borrowed.
test("no answer: not done, and asks already treat the chat as being on the new account", async () => {
  const s = setup({ timeoutMs: 10 });
  assert.strictEqual((await s.sw.swap("local_a", s.session, s.keeper, "cr")).code, "no-answer");
  assert.strictEqual(s.chosen.get("local_a"), "default");
  assert.strictEqual(s.sw.on("local_a"), undefined);
  assert.strictEqual(s.inMap(), undefined);
  assert.strictEqual(await s.asked(undefined), "fake-cr");
});

// Catches: an ask that arrives while the move waits being answered with the desktop token.
test("an ask during a move to a borrowed subscription gets that subscription, even one that began before it", async () => {
  const s = setup();
  const early = s.asked(undefined);
  const move = s.sw.swap("local_a", s.session, s.keeper, "cr");
  assert.strictEqual(await early, "fake-cr");
  await tick();
  assert.strictEqual(await s.asked(undefined), null);
  s.session.answer();
  await move;
});

// Catches: a borrowed chat moving to the desktop login getting its token before the process confirmed.
test("an ask during a move back to the desktop login is not answered with the desktop token", async () => {
  const s = setup({ account: "cr" });
  const move = s.sw.swap("local_a", s.session, s.keeper, "default");
  await tick();
  assert.strictEqual(await s.asked(undefined), null);
  s.session.answer();
  await move;
});

// Catches: the answer of a replaced process marking the new one as moved.
test("the process replaced during the move: not done", async () => {
  const s = setup();
  const move = s.sw.swap("local_a", s.session, s.keeper, "cr");
  await tick();
  s.session.query = { awaitControlResponse: () => new Promise(() => {}) };
  s.session.answer();
  assert.strictEqual((await move).ok, false);
  assert.strictEqual(s.chosen.get("local_a"), "default");
});

// Catches: a hidden process that became a chat (same id, new stream) getting the desktop token on a borrowed subscription.
test("a claimed hidden process: the callback of either stream declines on a borrowed chat", async () => {
  const s = setup({ account: "cr" });
  const stream = { enqueueControl: () => true };
  const claimed = s.sw.track("local_a", { [VAR]: "fake-cr" }, s.keeper, stream, { spawnToken: "fake-cr" }, "desktop-token");
  assert.strictEqual(s.keeper.cliOAuthTokens.get(stream), undefined);
  assert.strictEqual(await claimed({}), null);
  assert.strictEqual(await s.asked(undefined), null);
});

// Catches: a push (or a restart) of a phone-linked chat whose process was not prepared, which drops the phone.
test("a Remote Control chat, linked or connecting, whose process was not prepared is not pushed", async () => {
  for (const flag of ["remoteControlEnabled", "remoteControlConnecting"]) {
    const s = setup({ sessionExtra: { [flag]: true } });
    const stream = { enqueueControl: () => assert.fail("pushed") };
    s.session.inputStream = stream;
    s.keeper.cliOAuthTokens.set(stream, {});
    assert.strictEqual((await s.sw.swap("local_a", s.session, s.keeper, "cr")).code, "phone-link", flag);
  }
});

// Catches: a token written to the log.
test("an app keeper without a record: the env is left alone, a borrowed chat gets no callback, no token is logged", () => {
  const chosen = new Map([["local_a", "cr"]]);
  const lines = [];
  const sw = swapping.create({ chosen, tokenFor: () => "fake-cr", log: (m) => lines.push(m), timeoutMs: 10 });
  const env = { [VAR]: "fake-cr" };
  const keeper = { cliOAuthTokens: new WeakMap(), trackCliOAuthToken: () => async () => "desktop-token" };
  assert.strictEqual(sw.track("local_a", env, keeper, {}, { spawnToken: "fake-cr" }, "desktop-token"), undefined);
  assert.deepStrictEqual(env, { [VAR]: "fake-cr" });
  assert.ok(lines.length === 1 && !lines[0].includes("fake-cr"));
});

// Catches: the app, holding the record across an await, pushing the desktop login into a chat that was moved meanwhile.
test("a record out of the app's map takes no push, and takes them again on the way back", async () => {
  const s = setup();
  const record = s.inMap();
  for (const [name, takes] of [["cr", false], ["default", true]]) {
    const move = s.sw.swap("local_a", s.session, s.keeper, name);
    await tick();
    s.session.answer();
    await move;
    assert.strictEqual(record.pushSupported, takes);
  }
});

// Catches: a chat of one desktop account given the login of another one signed in meanwhile.
test("the way back reads the desktop login of the account the chat was started with", async () => {
  const s = setup({ account: "cr" });
  s.keeper.desktop = async () => ({ ok: false, reason: { type: "account_mismatch" } });
  const got = await s.sw.swap("local_a", s.session, s.keeper, "default", { personWaiting: true });
  assert.strictEqual(got.code, "login");
  assert.deepStrictEqual(s.keeper.reads, [[true, { accountUuid: "acc-1", orgId: "org-1" }]]);
  assert.strictEqual(s.session.pushed.length, 0);
});

// Catches: a hung read of the desktop login keeping the chat "moving" for ever.
test("a desktop login that is never read ends the try", async () => {
  const s = setup({ account: "cr", timeoutMs: 10 });
  s.keeper.desktop = () => new Promise(() => {});
  assert.strictEqual((await s.sw.swap("local_a", s.session, s.keeper, "default")).code, "login");
});

// The app starts chats on an everyday login where the server has it on: another token kind, read by another call.
function setupEveryday(account) {
  const s = setup({ account });
  s.keeper.getCcdSpawnCredentialWithMargin = async (opts, acc) => {
    s.keeper.reads.push(["spawn", acc]);
    return s.everydayAnswer ?? { result: { ok: true, token: "everyday-new" }, kind: "everyday" };
  };
  const stream = s.session.inputStream;
  const env = { [VAR]: account === "default" ? "everyday-token" : "fake-cr" };
  s.ask = s.sw.track("local_a", env, s.keeper, stream, { spawnToken: env[VAR], everyday: true }, "everyday-token");
  const record = () => s.keeper.cliOAuthTokens.get(stream);
  const move = async (name) => {
    const done = s.sw.swap("local_a", s.session, s.keeper, name);
    await tick();
    s.session.answer();
    return done;
  };
  return { ...s, s, env, record, move };
}

// Catches: every move on an app with everyday logins falling back to a restart, which waits while the chat works.
test("a chat on an everyday login moves to a subscription and back in the same process", async () => {
  const { s, move, record } = setupEveryday("default");
  assert.deepStrictEqual(await move("cr"), { ok: true });
  assert.strictEqual(s.session.pushed.at(-1).variables[VAR], "fake-cr");
  assert.strictEqual(record(), undefined, "the app pushes its renewed login into chats it still lists");
  assert.deepStrictEqual(await move("default"), { ok: true });
  assert.strictEqual(s.session.pushed.at(-1).variables[VAR], "everyday-new");
  assert.strictEqual(record().everyday, true, "the app renews an everyday login only in a record marked so");
});

// Catches: a chat started on a subscription getting the app's full login back where the app gives chats an everyday one.
test("a chat started on a subscription goes back to the everyday login, of its own account", async () => {
  const { s, move } = setupEveryday("cr");
  assert.deepStrictEqual(await move("default"), { ok: true });
  assert.strictEqual(s.session.pushed.at(-1).variables[VAR], "everyday-new");
  assert.deepStrictEqual(s.keeper.reads, [["spawn", { accountUuid: "acc-1", orgId: "org-1" }]]);
});

// Catches: a full login booked as an everyday one, which the app then neither renews nor recognises.
test("when no everyday login is to be had the chat's record says so", async () => {
  const { s, move, record } = setupEveryday("cr");
  s.everydayAnswer = { result: { ok: true, token: "full-new" }, kind: "sessions" };
  assert.deepStrictEqual(await move("default"), { ok: true });
  assert.strictEqual(s.session.pushed.at(-1).variables[VAR], "full-new");
  assert.strictEqual(record().everyday, undefined);
});

// Starts the app's own callback serves: [what, the start's options, setup's options]
const APP_STARTS = [["ssh", { sshHostKey: "host" }], ["moves in place switched off", {}, { inPlace: false }]];

// Catches: an ssh chat's token being replaced by ours.
test("an ssh or switched-off start is left to the app", () => {
  for (const [what, opts, options] of APP_STARTS) {
    const s = setup(options);
    const env = {};
    const stream = {};
    s.sw.track("local_a", env, s.keeper, stream, opts, "desktop-token");
    assert.deepStrictEqual(env, {}, what);
    assert.strictEqual(s.keeper.cliOAuthTokens.get(stream).answersSessionsAsk, undefined, what);
  }
});

// Catches: such a start of a borrowed chat given the app's callback, which after a 401 moves it to the desktop login.
test("an ssh or switched-off start of a borrowed chat gets no callback", () => {
  for (const [what, opts, options] of APP_STARTS) {
    const s = setup({ account: "cr", ...options });
    assert.strictEqual(s.sw.track("local_a", { [VAR]: "fake-cr" }, s.keeper, {}, opts, "desktop-token"), undefined, what);
  }
});

// Catches: a borrowed chat whose process could not be prepared given the app's callback, so the desktop login.
test("a borrowed chat whose record cannot be written gets no callback", () => {
  const s = setup({ account: "cr" });
  const keeper = fakeKeeper();
  const trackPlain = keeper.trackCliOAuthToken;
  keeper.trackCliOAuthToken = (stream, opts) => {
    const ask = trackPlain(stream, opts);
    Object.defineProperty(keeper.cliOAuthTokens.get(stream), "answersSessionsAsk", { set() { throw new Error("read only"); } });
    return ask;
  };
  assert.strictEqual(s.sw.track("local_a", { [VAR]: "fake-cr" }, keeper, {}, { spawnToken: "fake-cr" }, "desktop-token"), undefined);
});
