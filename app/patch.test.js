const { test } = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const asar = require("@electron/asar");
const { spawnSync } = require("child_process");
const { stampOf, pickOne, BUNDLED, hookLoader } = require("./patch.js");

const tmp = (p) => fs.mkdtempSync(path.join(os.tmpdir(), p));

test("pickOne: no match and several matches both fail, exactly one is returned", () => {
  const files = ["a.js", "b.js", "c.js"];
  assert.strictEqual(pickOne(files, (f) => f === "b.js", "x"), "b.js");
  assert.throws(() => pickOne(files, () => false, "x"), /0/);
  assert.throws(() => pickOne(files, (f) => f !== "a.js", "x"), /2/);
});

test("rebuild stamp changes with every bundled file and with the patcher, not with unrelated files", () => {
  const dir = tmp("ccstamp-");
  for (const f of ["patch.js", ...BUNDLED]) fs.writeFileSync(path.join(dir, f), `// ${f}\n`);
  const base = stampOf(dir);
  fs.writeFileSync(path.join(dir, "acct"), "unrelated");
  assert.strictEqual(stampOf(dir), base);
  for (const f of ["patch.js", ...BUNDLED]) {
    const p = path.join(dir, f);
    const before = fs.readFileSync(p);
    fs.appendFileSync(p, "// changed\n");
    assert.notStrictEqual(stampOf(dir), base, `${f} does not count`);
    fs.writeFileSync(p, before);
    assert.strictEqual(stampOf(dir), base);
  }
});

test("patch fails loudly on two matching chunks, leaves the app alone and cleans its temp dir", async () => {
  const root = tmp("ccpatch-");
  const src = path.join(root, "src/.vite/build");
  fs.mkdirSync(src, { recursive: true });
  fs.writeFileSync(path.join(src, "index.pre.js"), '"use strict";var a=1;');
  const spawnLike = "class X{m(){this.deps.buildSessionEnv(1)}}";
  fs.writeFileSync(path.join(src, "one.js"), spawnLike);
  fs.writeFileSync(path.join(src, "two.js"), spawnLike);
  const app = path.join(root, "Fake.app");
  fs.mkdirSync(path.join(app, "Contents/Resources"), { recursive: true });
  const archive = path.join(app, "Contents/Resources/app.asar");
  await asar.createPackage(path.join(root, "src"), archive);
  const before = fs.readFileSync(archive);
  const tmpdir = path.join(root, "tmpdir");
  fs.mkdirSync(tmpdir);

  const r = spawnSync(process.execPath, [path.join(__dirname, "patch.js"), app], { env: { ...process.env, TMPDIR: tmpdir }, encoding: "utf8" });
  assert.notStrictEqual(r.status, 0);
  assert.match(r.stderr, /spawn chunk/);
  assert.deepStrictEqual(fs.readFileSync(archive), before);
  assert.deepStrictEqual(fs.readdirSync(tmpdir), [], "temp work dir left behind");
});

// Runs the code patch.js puts first into index.pre.js, as the app's main process would.
function runLoader(bundleFiles) {
  const dir = tmp("ccload-");
  const home = tmp("ccload-home-");
  fs.writeFileSync(path.join(dir, "index.pre.js"), hookLoader("/repo/app"));
  if (bundleFiles) {
    fs.mkdirSync(path.join(dir, "cc-accounts"));
    for (const [n, c] of Object.entries(bundleFiles)) fs.writeFileSync(path.join(dir, "cc-accounts", n), c);
  }
  const r = spawnSync(process.execPath, ["-e", `require(${JSON.stringify(path.join(dir, "index.pre.js"))});console.log("APPDIR=" + globalThis.__ccAppDir + " LOADED=" + globalThis.__loaded)`],
    { env: { ...process.env, CLAUDE_ACCOUNTS_HOME: home }, encoding: "utf8" });
  const logFile = path.join(home, "state/hook.log");
  return { r, log: fs.existsSync(logFile) ? fs.readFileSync(logFile, "utf8") : "" };
}

test("hook that cannot load is written to hook.log and does not stop the app", () => {
  const { r, log } = runLoader(undefined);
  assert.strictEqual(r.status, 0);
  assert.ok(log.length > 0, "nothing logged");
  assert.match(log, /cc-accounts\/hook\.js/); // names the file that failed
});

test("hook that loads is loaded from the bundle, told where the repo is, and logs no failure", () => {
  const { r, log } = runLoader({ "hook.js": "globalThis.__loaded = 'yes'" });
  assert.match(r.stdout, /APPDIR=\/repo\/app LOADED=yes/);
  assert.strictEqual(log, "");
});

test("build.sh refuses to build into the live copy", () => {
  const home = tmp("ccbuild-home-");
  const live = path.join(os.homedir(), "Applications/Claude Accounts.app");
  const r = spawnSync("bash", [path.join(__dirname, "build.sh")], { env: { ...process.env, CLAUDE_ACCOUNTS_HOME: home, CLAUDE_ACCOUNTS_DST: live }, encoding: "utf8" });
  assert.notStrictEqual(r.status, 0);
  assert.deepStrictEqual(fs.readdirSync(home), [], "build.sh wrote state before refusing");
});
