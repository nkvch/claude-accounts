const { test } = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { note, inherit, NOTE_TTL_MS } = require("./next.js");

const A = "local_aaaa-1111", B = "local_bbbb-2222", C = "local_cccc-3333";
const T = 1766592000000;
const never = () => false;

function home(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "next-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// Catches: the pick lost when the app replaces the hidden chat, also the second time.
test("each replacement of the hidden chat gets the pick", (t) => {
  const h = home(t);
  note(h, { sid: A, name: "cr", now: T });
  assert.strictEqual(inherit(h, { sid: A, isReal: never, now: T }), undefined);
  assert.strictEqual(inherit(h, { sid: B, isReal: never, now: T + 1 }), "cr");
  const asked = [];
  assert.strictEqual(inherit(h, { sid: C, isReal: (sid) => { asked.push(sid); return false; }, now: T + 2 }), "cr");
  assert.deepStrictEqual(asked, [B]);
});

// Catches: a later new chat taking the pick of a chat that already started.
test("once the noted chat is a real one the pick goes to no other chat", (t) => {
  const h = home(t);
  note(h, { sid: A, name: "cr", now: T });
  assert.strictEqual(inherit(h, { sid: B, isReal: (sid) => sid === A, now: T + 1 }), undefined);
  assert.strictEqual(inherit(h, { sid: C, isReal: never, now: T + 2 }), undefined);
});

// Catches: an old pick applied hours later, or replacements keeping it alive for ever.
test("a pick expires by its own age, however often the chat was replaced", (t) => {
  const h = home(t);
  note(h, { sid: A, name: "cr", now: T });
  assert.strictEqual(inherit(h, { sid: B, isReal: never, now: T + NOTE_TTL_MS - 1 }), "cr");
  assert.strictEqual(inherit(h, { sid: C, isReal: never, now: T + NOTE_TTL_MS }), undefined);
});

// Catches: a chat start failing, or getting a junk account name, because of a damaged next.json.
test("a broken or foreign next.json gives nothing, and the next pick repairs it", (t) => {
  const h = home(t);
  fs.mkdirSync(path.join(h, "state"));
  for (const text of ["{", "[]", "{}", JSON.stringify({ sid: "../x", name: "cr", at: T }), JSON.stringify({ sid: A, name: 5, at: T }), JSON.stringify({ sid: A, name: "cr" })]) {
    fs.writeFileSync(path.join(h, "state/next.json"), text);
    assert.strictEqual(inherit(h, { sid: B, isReal: never, now: T }), undefined, text);
  }
  note(h, { sid: A, name: "cr", now: T });
  assert.strictEqual(inherit(h, { sid: B, isReal: never, now: T }), "cr");
});

// Catches: an id that is not a chat of this app taking the pick away or overwriting it.
test("a foreign chat id neither notes nor inherits", (t) => {
  const h = home(t);
  note(h, { sid: A, name: "cr", now: T });
  note(h, { sid: "../../etc", name: "other", now: T });
  assert.strictEqual(inherit(h, { sid: "cse_123", isReal: never, now: T }), undefined);
  assert.strictEqual(inherit(h, { sid: B, isReal: never, now: T }), "cr");
});

// Catches: the pick readable by other users of the machine.
test("next.json is readable by its owner only", (t) => {
  const h = home(t);
  note(h, { sid: A, name: "cr", now: T });
  assert.strictEqual(fs.statSync(path.join(h, "state/next.json")).mode & 0o777, 0o600);
});
