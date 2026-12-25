// How a Code session's subscription is chosen. hook.js loads this file afresh on every
// call, so edits here take effect without restarting Claude. State that must outlive a
// reload (`chosen`, the desktop's token) lives in the `state` object hook.js passes in.
const fs = require("fs");
const path = require("path");
const os = require("os");
const crypto = require("crypto");

// Code lives here; the user's accounts, tokens and state live in HOME (~/.claude-accounts).
const DIR = __dirname;
const HOME = process.env.CLAUDE_ACCOUNTS_HOME || path.join(os.homedir(), ".claude-accounts");
const LOG = path.join(HOME, "state/hook.log");
const LIMITS = path.join(HOME, "state/limits.json");
const OVERRIDES = path.join(HOME, "state/overrides.json");
const OVERRIDES_LOCK = path.join(HOME, "state/overrides.lock");

const SID = /^local_[0-9a-f-]+$/; // a session id of the app, safe as a file name
const NEW_SESSION_MS = 30 * 60 * 1000; // a record younger than this is a new chat
const LIMITS_FRESH_MS = 30 * 60 * 1000; // older numbers are not trusted for a choice
const MAX_FIVE = 90; // percent used: above this a subscription is not picked
const MAX_SEVEN = 95;

// Identity the desktop stamps for its own account; wrong for a borrowed token. The organisation id stays:
// without it Remote Control does not ask for the desktop's login.
const DESKTOP_IDENTITY = [
  "CLAUDE_CODE_ACCOUNT_UUID", "CLAUDE_CODE_USER_EMAIL",
  "CLAUDE_CODE_ACCOUNT_TAGGED_ID", "CLAUDE_CODE_OAUTH_SCOPES", "CLAUDE_CODE_OAUTH_REFRESH_TOKEN",
  "CLAUDE_CODE_SESSION_ACCESS_TOKEN", "CLAUDE_CODE_RATE_LIMIT_TIER",
  "CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR", "CLAUDE_CODE_SDK_HAS_OAUTH_REFRESH",
  "CLAUDE_CODE_SDK_HAS_HOST_AUTH_REFRESH",
];

function log(msg) {
  try {
    fs.mkdirSync(path.dirname(LOG), { recursive: true });
    const fd = fs.openSync(LOG, "a", 0o600);
    try { fs.fchmodSync(fd, 0o600); fs.writeSync(fd, `${new Date().toISOString()} ${msg}\n`); } finally { fs.closeSync(fd); }
  } catch {}
}

function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return fallback; }
}

// Like readJson, but tells "not there" ({ missing }) from "there and broken" ({ broken }).
function readObject(file) {
  let text;
  try { text = fs.readFileSync(file, "utf8"); } catch (e) { return e.code === "ENOENT" ? { missing: true } : { broken: e.message }; }
  try {
    const v = JSON.parse(text);
    return v && typeof v === "object" && !Array.isArray(v) ? { value: v } : { broken: "top level is not an object" };
  } catch (e) { return { broken: e.message }; }
}

// Write next to the target and rename over it, so a reader never sees half a file and a crash
// never leaves it truncated. Without `mode` it keeps the mode of the file it replaces (a symlink is
// followed), 600 for a new file; an explicit `mode` wins. The temp file is created exclusively under a random name.
function writeAtomic(file, text, mode) {
  let target = file;
  try { target = fs.realpathSync(file); if (mode === undefined) mode = fs.statSync(target).mode & 0o7777; } catch {}
  if (mode === undefined) mode = 0o600;
  const tmp = path.join(path.dirname(target), `.${path.basename(target)}.${crypto.randomBytes(8).toString("hex")}.tmp`);
  try {
    fs.writeFileSync(tmp, text, { mode, flag: "wx" });
    fs.chmodSync(tmp, mode);
    fs.renameSync(tmp, target);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch {}
    throw e;
  }
}

// A broken accounts.json still reads as "no accounts" (every session then runs on the desktop
// login), but it is said out loud, once per version of the file. The marker lives on globalThis
// because hook.js loads this file afresh on every call.
function config() {
  const file = path.join(HOME, "accounts.json");
  const r = readObject(file);
  if (r.missing) return { accounts: {}, rules: [] };
  if (!r.broken) { globalThis.__ccAcctsBroken = undefined; return r.value; }
  let sig = r.broken;
  try { const st = fs.statSync(file); sig = `${st.mtimeMs}:${st.size}`; } catch {}
  if (globalThis.__ccAcctsBroken !== sig) {
    globalThis.__ccAcctsBroken = sig;
    log(`accounts.json is unreadable (${r.broken}); every session runs on the desktop login until it is fixed`);
  }
  return { accounts: {}, rules: [] };
}

// Tokens sit in HOME/tokens.enc, encrypted by the main process (hook.js, Electron's safeStorage):
// only the app can read them. A setup that names an `envFile` in accounts.json keeps its own dotenv file.
function envFile() {
  const f = config().envFile;
  return f ? path.resolve(f.replace(/^~/, os.homedir())) : undefined;
}

function dotenvValue(file, key) {
  try {
    const line = fs.readFileSync(file, "utf8").split("\n").find((l) => l.startsWith(key + "="));
    return line ? line.slice(key.length + 1).trim().replace(/^["']|["']$/g, "") : undefined;
  } catch { return undefined; }
}

// A token that cannot be read is undefined (the session then goes where a session without a token
// goes), and said once per distinct problem; never a fall back to a plain file.
const told = new Set();
function tokenProblem(msg) {
  if (told.has(msg)) return;
  told.add(msg);
  log(`TOKEN NOT READABLE: ${msg}`);
}

function envValue(key) {
  const file = envFile();
  if (file) return dotenvValue(file, key);
  const r = readObject(path.join(HOME, "tokens.enc"));
  // An app built before tokens.enc existed is still running (no decryption in it, nothing migrated):
  // tokens.env is where the tokens are until the rebuilt app moves them, so chats keep their subscription.
  if (r.missing && typeof globalThis.__ccDecrypt !== "function") return dotenvValue(path.join(HOME, "tokens.env"), key);
  if (r.missing) return undefined;
  if (r.broken) { tokenProblem(`tokens.enc is unreadable (${r.broken})`); return undefined; }
  const cipher = r.value[key];
  if (typeof cipher !== "string") return undefined;
  if (typeof globalThis.__ccDecrypt !== "function") { tokenProblem("no decryption here (not the app's main process)"); return undefined; }
  try {
    const token = globalThis.__ccDecrypt(cipher) || undefined;
    if (token) told.clear(); // it works again: a later failure is news
    return token;
  } catch (e) {
    tokenProblem(`${key} cannot be decrypted: ${e.message}`);
    return undefined;
  }
}

function record(cfg, sessionId) {
  if (!cfg.sessionStore) return undefined;
  const root = process.env.CC_SESSIONS_ROOT || path.join(os.homedir(), "Library/Application Support/Claude/claude-code-sessions");
  return readJson(path.join(root, cfg.sessionStore, `${sessionId}.json`), undefined);
}

const O_EXLOCK = 0x20; // macOS open(2): the flock(2) lock `acct` takes too; it goes with the process that holds it
const LOCK_RETRY_MS = 20;
const LOCK_TRIES = 100; // 2 s; `acct` holds it for a few milliseconds

// overrides.json holds every chat's pick and is rewritten whole: of two writers at once one would lose its pick.
// The app's main thread never waits for the other one: a taken lock is tried again from a timer.
function withOverridesLock(write, tries = LOCK_TRIES) {
  const { O_RDWR, O_CREAT, O_NONBLOCK } = fs.constants;
  let fd;
  try {
    fd = fs.openSync(OVERRIDES_LOCK, O_RDWR | O_CREAT | O_NONBLOCK | O_EXLOCK, 0o600);
  } catch (e) {
    if (e.code === "EAGAIN" && tries > 0) {
      setTimeout(withOverridesLock, LOCK_RETRY_MS, write, tries - 1);
      return;
    }
    log(`overrides.json: written without its lock (${e.message})`);
  }
  try { write(); } finally { if (fd !== undefined) fs.closeSync(fd); }
}

function remember(sessionId, name) {
  withOverridesLock(() => rememberLocked(sessionId, name));
}

// A broken overrides.json is left alone: rewriting it from {} would wipe every other session's choice.
function rememberLocked(sessionId, name) {
  const cur = readObject(OVERRIDES);
  if (cur.value?.[sessionId]) return; // picked by the person while the lock was taken
  if (cur.broken) { log(`overrides.json is unreadable (${cur.broken}); not remembering ${sessionId} -> ${name}, file left as it is`); return; }
  try { writeAtomic(OVERRIDES, JSON.stringify({ ...(cur.value || {}), [sessionId]: name }, null, 1)); }
  catch (e) { log(`overrides.json: cannot save ${sessionId} -> ${name}: ${e.message}`); }
}

// Unused weekly limit per hour left until the weekly reset, in Pro-weeks (the plan's `proX`
// from accounts.json times the unused share): the subscription whose limit would otherwise go
// to waste soonest scores highest, so a bigger plan counts for more. Needs room in the 5h
// window too, where the plan has one.
function best(cfg, now = Date.now()) {
  const limits = readJson(LIMITS, {});
  let top;
  for (const name of Object.keys(cfg.accounts || {})) {
    if (cfg.accounts[name].auto === false) continue;   // reserved (the bot's subscription): only by explicit override
    const l = limits[name];
    if (!l || l.error || l.unknown || now - (l.at || 0) > LIMITS_FRESH_MS) continue;
    if (l.status === "rejected" || (l.five ?? 0) >= MAX_FIVE || l.seven >= MAX_SEVEN) continue;
    const hours = Math.max(1, ((l.sevenReset || now) - now) / 3.6e6);
    const score = ((100 - l.seven) * (cfg.accounts[name].proX ?? 1)) / hours;
    if (!top || score > top.score) top = { name, score, l };
  }
  return top;
}

const autoPlace = (cfg) => {
  const v = cfg.autoPlace;
  if (v !== undefined && typeof v !== "boolean") log(`accounts.json: autoPlace must be true or false, got ${JSON.stringify(v)}; using the default (on)`);
  return v !== false;
};

// `start` is the app's argument of the start: a new chat has no record yet, so only this tells who starts it.
// True for the new-chat page: its hidden process, or a person's own first message.
function fromNewChatPage(start) {
  if (!start || start.existingSession || start.options?.scheduledTaskId || start.options?.spawnedFrom) return false;
  if (start.remoteControlSpawn !== undefined || start.options?.remoteControlDescendant === true) return false; // from the phone
  return start.hiddenPrewarm === true || (start.unattended === false && !start.dispatchParent?.sideSessionAuthorized);
}

function pick(state, cfg, sessionId, cwd, start) {
  const overrides = readJson(OVERRIDES, {});
  if (overrides[sessionId]) return { name: overrides[sessionId], why: "override" };
  const noted = fromNewChatPage(start) ? inheritPick(cfg, sessionId) : undefined;
  if (noted) {
    remember(sessionId, noted);
    return { name: noted, why: "picked on the new-chat page" };
  }
  const rec = record(cfg, sessionId);
  // A sub-session runs on its parent's subscription; remembered, so it keeps it after a restart.
  // What the parent wants, not the fallback it was moved to meanwhile; "default" is never
  // remembered, it would outrank the folder rules on the child's restart.
  const parent = rec?.spawnedFrom?.sessionId || rec?.dispatchParentId;
  const inherited = parent && (overrides[parent] ?? state.wanted?.get(parent) ?? state.chosen.get(parent));
  if (inherited) {
    if (inherited !== "default") remember(sessionId, inherited);
    return { name: inherited, why: `parent ${parent}` };
  }
  const home = os.homedir();
  for (const r of cfg.rules || []) {
    const dir = path.resolve(r.folder.replace(/^~/, home));
    if (cwd && (cwd === dir || cwd.startsWith(dir + path.sep))) return { name: r.account, why: `rule ${r.folder}` };
  }
  // Only a new chat is placed automatically; an older one keeps running where it was.
  // With `autoPlace: false` in accounts.json nothing is placed: a new chat stays on the desktop login.
  const isNew = !rec || Date.now() - (rec.createdAt || 0) < NEW_SESSION_MS;
  if (autoPlace(cfg) && isNew) {
    const top = best(cfg);
    if (top) {
      remember(sessionId, top.name);
      return { name: top.name, why: `auto: 5h ${top.l.five ?? "none"}%, week ${top.l.seven}%, score ${top.score.toFixed(2)}` };
    }
  }
  return { name: "default", why: "default" };
}

// The pick made on the new-chat page, for the chat that page turns into (next.js).
function inheritPick(cfg, sessionId) {
  try {
    return require("./next.js").inherit(HOME, { sid: sessionId, isReal: (id) => record(cfg, id) !== undefined, now: Date.now() });
  } catch (e) {
    log(`new-chat pick: ${e.message}`);
    return undefined;
  }
}

function tokenFor(name, cfg = config()) {
  const key = cfg.accounts?.[name]?.tokenKey;
  return key ? envValue(key) : undefined;
}

// What an account sets in a process besides its login, as a text to compare. The plan's name only labels it.
exports.settingsOf = (name, cfg = config()) => {
  const { CLAUDE_CODE_SUBSCRIPTION_TYPE, ...own } = name === "default" ? {} : { ...cfg.tokenEnv, ...cfg.accounts?.[name]?.env };
  return JSON.stringify(Object.entries(own).sort());
};

// The account a chat that wants `wanted` is started on, and whether a move can go there. `unavailable` says why
// that is not `wanted`: a subscription whose last check failed (e.g. its org turned Claude Code off) would
// only error out, so the best working one (the desktop login when `autoPlace` is off) serves meanwhile.
// The override stays, for when it is back.
function choose(cfg, wanted) {
  let name = wanted;
  let unavailable;
  const failed = readJson(LIMITS, {})[wanted];
  // A network error of the probe (TypeError = fetch failed, e.g. right after the Mac wakes) says nothing about the account.
  const transient = ["TypeError", "TimeoutError", "AbortError"].includes(failed?.error);
  if (wanted !== "default" && failed?.error && !transient && Date.now() - failed.at < LIMITS_FRESH_MS) {
    unavailable = { code: "login", detail: failed.error };
    name = (autoPlace(cfg) ? best(cfg) : undefined)?.name ?? "default";
  }
  const token = name === "default" ? undefined : tokenFor(name, cfg);
  if (name !== "default" && !token) {
    unavailable ??= { code: "no-token", detail: "" };
    name = "default";
  }
  return { account: name, wanted, token, unavailable };
}

// What a running chat wants and gets now: the person's pick, else what its start wanted.
exports.target = (state, sessionId) => {
  const wanted = readJson(OVERRIDES, {})[sessionId] ?? state.wanted?.get(sessionId) ?? state.chosen.get(sessionId) ?? "default";
  return choose(config(), wanted);
};

// The desktop login's own token, as it shows up in a session's env. A subscription's token is never taken for it.
exports.noteDesktopToken = (state, token) => {
  if (!token) return token;
  const ours = Object.values(config().accounts || {}).map((a) => a?.tokenKey && envValue(a.tokenKey)).filter(Boolean);
  if (!ours.includes(token)) state.desktopToken = token;
  return token;
};

// Called right after the session env is built; mutates env.
exports.acct = (state, sessionId, cwd, env, start) => {
  // Where the code and the config are, for the session's own tools (`acct`, the Subscriptions pane).
  env.CLAUDE_ACCOUNTS_APP = DIR;
  env.CLAUDE_ACCOUNTS_HOME = HOME;
  // The env is built afresh for every spawn, so a CC_ACCOUNT already in it came from the app's own
  // environment (Claude started from a shell of a Code session), not from this session's pick.
  delete env.CC_ACCOUNT;
  const cfg = config();
  exports.noteDesktopToken(state, env.CLAUDE_CODE_OAUTH_TOKEN);
  const picked = pick(state, cfg, sessionId, cwd, start);
  (state.wanted ??= new Map()).set(sessionId, picked.name);
  const choice = choose(cfg, picked.name);
  const { account: name, unavailable } = choice;
  let { why } = picked;
  if (unavailable?.code === "login") why = `${picked.name} unavailable (${unavailable.detail}), using ${name}; was ${why}`;
  if (name === "default") {
    state.chosen.set(sessionId, "default");
    log(`${sessionId} -> default (${unavailable?.code === "no-token" ? `wanted ${picked.name}, no token` : why}) cwd=${cwd}`);
    return choice;
  }
  for (const k of DESKTOP_IDENTITY) delete env[k];
  env.CLAUDE_CODE_OAUTH_SCOPES = "user:inference";
  // A setup-token cannot read its own plan, so without these the CLI treats the plan as unknown.
  Object.assign(env, cfg.tokenEnv || {}, cfg.accounts[name].env || {});
  env.CLAUDE_CODE_OAUTH_TOKEN = choice.token;
  env.CC_ACCOUNT = name;
  state.chosen.set(sessionId, name);
  log(`${sessionId} -> ${name} (${why}) cwd=${cwd}`);
  return choice;
};

// One 1-token Haiku call per subscription; the numbers come from its rate-limit headers.
// A request that never got an answer (no network, DNS, reset, timeout) is tried again after a
// pause; an answer from the server, even an error, is final.
const PROBE_TIMEOUT_MS = 8000;
const PROBE_RETRY_MS = [2000, 5000];
async function probe(token) {
  let r = await probeOnce(token);
  for (let i = 0; i < PROBE_RETRY_MS.length && r.error && !r.http; i++) {
    await new Promise((done) => setTimeout(done, PROBE_RETRY_MS[i]));
    r = await probeOnce(token);
  }
  return r;
}

async function probeOnce(token) {
  try {
    const r = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`, "anthropic-beta": "claude-code-20250219,oauth-2025-04-20",
        "anthropic-version": "2023-06-01", "x-app": "cli", "content-type": "application/json",
      },
      body: JSON.stringify({
        model: "claude-haiku-5-5", max_tokens: 1,
        system: "You are Claude Code, Anthropic's official CLI for Claude.",
        messages: [{ role: "user", content: "hi" }],
      }),
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
    });
    const h = (k) => r.headers.get(`anthropic-ratelimit-unified-${k}`);
    // Ultra plans have no 5-hour window: they answer with the weekly headers only (five = null).
    // A plan with no usage headers at all is unknown: it serves an override but is never picked.
    if (r.ok && !h("7d-utilization")) return { unknown: true, status: "allowed", at: Date.now() };
    if (!h("7d-utilization")) {
      const body = await r.json().catch(() => ({}));
      return { error: body.error?.details?.error_code || `HTTP ${r.status}`, at: Date.now(), http: r.status };
    }
    const five = h("5h-utilization");
    return {
      five: five ? Math.round(parseFloat(five) * 1000) / 10 : null,
      seven: Math.round(parseFloat(h("7d-utilization")) * 1000) / 10,
      fiveReset: Number(h("5h-reset")) * 1000 || null,
      sevenReset: Number(h("7d-reset")) * 1000 || null,
      status: h("status"),
      at: Date.now(),
    };
  } catch (e) {
    // fetch says only "TypeError: fetch failed"; the reason (DNS, refused, reset, timeout) is in `cause`.
    const detail = [e.message, e.cause && (e.cause.code || e.cause.message)].filter(Boolean).join(": ");
    return { error: e.name || "error", detail, at: Date.now() };
  }
}

// limits.json, one entry per account. A good probe stores the numbers and `at` (when they were
// measured). A failed probe keeps the last good numbers and adds
//   error  what failed (an error code, "HTTP <status>", or the exception name)
//   detail for an exception, its message and cause ("fetch failed: ECONNRESET"); absent otherwise
//   at     when this probe failed
//   okAt   when the kept numbers were measured (missing when there never were any)
// so `error` set means "do not trust this entry for a choice", and the numbers are only for
// display: show them with the error and the age `now - okAt`.
function failedEntry(prev, failed) {
  const { error, at } = failed;
  const why = failed.detail ? { error, detail: failed.detail, at } : { error, at };
  if (!prev) return why;
  const { error: _e, detail: _d, at: prevAt, okAt, ...good } = prev;
  const since = prev.error ? okAt : prevAt;
  return since ? { ...good, ...why, okAt: since } : why;
}

exports.refreshLimits = async (state) => {
  const cfg = config();
  const out = readJson(LIMITS, {});
  for (const [name, acct] of Object.entries(cfg.accounts || {})) {
    const token = name === "default" ? state.desktopToken : acct.tokenKey && envValue(acct.tokenKey);
    if (!token) continue;
    const r = await probe(token);
    if (!r.error) { out[name] = r; continue; }
    log(`limits: probe of ${name} failed: ${r.error}${r.http ? ` (HTTP ${r.http})` : ""}${r.detail ? ` (${r.detail})` : ""}`);
    out[name] = failedEntry(out[name], r);
  }
  try { writeAtomic(LIMITS, JSON.stringify(out, null, 1)); } catch (e) { log(`limits: cannot save limits.json: ${e.message}`); }
  return out;
};

exports.log = log;
exports.readObject = readObject;
exports.writeAtomic = writeAtomic;
exports.SID = SID;
exports.best = best;
exports.tokenFor = tokenFor;
exports.config = config;
exports.PROBE_RETRY_MS = PROBE_RETRY_MS; // tests shorten the pauses
