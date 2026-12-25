const { test, beforeEach } = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawn } = require("child_process");
const { once } = require("events");

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), "acct-home-"));
const SESSIONS = fs.mkdtempSync(path.join(os.tmpdir(), "acct-sessions-"));
process.env.CLAUDE_ACCOUNTS_HOME = HOME;
process.env.CC_SESSIONS_ROOT = SESSIONS;
const logic = require(process.env.LOGIC_UNDER_TEST || "./logic.js");

// A fake safeStorage: "ciphertext" is the text with a prefix, base64'd; anything else does not decrypt.
const cipher = (text) => Buffer.from(`enc:${text}`).toString("base64");
globalThis.__ccDecrypt = (b64) => {
  const t = Buffer.from(b64, "base64").toString();
  if (!t.startsWith("enc:")) throw new Error("not ciphertext of this store");
  return t.slice(4);
};
const encStore = (tokens) => Object.fromEntries(Object.entries(tokens).map(([k, v]) => [k, cipher(v)]));

const DAY = 24 * 3600 * 1000;
const write = (rel, data) => {
  const f = path.join(HOME, rel);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, typeof data === "string" ? data : JSON.stringify(data));
};
const overrides = () => { try { return JSON.parse(fs.readFileSync(path.join(HOME, "state/overrides.json"), "utf8")); } catch { return {}; } };
const config = (extra = {}) => write("accounts.json", {
  accounts: { default: {}, cr: { tokenKey: "CC_TOKEN_CR", proX: 10 }, bk: { tokenKey: "CC_TOKEN_BK", proX: 1 } },
  sessionStore: "a/b", ...extra,
});
const good = () => ({ five: 0, seven: 0, sevenReset: Date.now() + 30 * DAY, status: "allowed", at: Date.now() });
const desktopEnv = () => ({ CLAUDE_CODE_OAUTH_TOKEN: "desktop-token", CLAUDE_CODE_USER_EMAIL: "me@example.com" });
const run = (sid, state, cwd = "/tmp/proj") => {
  const env = desktopEnv();
  logic.acct(state, sid, cwd, env);
  return env;
};
const child = (sid, parent) => {
  const dir = path.join(SESSIONS, "a/b");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${sid}.json`), JSON.stringify({ spawnedFrom: { sessionId: parent }, createdAt: Date.now() }));
};

beforeEach(() => {
  fs.rmSync(path.join(HOME, "state"), { recursive: true, force: true });
  fs.rmSync(path.join(SESSIONS, "a"), { recursive: true, force: true });
  config();
  fs.rmSync(path.join(HOME, "tokens.env"), { force: true });
  write("tokens.enc", encStore({ CC_TOKEN_CR: "fake-cr", CC_TOKEN_BK: "fake-bk" }));
  write("state/limits.json", { cr: good(), bk: good() });
});

test("a sub-session inherits a healthy override of its parent and remembers it", () => {
  write("state/overrides.json", { parent: "cr" });
  child("child", "parent");
  const state = { chosen: new Map() };
  run("parent", state);
  const env = run("child", state);
  assert.strictEqual(env.CC_ACCOUNT, "cr");
  assert.strictEqual(overrides().child, "cr");
});

test("a sub-session does not pin the fallback its parent was moved to", () => {
  write("state/overrides.json", { parent: "cr" });
  write("state/limits.json", { cr: { error: "org_disabled", at: Date.now() }, bk: good() });
  child("child", "parent");
  const state = { chosen: new Map() };
  assert.strictEqual(run("parent", state).CC_ACCOUNT, "bk");
  assert.strictEqual(run("child", state).CC_ACCOUNT, "bk");
  assert.notStrictEqual(overrides().child, "bk");
  assert.ok([undefined, "cr"].includes(overrides().child));

  write("state/limits.json", { cr: good(), bk: good() });
  assert.strictEqual(run("child", { chosen: new Map() }).CC_ACCOUNT, "cr");
});

test("a sub-session of a default parent leaves no permanent default override", () => {
  config({ rules: [{ folder: "/tmp/pinned", account: "cr" }] });
  write("state/limits.json", {});
  child("child", "parent");
  const state = { chosen: new Map() };
  run("parent", state, "/tmp/other");
  const env = run("child", state, "/tmp/pinned");
  assert.strictEqual(env.CC_ACCOUNT, undefined);
  assert.strictEqual(overrides().child, undefined);
});

const record = (sid, createdAt) => {
  const dir = path.join(SESSIONS, "a/b");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${sid}.json`), JSON.stringify({ createdAt }));
};

test("autoPlace missing: a new chat is placed on the best account", () => {
  const env = run("s1", { chosen: new Map() });
  assert.strictEqual(env.CC_ACCOUNT, "cr");
  assert.strictEqual(overrides().s1, "cr");
});

test("autoPlace true: a new chat is placed on the best account", () => {
  config({ autoPlace: true });
  assert.strictEqual(run("s1", { chosen: new Map() }).CC_ACCOUNT, "cr");
});

test("a non-boolean autoPlace behaves as on and says so in hook.log", () => {
  for (const bad of ["false", 0, null]) {
    fs.rmSync(path.join(HOME, "state/hook.log"), { force: true });
    config({ autoPlace: bad });
    assert.strictEqual(run(`s-bad-${String(bad)}`, { chosen: new Map() }).CC_ACCOUNT, "cr");
    const lines = fs.readFileSync(path.join(HOME, "state/hook.log"), "utf8").split("\n").filter((l) => l.includes("autoPlace"));
    assert.ok(lines.length > 0, `no log line for ${JSON.stringify(bad)}`);
    assert.match(lines[0], new RegExp(`autoPlace must be true or false, got ${JSON.stringify(bad)}; using the default \\(on\\)`));
  }
});

test("a valid or missing autoPlace logs no complaint", () => {
  for (const extra of [{}, { autoPlace: true }, { autoPlace: false }]) {
    fs.rmSync(path.join(HOME, "state/hook.log"), { force: true });
    config(extra);
    run(`s-ok-${JSON.stringify(extra)}`, { chosen: new Map() });
    assert.ok(!fs.readFileSync(path.join(HOME, "state/hook.log"), "utf8").includes("autoPlace must be"));
  }
});

test("autoPlace false: a new chat stays on the desktop login and nothing is remembered", () => {
  config({ autoPlace: false });
  const state = { chosen: new Map() };
  const env = run("s1", state);
  assert.strictEqual(env.CC_ACCOUNT, undefined);
  assert.strictEqual(env.CLAUDE_CODE_OAUTH_TOKEN, "desktop-token");
  assert.strictEqual(state.chosen.get("s1"), "default");
  assert.strictEqual(overrides().s1, undefined);
});

test("an old chat is not placed in either mode", () => {
  record("s1", Date.now() - 2 * DAY);
  for (const autoPlace of [true, false]) {
    config({ autoPlace });
    assert.strictEqual(run("s1", { chosen: new Map() }).CC_ACCOUNT, undefined);
  }
});

test("a failed subscription falls back to the best working one with autoPlace, to default without", () => {
  write("state/overrides.json", { s1: "cr" });
  write("state/limits.json", { cr: { error: "org_disabled", at: Date.now() }, bk: good() });
  assert.strictEqual(run("s1", { chosen: new Map() }).CC_ACCOUNT, "bk");

  config({ autoPlace: false });
  const state = { chosen: new Map() };
  const env = run("s1", state);
  assert.strictEqual(env.CC_ACCOUNT, undefined);
  assert.strictEqual(env.CLAUDE_CODE_OAUTH_TOKEN, "desktop-token");
  assert.strictEqual(state.chosen.get("s1"), "default");
  assert.strictEqual(overrides().s1, "cr");
});

test("an explicit override works in both modes", () => {
  for (const autoPlace of [true, false]) {
    config({ autoPlace });
    write("state/overrides.json", { s1: "bk" });
    assert.strictEqual(run("s1", { chosen: new Map() }).CC_ACCOUNT, "bk");
  }
});

test("a folder rule works in both modes", () => {
  for (const autoPlace of [true, false]) {
    config({ autoPlace, rules: [{ folder: "/tmp/pinned", account: "bk" }] });
    assert.strictEqual(run("s1", { chosen: new Map() }, "/tmp/pinned/sub").CC_ACCOUNT, "bk");
  }
});

test("flipping autoPlace takes effect on the next pick without reloading", () => {
  config({ autoPlace: false });
  assert.strictEqual(run("s1", { chosen: new Map() }).CC_ACCOUNT, undefined);
  config({ autoPlace: true });
  assert.strictEqual(run("s2", { chosen: new Map() }).CC_ACCOUNT, "cr");
});

const { spawnSync } = require("node:child_process");
const ACCT = path.join(__dirname, "acct");
const acct = (home, ...args) => spawnSync("bash", [ACCT, ...args], {
  env: { ...process.env, CLAUDE_ACCOUNTS_HOME: home }, encoding: "utf8",
});
const cliHome = (text) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "acct-cli-"));
  if (text !== undefined) fs.writeFileSync(path.join(home, "accounts.json"), text);
  return home;
};

test("acct auto reads on when the flag is missing and round-trips on/off keeping the rest", () => {
  const original = '{\n  "accounts": { "default": {} },\n  "rules": [\n    { "folder": "/x", "account": "default" }\n  ]\n}\n';
  const home = cliHome(original);
  const file = path.join(home, "accounts.json");
  assert.strictEqual(acct(home, "auto").stdout, "on\n");

  assert.strictEqual(acct(home, "auto", "off").stdout, "off\n");
  assert.strictEqual(acct(home, "auto").stdout, "off\n");
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(file, "utf8")), { ...JSON.parse(original), autoPlace: false });
  assert.ok(fs.readFileSync(file, "utf8").includes('  "accounts": { "default": {} },\n  "rules": [\n    { "folder": "/x"'));

  assert.strictEqual(acct(home, "auto", "on").stdout, "on\n");
  assert.strictEqual(acct(home, "auto").stdout, "on\n");
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(file, "utf8")), { ...JSON.parse(original), autoPlace: true });
  assert.deepStrictEqual(fs.readdirSync(home), ["accounts.json"]);
});

test("acct auto on an existing flag changes only its value", () => {
  const home = cliHome('{\n  "autoPlace": true,\n  "accounts": {}\n}\n');
  acct(home, "auto", "off");
  assert.strictEqual(fs.readFileSync(path.join(home, "accounts.json"), "utf8"), '{\n  "autoPlace": false,\n  "accounts": {}\n}\n');
});

test("acct auto fails loudly on invalid or missing JSON and leaves the file alone", () => {
  const home = cliHome("{ not json");
  for (const args of [["auto"], ["auto", "off"]]) {
    const r = acct(home, ...args);
    assert.notStrictEqual(r.status, 0);
    assert.match(r.stderr, /cannot read .*accounts\.json/);
  }
  assert.strictEqual(fs.readFileSync(path.join(home, "accounts.json"), "utf8"), "{ not json");
  assert.deepStrictEqual(fs.readdirSync(home), ["accounts.json"]);

  const missing = acct(cliHome(), "auto", "on");
  assert.notStrictEqual(missing.status, 0);
  assert.match(missing.stderr, /cannot read/);
});

test("acct auto rejects a bad argument", () => {
  const home = cliHome('{"accounts":{}}');
  const r = acct(home, "auto", "maybe");
  assert.notStrictEqual(r.status, 0);
  assert.match(r.stderr, /usage/);
});

const readText = (home) => fs.readFileSync(path.join(home, "accounts.json"), "utf8");
const tempFiles = (home) => fs.readdirSync(home).filter((f) => f.startsWith(".accounts.json."));

test("acct auto keeps CRLF line endings byte for byte", () => {
  const home = cliHome('{\r\n  "accounts": {},\r\n  "autoPlace": true\r\n}\r\n');
  acct(home, "auto", "off");
  assert.strictEqual(readText(home), '{\r\n  "accounts": {},\r\n  "autoPlace": false\r\n}\r\n');

  const added = cliHome('{\r\n  "accounts": {}\r\n}\r\n');
  acct(added, "auto", "off");
  assert.strictEqual(readText(added), '{\r\n  "autoPlace": false,\r\n  "accounts": {}\r\n}\r\n');
});

test("acct auto writes through a symlinked accounts.json and keeps the link", () => {
  const home = cliHome();
  const realDir = fs.mkdtempSync(path.join(os.tmpdir(), "acct-real-"));
  const target = path.join(realDir, "real.json");
  fs.writeFileSync(target, '{\n  "autoPlace": true\n}\n');
  fs.symlinkSync(target, path.join(home, "accounts.json"));
  assert.strictEqual(acct(home, "auto", "off").stdout, "off\n");
  assert.ok(fs.lstatSync(path.join(home, "accounts.json")).isSymbolicLink());
  assert.strictEqual(fs.readFileSync(target, "utf8"), '{\n  "autoPlace": false\n}\n');
  assert.deepStrictEqual(fs.readdirSync(realDir), ["real.json"]);
  assert.deepStrictEqual(tempFiles(home), []);
});

test("acct auto reads and writes UTF-8 whatever the locale says", () => {
  const home = cliHome('{\n  "accounts": { "a": { "label": "Zażółć" } }\n}\n');
  const r = spawnSync("bash", [ACCT, "auto", "off"], {
    env: { ...process.env, CLAUDE_ACCOUNTS_HOME: home, LC_ALL: "C", PYTHONCOERCECLOCALE: "0", PYTHONUTF8: "0" }, encoding: "utf8",
  });
  assert.strictEqual(r.status, 0, r.stderr);
  assert.strictEqual(readText(home), '{\n  "autoPlace": false,\n  "accounts": { "a": { "label": "Zażółć" } }\n}\n');
});

test("acct auto fails cleanly on content that is not UTF-8", () => {
  const home = cliHome();
  const bytes = Buffer.from([0x7b, 0x22, 0x61, 0x22, 0x3a, 0x22, 0xff, 0x22, 0x7d]);
  fs.writeFileSync(path.join(home, "accounts.json"), bytes);
  for (const args of [["auto"], ["auto", "off"]]) {
    const r = acct(home, ...args);
    assert.notStrictEqual(r.status, 0);
    assert.doesNotMatch(r.stderr, /Traceback/);
    assert.match(r.stderr, /cannot read/);
  }
  assert.deepStrictEqual(fs.readFileSync(path.join(home, "accounts.json")), bytes);
  assert.deepStrictEqual(fs.readdirSync(home), ["accounts.json"]);
});

test("acct auto inserts the key into a one-line file with tidy spacing", () => {
  for (const [before, after] of [
    ['{"accounts":{}}', '{ "autoPlace": false, "accounts":{}}'],
    ['{ "accounts": {} }', '{ "autoPlace": false, "accounts": {} }'],
  ]) {
    const home = cliHome(before);
    acct(home, "auto", "off");
    assert.strictEqual(readText(home), after);
  }
});

test("acct auto inserts the key with the file's own indentation", () => {
  for (const indent of ["    ", "\t"]) {
    const home = cliHome(`{\n${indent}"accounts": {}\n}\n`);
    acct(home, "auto", "off");
    assert.strictEqual(readText(home), `{\n${indent}"autoPlace": false,\n${indent}"accounts": {}\n}\n`);
  }
});

test("acct auto keeps the file mode", () => {
  for (const mode of [0o600, 0o640]) {
    const home = cliHome('{"accounts":{}}');
    const file = path.join(home, "accounts.json");
    fs.chmodSync(file, mode);
    acct(home, "auto", "off");
    assert.strictEqual(fs.statSync(file).mode & 0o7777, mode);
  }
});

test("acct auto never edits an autoPlace that is not the top-level key", () => {
  for (const text of [
    '{"accounts": {"autoPlace": true}, "autoPlace": true}',
    '{"autoPlace": true, "autoPlace": false}',
  ]) {
    const home = cliHome(text);
    const r = acct(home, "auto", text.includes("false") ? "on" : "off");
    assert.notStrictEqual(r.status, 0, text);
    assert.match(r.stderr, /could not set autoPlace/);
    assert.strictEqual(readText(home), text);
    assert.deepStrictEqual(tempFiles(home), []);
  }
});

test("acct auto changes only the first occurrence of the flag when it is the right one", () => {
  const home = cliHome('{"autoPlace": true, "x": {"autoPlace": true}}');
  assert.strictEqual(acct(home, "auto", "off").stdout, "off\n");
  assert.strictEqual(readText(home), '{"autoPlace": false, "x": {"autoPlace": true}}');

  const quoted = cliHome('{"note": "\\"autoPlace\\": true", "autoPlace": true}');
  assert.strictEqual(acct(quoted, "auto", "off").stdout, "off\n");
  assert.strictEqual(readText(quoted), '{"note": "\\"autoPlace\\": true", "autoPlace": false}');
});

test("acct auto refuses a non-boolean flag and a non-object top level, file untouched", () => {
  for (const text of ['{"autoPlace": "yes"}', '{"autoPlace": null}', '[{"autoPlace": true}]']) {
    const home = cliHome(text);
    for (const args of [["auto"], ["auto", "off"]]) {
      const r = acct(home, ...args);
      assert.notStrictEqual(r.status, 0, text);
      assert.match(r.stderr, /autoPlace must be true or false|top level is not an object/);
    }
    assert.strictEqual(readText(home), text);
    assert.deepStrictEqual(tempFiles(home), []);
  }
});

test("acct auto off, read by logic.js from the same file: no placement; on: placement again", () => {
  config();
  assert.strictEqual(acct(HOME, "auto", "off").stdout, "off\n");
  const state = { chosen: new Map() };
  const off = run("s-int-off", state);
  assert.strictEqual(off.CC_ACCOUNT, undefined);
  assert.strictEqual(state.chosen.get("s-int-off"), "default");
  assert.strictEqual(overrides()["s-int-off"], undefined);

  assert.strictEqual(acct(HOME, "auto", "on").stdout, "on\n");
  assert.strictEqual(run("s-int-on", state).CC_ACCOUNT, "cr");
  assert.strictEqual(overrides()["s-int-on"], "cr");
});

test("a CC_ACCOUNT inherited from the app's environment is dropped when the session runs on the desktop login", () => {
  config({ autoPlace: false });
  write("state/limits.json", {});
  const state = { chosen: new Map() };
  const env = { ...desktopEnv(), CC_ACCOUNT: "cr" };
  logic.acct(state, "s-leak", "/tmp/proj", env);
  assert.strictEqual(env.CC_ACCOUNT, undefined);
  assert.strictEqual(env.CLAUDE_CODE_OAUTH_TOKEN, "desktop-token");
  assert.strictEqual(state.desktopToken, "desktop-token");
});

test("a subscription's own token is never taken for the desktop login's", () => {
  config({ autoPlace: false });
  write("state/limits.json", {});
  const state = { chosen: new Map() };
  logic.acct(state, "s-own", "/tmp/proj", { CLAUDE_CODE_OAUTH_TOKEN: "fake-cr" });
  assert.strictEqual(state.desktopToken, undefined);
});

test("a desktop token that reaches the hook after the env is built is kept and passed through, a subscription's is not", () => {
  const state = { chosen: new Map() };
  assert.strictEqual(logic.noteDesktopToken(state, "late-desktop-token"), "late-desktop-token");
  assert.strictEqual(state.desktopToken, "late-desktop-token");
  assert.strictEqual(logic.noteDesktopToken(state, "fake-cr"), "fake-cr");
  assert.strictEqual(state.desktopToken, "late-desktop-token");
  assert.strictEqual(logic.noteDesktopToken(state, undefined), undefined);
  assert.strictEqual(state.desktopToken, "late-desktop-token");
});

// --- probe failures, broken files, safe writes ---

const hookLog = () => { try { return fs.readFileSync(path.join(HOME, "state/hook.log"), "utf8").split("\n").filter(Boolean); } catch { return []; } };
const limitsFile = () => JSON.parse(fs.readFileSync(path.join(HOME, "state/limits.json"), "utf8"));
const withFetch = async (impl, fn) => {
  const real = globalThis.fetch;
  globalThis.fetch = impl;
  try { return await fn(); } finally { globalThis.fetch = real; }
};
const answer = (status, headers = {}, body = {}) => async () => ({
  ok: status < 400, status, headers: { get: (k) => headers[k] ?? null }, json: async () => body,
});
const GOOD_HEADERS = {
  "anthropic-ratelimit-unified-5h-utilization": "0.1", "anthropic-ratelimit-unified-7d-utilization": "0.2",
  "anthropic-ratelimit-unified-5h-reset": "1900000000", "anthropic-ratelimit-unified-7d-reset": "1900500000",
  "anthropic-ratelimit-unified-status": "allowed",
};

test("a failed probe keeps the last good numbers, adds the error, and says so in hook.log without the token", async () => {
  const state = { chosen: new Map() };
  await withFetch(answer(200, GOOD_HEADERS), () => logic.refreshLimits(state));
  const first = limitsFile().cr;
  assert.strictEqual(first.seven, 20);
  assert.strictEqual(first.error, undefined);

  await withFetch(answer(529), () => logic.refreshLimits(state));
  const entry = limitsFile().cr;
  assert.strictEqual(entry.seven, first.seven);
  assert.strictEqual(entry.five, first.five);
  assert.strictEqual(entry.sevenReset, first.sevenReset);
  assert.strictEqual(entry.okAt, first.at);
  assert.ok(entry.error);
  assert.ok(entry.at >= first.at);

  // A second failure still points at the last good measurement, not at the first failure.
  await withFetch(answer(529), () => logic.refreshLimits(state));
  assert.strictEqual(limitsFile().cr.okAt, first.at);
  assert.strictEqual(limitsFile().cr.seven, first.seven);

  const lines = hookLog().filter((l) => l.includes("limits:") && l.includes("cr") && l.includes("529"));
  assert.ok(lines.length >= 2);
  assert.ok(!hookLog().some((l) => l.includes("fake-cr")));
});

test("a request that got no answer is tried again: a blip leaves good numbers and no failure in the log", async () => {
  logic.PROBE_RETRY_MS.fill(0);
  write("state/limits.json", {});
  let calls = 0;
  const flaky = async (...args) => {
    calls++;
    if (calls % 2 === 1) throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNRESET" } });
    return answer(200, GOOD_HEADERS)(...args);
  };
  const before = hookLog().length;
  await withFetch(flaky, () => logic.refreshLimits({ chosen: new Map() }));
  assert.strictEqual(limitsFile().cr.seven, 20);
  assert.strictEqual(limitsFile().cr.error, undefined);
  assert.ok(!hookLog().slice(before).some((l) => l.includes("failed")));
});

test("a server answer is not retried, a dead network is tried three times in all", async () => {
  logic.PROBE_RETRY_MS.fill(0);
  write("state/limits.json", {});
  let calls = 0;
  await withFetch(async (...a) => { calls++; return answer(529)(...a); }, () => logic.refreshLimits({ chosen: new Map() }));
  const perAccount529 = calls;
  calls = 0;
  await withFetch(async () => { calls++; throw new TypeError("fetch failed"); }, () => logic.refreshLimits({ chosen: new Map() }));
  assert.strictEqual(calls, perAccount529 * 3);
  assert.strictEqual(limitsFile().cr.error, "TypeError");
});

test("a network failure says why in hook.log and in limits.json, and a later good probe clears it", async () => {
  write("state/limits.json", {});
  const state = { chosen: new Map() };
  const down = async () => { throw Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }) }); };
  await withFetch(down, () => logic.refreshLimits(state));
  assert.strictEqual(limitsFile().cr.error, "TypeError");
  assert.match(limitsFile().cr.detail, /fetch failed: ECONNREFUSED/);
  assert.ok(hookLog().some((l) => l.includes("probe of cr failed: TypeError") && l.includes("ECONNREFUSED")));
  await withFetch(answer(200, GOOD_HEADERS), () => logic.refreshLimits(state));
  assert.strictEqual(limitsFile().cr.detail, undefined);
  assert.strictEqual(limitsFile().cr.error, undefined);
});

test("a failed probe with nothing good before it stores just the error", async () => {
  write("state/limits.json", {});
  await withFetch(answer(500), () => logic.refreshLimits({ chosen: new Map() }));
  const entry = limitsFile().cr;
  assert.ok(entry.error);
  assert.strictEqual(entry.seven, undefined);
  assert.strictEqual(entry.okAt, undefined);
});

test("an entry with an error and old numbers is never picked, and the session falls back as before", () => {
  const stale = { ...good(), seven: 0, error: "HTTP 529", at: Date.now(), okAt: Date.now() - 60000 };
  write("state/limits.json", { cr: stale, bk: good() });
  assert.strictEqual(logic.best(logic.config()).name, "bk");
  const state = { chosen: new Map() };
  write("state/overrides.json", { pinned: "cr" });
  assert.strictEqual(run("pinned", state).CC_ACCOUNT, "bk");
});

// Catches: the app's own write of a pick wiping one that `acct` is writing at that moment, or the app standing still.
test("remembering a pick waits for a chat that is writing its own", async () => {
  write("state/overrides.json", { parent: "cr" });
  child("child", "parent");
  const other = spawn("/usr/bin/python3", ["-uc", `
import fcntl, json, os, sys
lock = os.open(sys.argv[1] + "/overrides.lock", os.O_RDWR | os.O_CREAT, 0o600)
fcntl.flock(lock, fcntl.LOCK_EX)
o = json.load(open(sys.argv[1] + "/overrides.json"))
print("held")
sys.stdin.readline()
json.dump({**o, "other": "bk"}, open(sys.argv[1] + "/overrides.json", "w"))
`, path.join(HOME, "state")]);
  const closed = once(other, "close");
  await once(other.stdout, "data");
  run("child", { chosen: new Map() });
  assert.deepStrictEqual(overrides(), { parent: "cr" }, "the start went on, the pick waits");
  other.stdin.end("\n");
  await closed;
  while (!overrides().child) await new Promise((r) => setTimeout(r, 5));
  assert.deepStrictEqual(overrides(), { parent: "cr", other: "bk", child: "cr" });
});

test("a broken overrides.json is not overwritten, and the new chat is still placed", () => {
  const garbage = '{"other-session": "bk", "half';
  write("state/overrides.json", garbage);
  const env = run("fresh-chat", { chosen: new Map() });
  assert.strictEqual(env.CC_ACCOUNT, "cr");
  assert.strictEqual(fs.readFileSync(path.join(HOME, "state/overrides.json"), "utf8"), garbage);
});

test("remembering a choice keeps the other sessions' choices and leaves no temp files", () => {
  write("state/overrides.json", { other: "bk" });
  run("fresh-chat", { chosen: new Map() });
  assert.deepStrictEqual(overrides(), { other: "bk", "fresh-chat": "cr" });
  assert.deepStrictEqual(fs.readdirSync(path.join(HOME, "state")).filter((f) => f.endsWith(".tmp")), []);
});

test("a broken accounts.json still means no accounts, and is logged once per version of the file", () => {
  const file = path.join(HOME, "accounts.json");
  const before = hookLog().length;
  fs.writeFileSync(file, '{"accounts": {');
  assert.deepStrictEqual(logic.config().accounts, {});
  logic.config(); logic.config();
  assert.strictEqual(hookLog().length - before, 1);

  fs.writeFileSync(file, '{"accounts": {"x"');
  logic.config(); logic.config();
  assert.strictEqual(hookLog().length - before, 2);

  config();
  assert.ok(logic.config().accounts.cr);
  fs.writeFileSync(file, "{");
  logic.config();
  assert.strictEqual(hookLog().length - before, 3);
  config();
});

// --- acct <name> ---

const SID = "local_0123abcd-4567-89ef-0123-456789abcdef";
const acctIn = (home, sid, ...args) => spawnSync("bash", [ACCT, ...args], {
  env: { ...process.env, CLAUDE_ACCOUNTS_HOME: home, CLAUDE_CODE_HOST_SESSION_ID: sid }, encoding: "utf8",
});
const homeWith = (accounts, tokens = { CC_TOKEN_CR: "fake-cr" }) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "acct-sid-"));
  fs.writeFileSync(path.join(home, "accounts.json"), JSON.stringify({ accounts }));
  if (tokens !== undefined) fs.writeFileSync(path.join(home, "tokens.enc"), JSON.stringify(encStore(tokens)));
  return home;
};

test("acct <name> moves the session, keeps other sessions' overrides, and asks for a restart", () => {
  const home = homeWith({ default: {}, cr: { tokenKey: "CC_TOKEN_CR" } });
  fs.mkdirSync(path.join(home, "state"));
  fs.writeFileSync(path.join(home, "state/overrides.json"), JSON.stringify({ other: "cr" }));
  const r = acctIn(home, SID, "cr");
  assert.strictEqual(r.status, 0, r.stderr);
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(path.join(home, "state/overrides.json"), "utf8")), { other: "cr", [SID]: "cr" });
  assert.ok(fs.existsSync(path.join(home, "state/restart", SID)));
  assert.deepStrictEqual(fs.readdirSync(path.join(home, "state")).filter((f) => f.startsWith(".")), []);
});

test("acct refuses a session id that is not one the app generates, and touches no file", () => {
  const home = homeWith({ default: {}, cr: { tokenKey: "CC_TOKEN_CR" } });
  const victim = path.join(home, "victim");
  fs.writeFileSync(victim, "keep me");
  const r = acctIn(home, "../../victim", "cr");
  assert.notStrictEqual(r.status, 0);
  assert.strictEqual(fs.readFileSync(victim, "utf8"), "keep me");
  assert.ok(!fs.existsSync(path.join(home, "state")));
});

test("acct <name> for an account without a token says so, exits non-zero and moves nothing", () => {
  const home = homeWith({ default: {}, cr: { tokenKey: "CC_TOKEN_CR" }, bk: { tokenKey: "CC_TOKEN_BK" }, bare: {} });
  for (const name of ["bk", "bare"]) {
    const r = acctIn(home, SID, name);
    assert.notStrictEqual(r.status, 0, name);
    assert.ok(!fs.existsSync(path.join(home, "state/restart", SID)), name);
    assert.ok(!fs.existsSync(path.join(home, "state/overrides.json")), name);
  }
  assert.strictEqual(acctIn(home, SID, "default").status, 0);
});

test("acct <name> leaves a broken overrides.json as it is and fails", () => {
  const home = homeWith({ default: {}, cr: { tokenKey: "CC_TOKEN_CR" } });
  fs.mkdirSync(path.join(home, "state"));
  const garbage = '{"other": "cr", "half';
  fs.writeFileSync(path.join(home, "state/overrides.json"), garbage);
  const r = acctIn(home, SID, "cr");
  assert.notStrictEqual(r.status, 0);
  assert.strictEqual(fs.readFileSync(path.join(home, "state/overrides.json"), "utf8"), garbage);
  assert.ok(!fs.existsSync(path.join(home, "state/restart", SID)));
});

test("acct <name> finds the token by its key in tokens.enc, or in the envFile when accounts.json names one", () => {
  const home = homeWith({ default: {}, cr: { tokenKey: "CC_TOKEN_CR" } }, { CC_TOKEN_OTHER: "x" });
  assert.notStrictEqual(acctIn(home, SID, "cr").status, 0, "key not in tokens.enc");
  fs.writeFileSync(path.join(home, "tokens.enc"), JSON.stringify(encStore({ CC_TOKEN_CR: "fake-cr" })));
  assert.strictEqual(acctIn(home, SID, "cr").status, 0);

  const own = homeWith({ default: {}, cr: { tokenKey: "CC_TOKEN_CR" } }, {});
  const dotenv = path.join(own, "mine.env");
  fs.writeFileSync(path.join(own, "accounts.json"), JSON.stringify({ accounts: { default: {}, cr: { tokenKey: "CC_TOKEN_CR" } }, envFile: dotenv }));
  assert.notStrictEqual(acctIn(own, SID, "cr").status, 0, "envFile has no such key");
  fs.writeFileSync(dotenv, "CC_TOKEN_CR=fake-cr\n");
  assert.strictEqual(acctIn(own, SID, "cr").status, 0);
});

test("log(): an existing hook.log with mode 644 is tightened to 600 by the next write", () => {
  const f = path.join(HOME, "state/hook.log");
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, "old\n");
  fs.chmodSync(f, 0o644);
  logic.log("new line");
  assert.strictEqual(fs.statSync(f).mode & 0o777, 0o600);
  assert.match(fs.readFileSync(f, "utf8"), /old\n.*new line/);
});

test("writeAtomic: an explicit mode wins over the mode of the file it replaces; without one the old mode stays", () => {
  const f = path.join(HOME, "wa-mode.json");
  fs.writeFileSync(f, "{}");
  fs.chmodSync(f, 0o644);
  logic.writeAtomic(f, "1", 0o600);
  assert.strictEqual(fs.statSync(f).mode & 0o777, 0o600);
  fs.chmodSync(f, 0o640);
  logic.writeAtomic(f, "2");
  assert.strictEqual(fs.statSync(f).mode & 0o777, 0o640);
  assert.strictEqual(fs.readFileSync(f, "utf8"), "2");
});

test("writeAtomic: a symlink planted at a guessable temp name is not written through", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wa-link-"));
  const victim = path.join(dir, "victim");
  fs.writeFileSync(victim, "keep");
  const f = path.join(dir, "data.json");
  const realNow = Date.now;
  Date.now = () => 1;
  try {
    fs.symlinkSync(victim, path.join(dir, `.data.json.${process.pid}.1.tmp`));
    logic.writeAtomic(f, "new", 0o600);
  } finally { Date.now = realNow; }
  assert.strictEqual(fs.readFileSync(victim, "utf8"), "keep");
  assert.strictEqual(fs.readFileSync(f, "utf8"), "new");
});

// Catches: a move choosing another account than a start would, so a moved chat comes back different after a restart.
test("the start and the move choose the same account, also for a subscription whose last check failed", () => {
  for (const autoPlace of [true, false]) {
    config({ autoPlace });
    write("state/overrides.json", { s1: "cr" });
    write("state/limits.json", { cr: { error: "HTTP 401", at: Date.now() }, bk: good() });
    const state = { chosen: new Map() };
    const env = run("s1", state);
    const moved = logic.target(state, "s1");
    assert.strictEqual(moved.account, env.CC_ACCOUNT ?? "default");
    assert.strictEqual(moved.account, autoPlace ? "bk" : "default");
    assert.strictEqual(moved.wanted, "cr");
    assert.deepStrictEqual(moved.unavailable, { code: "login", detail: "HTTP 401" });
  }
});

// Catches: a borrowed chat losing Remote Control (no organisation) or keeping the desktop's identity.
test("a borrowed start keeps the organisation id, drops the rest of the desktop identity, asks only for inference", () => {
  write("state/overrides.json", { s1: "cr" });
  const env = { ...desktopEnv(), CLAUDE_CODE_ORGANIZATION_UUID: "org-1", CLAUDE_CODE_ACCOUNT_UUID: "acc-1", CLAUDE_CODE_OAUTH_SCOPES: "user:profile" };
  logic.acct({ chosen: new Map() }, "s1", "/tmp/proj", env);
  assert.strictEqual(env.CLAUDE_CODE_ORGANIZATION_UUID, "org-1");
  assert.strictEqual(env.CLAUDE_CODE_OAUTH_SCOPES, "user:inference");
  assert.strictEqual(env.CLAUDE_CODE_ACCOUNT_UUID, undefined);
  assert.strictEqual(env.CLAUDE_CODE_USER_EMAIL, undefined);
});

// Catches: accounts with a host of their own taken for interchangeable, or the plan's name alone forcing a restart.
test("accounts differ in settings by what they set besides the plan's name", () => {
  const plan = (CLAUDE_CODE_SUBSCRIPTION_TYPE, more) => ({ env: { CLAUDE_CODE_SUBSCRIPTION_TYPE, ...more } });
  config({ accounts: { max: plan("max"), pro: plan("pro"), proxied: plan("max", { ANTHROPIC_BASE_URL: "http://proxy.test" }) } });
  const [desktop, max, pro, proxied] = ["default", "max", "pro", "proxied"].map((n) => logic.settingsOf(n));
  assert.deepStrictEqual([max, pro], [desktop, desktop]);
  assert.notStrictEqual(proxied, desktop);
});

// Catches: the pick made on the new-chat page going to a scheduled run, an agent's chat or one started from the phone,
// which have no record yet either.
test("only a start from the new-chat page takes the noted pick, the others leave it for the person's chat", () => {
  const next = require("./next.js");
  config({ autoPlace: false, rules: [{ folder: "/tmp/proj", account: "cr" }] });
  next.note(HOME, { sid: "local_a1", name: "bk", now: Date.now() });
  const person = { unattended: false, options: {} };
  const start = (sid, arg) => {
    const env = desktopEnv();
    logic.acct({ chosen: new Map() }, sid, "/tmp/proj", env, arg);
    return env.CC_ACCOUNT;
  };
  const others = [
    { unattended: false, options: { scheduledTaskId: "t" } },
    { unattended: false, options: { spawnedFrom: { sessionId: "local_b" } } },
    { unattended: false, options: {}, existingSession: {} },
    { unattended: false, options: {}, dispatchParent: { sideSessionAuthorized: true } },
    { unattended: false, options: {}, remoteControlSpawn: {} },
    { unattended: false, options: { remoteControlDescendant: true } },
    undefined,
  ];
  others.forEach((arg, i) => assert.strictEqual(start(`local_c${i}`, arg), "cr", `start ${i}`));
  // The person's chat takes it, over the folder rule.
  assert.strictEqual(start("local_d1", person), "bk");
  assert.strictEqual(overrides().local_d1, "bk");
});

const next = require("./next.js");
const startOn = (sid, start, cwd = "/tmp/proj", state = { chosen: new Map() }) => {
  const env = desktopEnv();
  logic.acct(state, sid, cwd, env, start);
  return env.CC_ACCOUNT;
};
const personStarts = { unattended: false, options: {} };

// Catches: the page's hidden process not taking the pick, or a start nobody is known to sit at taking it.
test("a hidden start of the new-chat page takes the noted pick, a start without the unattended field does not", () => {
  config({ autoPlace: false });
  next.note(HOME, { sid: "local_a1", name: "bk", now: Date.now() });
  assert.strictEqual(startOn("local_a2", { options: {} }), undefined);
  assert.strictEqual(startOn("local_a3", { hiddenPrewarm: true, options: {} }), "bk");
});

// Catches: the pick of a chat that already exists going to the next new chat too.
test("a pick noted for a chat that has become a real one is not taken by the next new chat", () => {
  config({ autoPlace: false });
  next.note(HOME, { sid: "local_a1", name: "bk", now: Date.now() });
  record("local_a1", Date.now());
  assert.strictEqual(startOn("local_a2", personStarts), undefined);
});

// Catches: a running chat moved to, or reported as, another account than its start wanted.
test("without an override, a move targets what the chat's start wanted, not the fallback or the default", () => {
  config({ autoPlace: false, rules: [{ folder: "/tmp/proj", account: "cr" }] });
  write("state/limits.json", { cr: { error: "HTTP 401", at: Date.now() } });
  const state = { chosen: new Map() };
  assert.strictEqual(startOn("local_a1", undefined, "/tmp/proj", state), undefined);
  write("state/limits.json", { cr: good() });
  const { wanted, account } = logic.target(state, "local_a1");
  assert.deepStrictEqual([wanted, account], ["cr", "cr"]);
});

// Catches: a subscription blocked by a check that never reached the server (the Mac just woke), or by an old refusal.
test("a network error of the check, and a day-old refusal, do not block the picked subscription", () => {
  const failures = [
    { error: "TypeError", at: Date.now() },
    { error: "TimeoutError", at: Date.now() },
    { error: "AbortError", at: Date.now() },
    { error: "HTTP 401", at: Date.now() - DAY },
  ];
  write("state/overrides.json", { local_a1: "cr" });
  for (const failed of failures) {
    write("state/limits.json", { cr: failed, bk: good() });
    assert.strictEqual(startOn("local_a1"), "cr", failed.error);
  }
});

// Takes the overrides lock from another process, as `acct` does; "busy" when it cannot.
const lockProbe = () => spawnSync("/usr/bin/python3", ["-c", `
import fcntl, os, sys
lock = os.open(sys.argv[1], os.O_RDWR | os.O_CREAT, 0o600)
try:
    fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
except BlockingIOError:
    print("busy")
else:
    print("free")
`, path.join(HOME, "state/overrides.lock")], { encoding: "utf8" }).stdout.trim();

// Catches: the lock kept after the write, so `acct` hangs on its next pick.
test("after a pick is written another process can take the lock at once", () => {
  write("state/overrides.json", {});
  startOn("local_a1");
  assert.strictEqual(overrides().local_a1, "cr");
  assert.strictEqual(lockProbe(), "free");
});

// Catches: a stuck lock holder freezing the app, or the pick being lost or waiting for ever behind it.
test("a lock that is never released neither blocks the start nor loses the pick", async (t) => {
  write("state/overrides.json", {});
  // Lets go by itself after a while, so that a start that blocks on the lock fails here instead of hanging.
  const holder = spawn("/usr/bin/python3", ["-uc", `
import fcntl, os, select, sys
lock = os.open(sys.argv[1], os.O_RDWR | os.O_CREAT, 0o600)
fcntl.flock(lock, fcntl.LOCK_EX)
print("held")
select.select([sys.stdin], [], [], 20)
`, path.join(HOME, "state/overrides.lock")]);
  const closed = once(holder, "close");
  await once(holder.stdout, "data");
  t.mock.timers.enable({ apis: ["setTimeout"] });
  try {
    startOn("local_a1");
    assert.strictEqual(overrides().local_a1, undefined, "the start went on, the pick waits");
    for (let i = 0; i < 10000 && !overrides().local_a1; i++) t.mock.timers.tick(1000);
    assert.strictEqual(overrides().local_a1, "cr");
    assert.strictEqual(lockProbe(), "busy", "written while the other process still holds the lock");
  } finally {
    holder.stdin.end();
    await closed;
  }
});
