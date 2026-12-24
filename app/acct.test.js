// `acct` against a temp home; the app's status file is written by the test.
const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawn, execFileSync } = require("node:child_process");

const ACCT = path.join(__dirname, "acct");
const SID = "local_0123abcd-4567-89ef-0123-456789abcdef";

function homeWith({ running = true, limits } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "acct-run-"));
  fs.writeFileSync(path.join(home, "accounts.json"), JSON.stringify({ accounts: { default: {}, cr: { tokenKey: "CC_TOKEN_CR", label: "Work" } } }));
  fs.writeFileSync(path.join(home, "tokens.enc"), JSON.stringify({ CC_TOKEN_CR: "not-a-real-token" }));
  fs.mkdirSync(path.join(home, running ? "state/running" : "state"), { recursive: true });
  if (limits) fs.writeFileSync(path.join(home, "state/limits.json"), JSON.stringify(limits));
  return home;
}
const statusFile = (home) => path.join(home, "state/running", `${SID}.json`);
const writeStatus = (home, s) => fs.writeFileSync(statusFile(home), typeof s === "string" ? s : JSON.stringify({ account: "default", wanted: "cr", code: "", detail: "", at: Date.now(), ...s }));
const restartFile = (home) => path.join(home, "state/restart", SID);

// Runs acct; `app(home)` is called once acct has asked for the restart, as the app would see it.
function acct(home, args, { app, env } = {}) {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const child = spawn("bash", [ACCT, ...args], { env: { ...process.env, CC_ACCOUNT: "", CLAUDE_ACCOUNTS_HOME: home, CLAUDE_CODE_HOST_SESSION_ID: SID, ...env } });
    let stdout = "", stderr = "", asked = false;
    child.stdout.on("data", (d) => { stdout += d; });
    child.stderr.on("data", (d) => { stderr += d; });
    const watch = setInterval(() => {
      if (!asked && app && fs.existsSync(restartFile(home))) { asked = true; app(home); }
    }, 20);
    child.on("error", reject);
    child.on("close", (status) => { clearInterval(watch); resolve({ status, stdout, stderr, ms: Date.now() - started }); });
  });
}
const { O_RDWR, O_WRONLY, O_CREAT, O_NONBLOCK } = fs.constants;
const O_SHLOCK = 0x10, O_EXLOCK = 0x20; // macOS; node does not name them
const lockFile = (home) => path.join(home, "state/overrides.lock");
// Whether the lock can be taken now. A shared request is refused only while someone holds it exclusively.
function lockFree(home, how) {
  try {
    fs.closeSync(fs.openSync(lockFile(home), O_RDWR | O_CREAT | O_NONBLOCK | how, 0o600));
    return true;
  } catch (e) {
    if (e.code !== "EAGAIN") throw e;
    return false;
  }
}
async function until(what, get) {
  for (const end = Date.now() + 30_000; Date.now() < end; await new Promise((r) => setTimeout(r, 10))) {
    const v = get();
    if (v !== undefined) return v;
  }
  throw new Error(`never happened: ${what}`);
}
// Makes acct's python leave a note when it reaches the lock, and one about the moment the new overrides.json takes its place.
function traced(home) {
  fs.writeFileSync(path.join(home, "sitecustomize.py"), `
import fcntl, json, os
home = os.environ["CLAUDE_ACCOUNTS_HOME"]
flock, replace = fcntl.flock, os.replace

def note(name, value):
    with open(os.path.join(home, name), "w") as f:
        json.dump(value, f)

def traced_flock(fd, op):
    note("at-lock", True)
    return flock(fd, op)

def traced_replace(src, dst):
    if os.path.basename(dst) == "overrides.json":
        probe = os.open(os.path.join(home, "state/overrides.lock"), os.O_RDWR | os.O_CREAT, 0o600)
        try:
            flock(probe, fcntl.LOCK_SH | fcntl.LOCK_NB)
            locked = False
        except BlockingIOError:
            locked = True
        os.close(probe)
        note("at-write", {"locked": locked, "asked": os.path.exists(os.path.join(home, "state/restart", os.environ["CLAUDE_CODE_HOST_SESSION_ID"]))})
    return replace(src, dst)

fcntl.flock, os.replace = traced_flock, traced_replace
`);
  return { PYTHONPATH: home, PYTHONDONTWRITEBYTECODE: "1" };
}
const later = (ms, fn) => (home) => setTimeout(() => fn(home), ms);

// Catches: acct answering before the app has said how the move went.
test("acct <name> waits for the app's answer and reports it", async () => {
  let finished = false;
  const r = await acct(homeWith(), ["cr"], { app: (h) => { writeStatus(h, { phase: "moving" }); later(1500, () => { finished = true; writeStatus(h, { account: "cr", phase: "on" }); })(h); } });
  assert.strictEqual(r.status, 0, r.stderr);
  assert.ok(finished, "answered before the move finished");
  // The pane parses this.
  assert.ok(r.stdout.startsWith("this session -> cr "), r.stdout);
});

// Catches: a refused move reported as done.
test("a refusal by the app goes to stderr with exit code 1", async () => {
  const r = await acct(homeWith(), ["cr"], { app: (h) => writeStatus(h, { phase: "refused", code: "error", detail: "DETAIL-MARK" }) });
  assert.strictEqual(r.status, 1);
  assert.match(r.stderr, /DETAIL-MARK/);
  assert.strictEqual(r.stdout, "");
});

// Catches: a move that only has to wait treated as a failure, or its reason lost.
test("a move that waits succeeds and says why", async () => {
  const r = await acct(homeWith(), ["cr"], { app: (h) => writeStatus(h, { phase: "waiting", code: "error", detail: "DETAIL-MARK" }) });
  assert.strictEqual(r.status, 0, r.stderr);
  assert.match(r.stdout, /^this session -> cr .*DETAIL-MARK/);
});

// Catches: a status left from an earlier move, or about another pick, taken as the answer.
test("a status from before the request, or about another pick, is not the answer", async () => {
  const home = homeWith();
  writeStatus(home, { phase: "refused", code: "error", at: Date.now() - 60_000 });
  let finished = false;
  const r = await acct(home, ["cr"], {
    app: (h) => later(800, () => {
      writeStatus(h, { wanted: "default", phase: "refused", code: "error" });
      later(800, () => { finished = true; writeStatus(h, { account: "cr", phase: "on" }); })(h);
    })(h),
  });
  assert.strictEqual(r.status, 0, r.stderr);
  assert.ok(finished, "took a status that was not the answer");
});

// Catches: a half-written file breaking the command.
test("a half-written status file is waited out without an error", async () => {
  const r = await acct(homeWith(), ["cr"], { app: (h) => { writeStatus(h, '{"wanted": "c'); later(600, () => writeStatus(h, { account: "cr", phase: "on" }))(h); } });
  assert.strictEqual(r.status, 0, r.stderr);
  assert.strictEqual(r.stderr, "");
});

// Catches: acct hanging, or failing, when the app never answers.
test("no answer within the wait is not a failure", async () => {
  const r = await acct(homeWith(), ["cr"]);
  assert.strictEqual(r.status, 0, r.stderr);
  assert.match(r.stdout, /^this session -> cr /);
  assert.ok(r.ms < 14_000, `took ${r.ms} ms`);
});

// Catches: an app without the status files making every acct wait for nothing.
test("without state/running/ it returns at once", async () => {
  const home = homeWith({ running: false });
  const r = await acct(home, ["cr"]);
  assert.strictEqual(r.status, 0, r.stderr);
  assert.ok(r.ms < 8000, `took ${r.ms} ms`); // the wait for an answer is 8 s
  assert.ok(fs.existsSync(restartFile(home)));
});

// Catches: a pick lost because another chat, or the app, was writing its own at the same moment,
// or the app asked for the restart before the pick is there to read.
test("acct waits for another writer of overrides.json, both picks stay, and the restart is not asked meanwhile", async () => {
  const home = homeWith({ running: false });
  const overrides = path.join(home, "state/overrides.json");
  fs.writeFileSync(overrides, "{}");
  const lock = fs.openSync(lockFile(home), O_RDWR | O_CREAT | O_EXLOCK, 0o600); // as logic.js takes it
  let ended = false, run;
  try {
    run = acct(home, ["cr"], { env: traced(home) }).finally(() => { ended = true; });
    await until("acct at the lock", () => (ended || fs.existsSync(path.join(home, "at-lock")) ? true : undefined));
    assert.ok(!fs.existsSync(restartFile(home)), "restart asked before the pick");
    fs.writeFileSync(overrides, JSON.stringify({ local_other: "bk" })); // from what it read before acct started
  } finally {
    fs.closeSync(lock);
  }
  const r = await run;
  assert.strictEqual(r.status, 0, r.stderr);
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(overrides, "utf8")), { local_other: "bk", [SID]: "cr" });
});

// Catches: the lock shared or dropped before the file is written (two writers lose a pick),
// or the app asked for the restart while the old file is still in place.
test("acct holds overrides.lock exclusively from the read until the new file is in place", async () => {
  const home = homeWith({ running: false });
  const overrides = path.join(home, "state/overrides.json");
  execFileSync("mkfifo", [overrides]); // acct blocks in its read until the test writes
  let ended = false;
  const run = acct(home, ["cr"], { env: traced(home) }).finally(() => { ended = true; });
  const feed = await until("acct reading overrides.json", () => {
    if (ended) return null;
    try { return fs.openSync(overrides, O_WRONLY | O_NONBLOCK); } catch (e) { if (e.code !== "ENXIO") throw e; return undefined; }
  });
  assert.notStrictEqual(feed, null, "acct ended without reading");
  try {
    assert.strictEqual(lockFree(home, O_SHLOCK), false, "not held while reading");
  } finally {
    fs.writeSync(feed, "{}");
    fs.closeSync(feed);
  }
  const r = await run;
  assert.strictEqual(r.status, 0, r.stderr);
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(path.join(home, "at-write"), "utf8")), { locked: true, asked: false });
});

// Catches: the lock kept through the wait for the app, so every other chat's acct and the app hang behind it.
test("overrides.lock is free while acct waits for the app's answer", async () => {
  let free;
  const r = await acct(homeWith(), ["cr"], { app: (h) => { free = lockFree(h, O_EXLOCK); writeStatus(h, { account: "cr", phase: "on" }); } });
  assert.strictEqual(r.status, 0, r.stderr);
  assert.strictEqual(free, true);
});

// Catches: success reported for a move that has not finished, or that the app said nothing about.
test("an unfinished move and no answer do not read like a finished one", async () => {
  const [done, moving, silent] = await Promise.all([
    acct(homeWith(), ["cr"], { app: (h) => writeStatus(h, { account: "cr", phase: "on" }) }),
    acct(homeWith(), ["cr"], { app: (h) => writeStatus(h, { phase: "moving" }) }),
    acct(homeWith(), ["cr"]),
  ]);
  assert.deepStrictEqual([done.status, moving.status, silent.status], [0, 0, 0]);
  assert.notStrictEqual(moving.stdout, done.stdout);
  assert.notStrictEqual(silent.stdout, done.stdout);
});

const failed = (error, age = 0) => ({ cr: { error, at: Date.now() - age } });

// Catches: writing a pick the app would not follow, leaving the chat silently on the desktop login.
test("a subscription whose login was just refused is not picked, and nothing is written", async () => {
  const home = homeWith({ limits: failed("HTTP 401") });
  const r = await acct(home, ["cr"]);
  assert.strictEqual(r.status, 1);
  assert.match(r.stderr, /HTTP 401/);
  assert.ok(!fs.existsSync(path.join(home, "state/overrides.json")));
  assert.ok(!fs.existsSync(restartFile(home)));
});

// Catches: a network hiccup of the check, or an old failure, locking a subscription out.
test("a network error or an old failure does not block the pick", async () => {
  for (const limits of [failed("TypeError"), failed("TimeoutError"), failed("AbortError"), failed("HTTP 401", 31 * 60_000)]) {
    const r = await acct(homeWith({ running: false, limits }), ["cr"]);
    assert.strictEqual(r.status, 0, `${JSON.stringify(limits)} ${r.stderr}`);
  }
});

// Catches: `acct` naming the account the chat was started on after it has moved.
test("acct alone reads the status file first, then CC_ACCOUNT", async () => {
  const home = homeWith();
  const env = { CC_ACCOUNT: "default" };
  assert.strictEqual((await acct(home, [], { env })).stdout, "now: default\n");
  writeStatus(home, { account: "cr", phase: "on" });
  assert.strictEqual((await acct(home, [], { env })).stdout, "now: cr\n");
  for (const broken of ['{"account": "c', "[1]", '{"account": 5}']) {
    writeStatus(home, broken);
    const r = await acct(home, [], { env });
    assert.deepStrictEqual([r.status, r.stdout, r.stderr], [0, "now: default\n", ""], broken);
  }
});
