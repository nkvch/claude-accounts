// The token store of the main process: HOME/tokens.enc, { "<tokenKey>": "<base64 safeStorage ciphertext>" }.
// Only the app can decrypt it, so a Code session (same user) that reads the file gets nothing.
// hook.js hands in `getCrypt`, which returns { encrypt(text) -> base64, decrypt(base64) -> text } or
// throws when safeStorage cannot be used; nothing here ever falls back to plain text.
// Token values are never logged: only key names.
const fs = require("fs");
const path = require("path");
const { readObject, writeAtomic } = require("./logic.js");

const KEY = /^CC_TOKEN_[A-Z0-9_]+$/;
const MAX_DROP_BYTES = 4096;

const encFile = (home) => path.join(home, "tokens.enc");
const envFile = (home) => path.join(home, "tokens.env");
const incomingDir = (home) => path.join(home, "state/incoming");

function parseDotenv(text) {
  const tokens = {};
  const other = [];
  for (const line of text.split("\n")) {
    const m = /^(?:export\s+)?(CC_TOKEN_[A-Za-z0-9_]*)=(.*)$/.exec(line);
    if (m) tokens[m[1]] = m[2].trim().replace(/^["']|["']$/g, "");
    else if (line.trim() && !line.trim().startsWith("#")) other.push(line);
  }
  return { tokens, other };
}

function readStore(home) {
  const r = readObject(encFile(home));
  if (r.broken) throw new Error(`tokens.enc is unreadable (${r.broken})`);
  return r.missing ? {} : r.value;
}

function writeStore(home, store) {
  writeAtomic(encFile(home), JSON.stringify(store, null, 1), 0o600);
}

// Moves tokens.env into tokens.enc: encrypt, write, read back from disk and compare, and only then
// remove the plain file. Any failure leaves tokens.env as it was. Not for setups with an `envFile`.
function migrate({ home, getCrypt, log }) {
  const src = envFile(home);
  let text;
  try { text = fs.readFileSync(src, "utf8"); } catch (e) {
    if (e.code !== "ENOENT") log(`token migration: cannot read tokens.env (${e.message}); left as it is`);
    return;
  }
  const cfg = readObject(path.join(home, "accounts.json"));
  if (cfg.broken) { log(`token migration skipped: accounts.json is unreadable (${cfg.broken}), so it is unknown whether it names an envFile; tokens.env left as it is`); return; }
  if (cfg.value && cfg.value.envFile) return;
  const { tokens, other } = parseDotenv(text);
  const keys = Object.keys(tokens).filter((k) => tokens[k]);
  if (!keys.length) return;
  try {
    const crypt = getCrypt();
    const store = readStore(home);
    for (const k of keys) if (!(k in store)) store[k] = crypt.encrypt(tokens[k]);
    writeStore(home, store);
    const back = readStore(home);
    const bad = keys.filter((k) => { try { return crypt.decrypt(back[k]) !== tokens[k]; } catch { return true; } });
    if (bad.length) throw new Error(`does not decrypt back to the same value: ${bad.join(", ")}`);
    if (other.length) writeAtomic(src, other.join("\n") + "\n", 0o600); // lines that are not tokens stay
    else fs.unlinkSync(src);
    log(`token migration: ${keys.join(", ")} moved from tokens.env to tokens.enc${other.length ? "; tokens.env keeps its other lines" : "; tokens.env removed"}`);
  } catch (e) {
    log(`token migration FAILED, tokens.env left as it is: ${e.message}`);
  }
}

// state/incoming/<tokenKey> is where add_subscription leaves a new token (it runs in a session and
// cannot write the store). Each one is encrypted into tokens.enc, verified, and the drop file removed.
// A file that cannot be taken is left, so the one waiting for it sees it was not stored.
const reported = new Set();
function consumeIncoming({ home, getCrypt, log }) {
  const dir = incomingDir(home);
  let names;
  try { names = fs.readdirSync(dir).filter((n) => !n.startsWith(".")); } catch { return; }
  const say = (name, msg) => { if (!reported.has(name + msg)) { reported.add(name + msg); log(msg); } };
  for (const name of names) {
    const file = path.join(dir, name);
    try {
      let token;
      if (KEY.test(name)) {
        let fd;
        try { fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW); } catch { fd = undefined; }
        if (fd !== undefined) {
          try {
            const st = fs.fstatSync(fd);
            if (st.isFile() && st.size <= MAX_DROP_BYTES && st.uid === process.getuid()) token = fs.readFileSync(fd, "utf8").trim();
          } finally { fs.closeSync(fd); }
        }
      }
      if (token === undefined) {
        say(name, `incoming token "${name}" ignored: not a regular file of this user with a token key as its name`);
        continue;
      }
      if (!token) { say(name, `incoming token ${name} ignored: empty`); continue; }
      const store = readStore(home);
      if (name in store) { say(name, `incoming token ${name} ignored: the store already has that key`); continue; }
      const crypt = getCrypt();
      store[name] = crypt.encrypt(token);
      writeStore(home, store);
      if (crypt.decrypt(readStore(home)[name]) !== token) {
        delete store[name];
        writeStore(home, store);
        throw new Error("did not decrypt back to the same value");
      }
      fs.unlinkSync(file);
      log(`token ${name} stored in tokens.enc`);
    } catch (e) {
      say(name, `incoming token ${name} not stored: ${e.message}`);
    }
  }
}

exports.migrate = migrate;
exports.consumeIncoming = consumeIncoming;
exports.incomingDir = incomingDir;
