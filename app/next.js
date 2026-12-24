// The subscription picked on the new-chat page. The app may replace the hidden chat before the first message
// (another model, another folder, time passed), so the pick is kept apart from the chat id.
const fs = require("fs");
const path = require("path");
const { SID, readObject, writeAtomic } = require("./logic.js");

const NOTE_TTL_MS = 30 * 60 * 1000;
const file = (home) => path.join(home, "state/next.json");

function save(home, note) {
  fs.mkdirSync(path.dirname(file(home)), { recursive: true });
  writeAtomic(file(home), JSON.stringify(note), 0o600);
}

// Undefined for no file, a broken one and one of a foreign shape.
function load(home) {
  const v = readObject(file(home)).value;
  return v && SID.test(v.sid) && typeof v.name === "string" && v.name && Number.isFinite(v.at) ? v : undefined;
}

function note(home, { sid, name, now }) {
  if (SID.test(sid) && typeof name === "string" && name) save(home, { sid, name, at: now });
}

// The noted name for a chat that replaces the noted one; `isReal(sid)` tells whether a chat got past the new-chat page.
function inherit(home, { sid, isReal, now }) {
  const noted = load(home);
  if (!noted || !SID.test(sid) || sid === noted.sid) return undefined;
  if (isReal(noted.sid) || now - noted.at >= NOTE_TTL_MS) {
    fs.rmSync(file(home), { force: true });
    return undefined;
  }
  // `at` stays: the age counts from the pick, not from the last replacement.
  save(home, { ...noted, sid });
  return noted.name;
}

exports.note = note;
exports.inherit = inherit;
exports.NOTE_TTL_MS = NOTE_TTL_MS;
