const { test } = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), "cctok-"));
process.env.CLAUDE_ACCOUNTS_HOME = HOME;
const tokens = require("./tokens.js");
const logic = require("./logic.js");

const freshHome = () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "cctok-h-"));
  const lines = [];
  return { home, lines, log: (m) => lines.push(m) };
};
const wr = (home, rel, text, mode = 0o600) => {
  const f = path.join(home, rel);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, text, { mode });
  return f;
};
const enc = (home) => JSON.parse(fs.readFileSync(path.join(home, "tokens.enc"), "utf8"));

// A stand-in for safeStorage: ciphertext is the text reversed in base64; opens only its own.
const realCrypt = {
  encrypt: (t) => Buffer.from([...t].reverse().join("")).toString("base64"),
  decrypt: (b) => [...Buffer.from(b, "base64").toString()].reverse().join(""),
};
const getReal = () => realCrypt;
// Encrypts fine but what it gives back is not what went in.
const lossyCrypt = { encrypt: realCrypt.encrypt, decrypt: () => "something else" };
const unavailable = () => { throw new Error("safeStorage is not available"); };

const SECRET_A = "sk-ant-oat01-AAAA-secret-a";
const SECRET_B = "sk-ant-oat01-BBBB-secret-b";

test("migration encrypts every token into tokens.enc, then removes tokens.env", () => {
  const { home, lines, log } = freshHome();
  wr(home, "tokens.env", `CC_TOKEN_A=${SECRET_A}\nCC_TOKEN_B="${SECRET_B}"\n`);
  tokens.migrate({ home, getCrypt: getReal, log });
  const store = enc(home);
  assert.deepStrictEqual(Object.keys(store).sort(), ["CC_TOKEN_A", "CC_TOKEN_B"]);
  assert.strictEqual(realCrypt.decrypt(store.CC_TOKEN_A), SECRET_A);
  assert.strictEqual(realCrypt.decrypt(store.CC_TOKEN_B), SECRET_B);
  assert.ok(!fs.existsSync(path.join(home, "tokens.env")));
  assert.strictEqual(fs.statSync(path.join(home, "tokens.enc")).mode & 0o777, 0o600);
  assert.ok(lines.join("\n").includes("CC_TOKEN_A") && lines.join("\n").includes("CC_TOKEN_B"), "key names are logged");
});

test("migration merges with what tokens.enc already has", () => {
  const { home, log } = freshHome();
  wr(home, "tokens.enc", JSON.stringify({ CC_TOKEN_OLD: realCrypt.encrypt("old-value") }));
  wr(home, "tokens.env", `CC_TOKEN_A=${SECRET_A}\n`);
  tokens.migrate({ home, getCrypt: getReal, log });
  assert.deepStrictEqual(Object.keys(enc(home)).sort(), ["CC_TOKEN_A", "CC_TOKEN_OLD"]);
  assert.strictEqual(realCrypt.decrypt(enc(home).CC_TOKEN_OLD), "old-value");
});

test("when the read-back does not match, tokens.env stays exactly as it was", () => {
  const { home, lines, log } = freshHome();
  const text = `CC_TOKEN_A=${SECRET_A}\n`;
  wr(home, "tokens.env", text);
  tokens.migrate({ home, getCrypt: () => lossyCrypt, log });
  assert.strictEqual(fs.readFileSync(path.join(home, "tokens.env"), "utf8"), text);
  assert.ok(lines.length > 0, "the failure is logged");
});

test("when safeStorage is unavailable, tokens.env stays and no tokens.enc appears", () => {
  const { home, lines, log } = freshHome();
  const text = `CC_TOKEN_A=${SECRET_A}\n`;
  wr(home, "tokens.env", text);
  tokens.migrate({ home, getCrypt: unavailable, log });
  assert.strictEqual(fs.readFileSync(path.join(home, "tokens.env"), "utf8"), text);
  assert.ok(!fs.existsSync(path.join(home, "tokens.enc")));
  assert.ok(lines.length > 0, "the failure is logged");
});

test("a key already in tokens.enc with another value blocks the removal of tokens.env", () => {
  const { home, log } = freshHome();
  wr(home, "tokens.enc", JSON.stringify({ CC_TOKEN_A: realCrypt.encrypt("a different token") }));
  wr(home, "tokens.env", `CC_TOKEN_A=${SECRET_A}\n`);
  tokens.migrate({ home, getCrypt: getReal, log });
  assert.ok(fs.existsSync(path.join(home, "tokens.env")));
  assert.strictEqual(realCrypt.decrypt(enc(home).CC_TOKEN_A), "a different token");
});

test("a setup with an envFile keeps its dotenv file and gets no tokens.enc", () => {
  const { home, log } = freshHome();
  wr(home, "accounts.json", JSON.stringify({ accounts: {}, envFile: path.join(home, "mine.env") }));
  const text = `CC_TOKEN_A=${SECRET_A}\n`;
  wr(home, "tokens.env", text);
  tokens.migrate({ home, getCrypt: getReal, log });
  assert.strictEqual(fs.readFileSync(path.join(home, "tokens.env"), "utf8"), text);
  assert.ok(!fs.existsSync(path.join(home, "tokens.enc")));
});

test("a broken accounts.json (it might name an envFile) stops the migration", () => {
  const { home, log } = freshHome();
  wr(home, "accounts.json", "{ half");
  wr(home, "tokens.env", `CC_TOKEN_A=${SECRET_A}\n`);
  tokens.migrate({ home, getCrypt: getReal, log });
  assert.ok(fs.existsSync(path.join(home, "tokens.env")));
  assert.ok(!fs.existsSync(path.join(home, "tokens.enc")));
});

test("lines of tokens.env that are not tokens survive the migration", () => {
  const { home, log } = freshHome();
  wr(home, "tokens.env", `CC_TOKEN_A=${SECRET_A}\nOTHER_SETTING=keep-me\n`);
  tokens.migrate({ home, getCrypt: getReal, log });
  assert.strictEqual(fs.readFileSync(path.join(home, "tokens.env"), "utf8"), "OTHER_SETTING=keep-me\n");
  assert.ok("CC_TOKEN_A" in enc(home));
});

test("a drop file is encrypted into tokens.enc and removed", () => {
  const { home, lines, log } = freshHome();
  wr(home, "state/incoming/CC_TOKEN_NEW", SECRET_A + "\n");
  wr(home, "tokens.enc", JSON.stringify({ CC_TOKEN_OLD: realCrypt.encrypt("old-value") }));
  tokens.consumeIncoming({ home, getCrypt: getReal, log });
  assert.ok(!fs.existsSync(path.join(home, "state/incoming/CC_TOKEN_NEW")));
  assert.strictEqual(realCrypt.decrypt(enc(home).CC_TOKEN_NEW), SECRET_A);
  assert.ok("CC_TOKEN_OLD" in enc(home));
  assert.match(lines.join("\n"), /CC_TOKEN_NEW/);
});

test("a drop file that cannot be stored stays, so the one waiting for it sees it was not taken", () => {
  const { home, log } = freshHome();
  const f = wr(home, "state/incoming/CC_TOKEN_NEW", SECRET_A);
  tokens.consumeIncoming({ home, getCrypt: unavailable, log });
  assert.ok(fs.existsSync(f));
  assert.ok(!fs.existsSync(path.join(home, "tokens.enc")));
  tokens.consumeIncoming({ home, getCrypt: () => lossyCrypt, log });
  assert.ok(fs.existsSync(f));
  assert.ok(!("CC_TOKEN_NEW" in (fs.existsSync(path.join(home, "tokens.enc")) ? enc(home) : {})));
});

test("a drop file never replaces a token that is already stored", () => {
  const { home, log } = freshHome();
  wr(home, "tokens.enc", JSON.stringify({ CC_TOKEN_NEW: realCrypt.encrypt("first") }));
  wr(home, "state/incoming/CC_TOKEN_NEW", SECRET_A);
  tokens.consumeIncoming({ home, getCrypt: getReal, log });
  assert.strictEqual(realCrypt.decrypt(enc(home).CC_TOKEN_NEW), "first");
});

test("a drop file with a name that is not a token key, or a link, is ignored", () => {
  const { home, log } = freshHome();
  const dir = path.join(home, "state/incoming");
  wr(home, "state/incoming/../evil", "x");
  wr(home, "state/incoming/not-a-key", SECRET_A);
  fs.symlinkSync(path.join(home, "evil"), path.join(dir, "CC_TOKEN_LINK"));
  tokens.consumeIncoming({ home, getCrypt: getReal, log });
  assert.ok(!fs.existsSync(path.join(home, "tokens.enc")));
});

test("no token value reaches hook.log or any file but tokens.enc and the drop file", () => {
  const { home, lines, log } = freshHome();
  wr(home, "tokens.env", `CC_TOKEN_A=${SECRET_A}\n`);
  wr(home, "state/incoming/CC_TOKEN_B", SECRET_B);
  tokens.migrate({ home, getCrypt: () => lossyCrypt, log }); // a failure path
  tokens.consumeIncoming({ home, getCrypt: () => lossyCrypt, log });
  tokens.migrate({ home, getCrypt: getReal, log });
  tokens.consumeIncoming({ home, getCrypt: getReal, log });
  const seen = [lines.join("\n")];
  const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).forEach((e) => {
    const p = path.join(d, e.name);
    if (e.isDirectory()) walk(p); else if (e.name !== "tokens.enc") seen.push(fs.readFileSync(p, "utf8"));
  });
  walk(home);
  for (const t of [SECRET_A, SECRET_B]) assert.ok(!seen.join("\n").includes(t), "a token value was written somewhere");
  assert.strictEqual(realCrypt.decrypt(enc(home).CC_TOKEN_A), SECRET_A);
});

// --- the lookup in logic.js (HOME is this file's HOME) ---

const setup = (accounts, extra = {}) => {
  wr(HOME, "accounts.json", JSON.stringify({ accounts, ...extra }));
  fs.rmSync(path.join(HOME, "state"), { recursive: true, force: true });
  for (const f of ["tokens.enc", "tokens.env"]) fs.rmSync(path.join(HOME, f), { force: true });
};
const LOG = path.join(HOME, "state/hook.log");
const readLog = () => (fs.existsSync(LOG) ? fs.readFileSync(LOG, "utf8") : "");
const envFor = (name) => {
  const env = { CLAUDE_CODE_OAUTH_TOKEN: "desktop" };
  fs.writeFileSync(path.join(HOME, "state/overrides.json"), JSON.stringify({ s1: name }));
  logic.acct({ chosen: new Map() }, "s1", "/tmp", env);
  return env;
};

test("a token that cannot be decrypted puts the session on the desktop login, with a loud log line and no token in it", () => {
  setup({ default: {}, w: { tokenKey: "CC_TOKEN_W" } });
  fs.mkdirSync(path.join(HOME, "state"), { recursive: true });
  wr(HOME, "tokens.enc", JSON.stringify({ CC_TOKEN_W: realCrypt.encrypt(SECRET_A) }));
  wr(HOME, "tokens.env", `CC_TOKEN_W=${SECRET_A}\n`); // a plain copy must not be used as a way round
  globalThis.__ccDecrypt = () => { throw new Error("safeStorage is not available"); };
  const env = envFor("w");
  assert.strictEqual(env.CLAUDE_CODE_OAUTH_TOKEN, "desktop");
  assert.strictEqual(env.CC_ACCOUNT, undefined);
  assert.ok(readLog().includes("CC_TOKEN_W"), "the log names the key");
  assert.ok(!readLog().includes(SECRET_A));
});

test("with no decryption function at all, a stored token is not read and the session stays on the desktop login", () => {
  setup({ default: {}, w: { tokenKey: "CC_TOKEN_W" } });
  fs.mkdirSync(path.join(HOME, "state"), { recursive: true });
  wr(HOME, "tokens.enc", JSON.stringify({ CC_TOKEN_W: realCrypt.encrypt(SECRET_A) }));
  delete globalThis.__ccDecrypt;
  const env = envFor("w");
  assert.strictEqual(env.CC_ACCOUNT, undefined);
  assert.ok(readLog().length > 0, "the problem is logged");
});

test("an app built before tokens.enc (no decryption, nothing migrated) still gives a chat its subscription from tokens.env", () => {
  setup({ default: {}, w: { tokenKey: "CC_TOKEN_W" } });
  fs.mkdirSync(path.join(HOME, "state"), { recursive: true });
  wr(HOME, "tokens.env", `CC_TOKEN_W=${SECRET_A}\n`);
  delete globalThis.__ccDecrypt;
  const env = envFor("w");
  assert.strictEqual(env.CC_ACCOUNT, "w");
  assert.strictEqual(env.CLAUDE_CODE_OAUTH_TOKEN, SECRET_A);
});

test("a plain tokens.env is never read when there is no envFile", () => {
  setup({ default: {}, w: { tokenKey: "CC_TOKEN_W" } });
  fs.mkdirSync(path.join(HOME, "state"), { recursive: true });
  wr(HOME, "tokens.env", `CC_TOKEN_W=${SECRET_A}\n`);
  globalThis.__ccDecrypt = realCrypt.decrypt;
  const env = envFor("w");
  assert.strictEqual(env.CC_ACCOUNT, undefined);
  assert.notStrictEqual(env.CLAUDE_CODE_OAUTH_TOKEN, SECRET_A);
});

test("a stored token is decrypted for the session", () => {
  setup({ default: {}, w: { tokenKey: "CC_TOKEN_W" } });
  fs.mkdirSync(path.join(HOME, "state"), { recursive: true });
  wr(HOME, "tokens.enc", JSON.stringify({ CC_TOKEN_W: realCrypt.encrypt(SECRET_A) }));
  globalThis.__ccDecrypt = realCrypt.decrypt;
  const env = envFor("w");
  assert.strictEqual(env.CLAUDE_CODE_OAUTH_TOKEN, SECRET_A);
  assert.strictEqual(env.CC_ACCOUNT, "w");
  assert.ok(!readLog().includes(SECRET_A));
});

test("with an envFile in accounts.json the dotenv file is read as before, no decryption involved", () => {
  const own = path.join(HOME, "mine.env");
  setup({ default: {}, w: { tokenKey: "CC_TOKEN_W" } }, { envFile: own });
  fs.mkdirSync(path.join(HOME, "state"), { recursive: true });
  fs.writeFileSync(own, `CC_TOKEN_W='${SECRET_A}'\n`);
  globalThis.__ccDecrypt = () => { throw new Error("must not be called"); };
  const env = envFor("w");
  assert.strictEqual(env.CLAUDE_CODE_OAUTH_TOKEN, SECRET_A);
  assert.strictEqual(env.CC_ACCOUNT, "w");
});

test("an `export CC_TOKEN_X=` line is migrated and does not stay in tokens.env", () => {
  const { home, log } = freshHome();
  wr(home, "tokens.env", `export CC_TOKEN_A=${SECRET_A}\nexport CC_TOKEN_B="${SECRET_B}"\n`);
  tokens.migrate({ home, getCrypt: getReal, log });
  assert.strictEqual(realCrypt.decrypt(enc(home).CC_TOKEN_A), SECRET_A);
  assert.strictEqual(realCrypt.decrypt(enc(home).CC_TOKEN_B), SECRET_B);
  assert.ok(!fs.existsSync(path.join(home, "tokens.env")));
});

test("a drop file that is a link to a real token file is not followed", () => {
  const { home, log } = freshHome();
  const real = wr(home, "elsewhere", SECRET_A);
  fs.mkdirSync(path.join(home, "state/incoming"), { recursive: true });
  fs.symlinkSync(real, path.join(home, "state/incoming/CC_TOKEN_LINK"));
  tokens.consumeIncoming({ home, getCrypt: getReal, log });
  assert.ok(!fs.existsSync(path.join(home, "tokens.enc")));
  assert.ok(fs.existsSync(real));
});
