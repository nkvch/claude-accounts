const { test } = require("node:test");
const assert = require("node:assert");
const vm = require("vm");
const { start, STALE_MS } = require("./newchat.js");

const NEW_CHAT = "https://claude.ai/epitaxy";
const LONG = 60000;

// The page's editor as far as the script sees it: flat text, caret, undo history; a change with text in it is
// what makes the page start its hidden process.
function fakeEditor() {
  const ed = {
    text: "", caret: 0, history: [], starts: 0, isEditable: true, composing: false, afterInsert: null, broken: null,
    get isEmpty() { return ed.text === ""; },
    get state() { return { doc: { text: ed.text, length: ed.text.length } }; },
    get view() { return { composing: ed.composing }; },
    chain() {
      const ops = [];
      let silent = false, preventUpdate = false;
      const change = (fn) => { const before = ed.text; fn(); if (!silent) ed.history.push(before); };
      const chain = {
        setMeta(key, value) {
          if (key === "addToHistory") silent = value === false;
          if (key === "preventUpdate") preventUpdate = value === true;
          return chain;
        },
        insertContent(s) {
          ops.push(() => {
            change(() => { ed.text = ed.text.slice(0, ed.caret) + s + ed.text.slice(ed.caret); ed.caret += s.length; });
            ed.afterInsert?.();
          });
          return chain;
        },
        deleteRange({ from, to }) {
          ops.push(() => {
            if (ed.broken === "throws") throw new Error("REMOVAL-BROKE-7");
            if (ed.broken === "ignored") return;
            change(() => {
              ed.text = ed.text.slice(0, from) + ed.text.slice(to);
              if (ed.caret > from) ed.caret = Math.max(from, ed.caret - (to - from));
            });
          });
          return chain;
        },
        clearContent() { ops.push(() => change(() => { ed.text = ""; ed.caret = 0; })); return chain; },
        // Like the real editor: one change event per run(), only for a changed text, none with preventUpdate.
        run() {
          const before = ed.text;
          ops.forEach((op) => op());
          if (!preventUpdate && ed.text !== before && ed.text) ed.starts++;
          return true;
        },
      };
      return chain;
    },
  };
  return ed;
}

const fakeBox = (editor = fakeEditor()) => ({ editor, dataset: { hasAttachments: "false" }, shown: true, getClientRects() { return this.shown ? [{}] : []; } });

// One loaded document of the app plus the main process around it; `load()` is a dom-ready.
function app({ url = NEW_CHAT, enabled = () => true, execute } = {}) {
  const lines = [], timers = new Map(), pending = [];
  let now = 0, slept = 0, sandbox;
  const appEvents = new Map(), pageEvents = new Map(); // handlers by the name they were registered under
  const listeners = new Map();
  const page = { box: fakeBox(), visibility: "visible", pathname: new URL(url).pathname };
  const wc = {
    getURL: () => url,
    on: (name, fn) => { pageEvents.set(name, fn); },
    executeJavaScript: execute ?? (async (code) => vm.runInContext(code, sandbox)),
  };
  start({ app: { on: (name, fn) => { appEvents.set(name, fn); } }, log: (line) => lines.push(line), enabled });
  appEvents.get("web-contents-created")?.({}, wc);
  const newDocument = () => {
    timers.clear();
    listeners.clear();
    sandbox = vm.createContext({
      window: { addEventListener: (type, fn) => listeners.set(type, fn) },
      Date: { now: () => now + slept },
      location: { get pathname() { return page.pathname; } },
      document: { get visibilityState() { return page.visibility; }, querySelector: () => page.box },
      performance: { now: () => now },
      setInterval: (fn, ms) => { const id = {}; timers.set(id, { fn, ms, at: now + ms }); return id; },
      clearInterval: (id) => timers.delete(id),
    });
  };
  return {
    page, lines,
    load() { newDocument(); pending.push(pageEvents.get("dom-ready")?.()); },
    person(type) { listeners.get(type)?.(); },
    sleep(ms) { slept += ms; }, // the Mac asleep: the wall clock moves, the page's own does not
    async run(ms) {
      for (const end = now + ms; now < end;) {
        now += 50;
        for (const t of timers.values()) if (now >= t.at) { t.at += t.ms; t.fn(); }
      }
      // The page's failure reaches the main process through a promise.
      await new Promise((r) => setImmediate(r));
    },
  };
}

async function opened(options) {
  const a = app(options);
  a.load();
  await a.run(0);
  return a;
}

// Catches: the script typing again and again into the same box, or never serving the next new chat.
test("one hidden start per box, and again on the next visit of the new-chat page", async () => {
  const a = await opened();
  await a.run(LONG);
  await a.run(LONG);
  assert.strictEqual(a.page.box.editor.starts, 1);
  a.page.pathname = "/epitaxy/local_1";
  await a.run(LONG);
  assert.strictEqual(a.page.box.editor.starts, 1);
  a.page.pathname = "/epitaxy";
  await a.run(LONG);
  assert.strictEqual(a.page.box.editor.starts, 2);
});

// Catches: typing into a box the person is using, or one that cannot take input.
for (const [name, busy, free] of [
  ["has text", (p) => { p.box.editor.text = "hi"; }, (p) => { p.box.editor.text = ""; }],
  ["has a file", (p) => { p.box.dataset.hasAttachments = "true"; }, (p) => { p.box.dataset.hasAttachments = "false"; }],
  ["has an input method in progress", (p) => { p.box.editor.composing = true; }, (p) => { p.box.editor.composing = false; }],
  ["is not editable", (p) => { p.box.editor.isEditable = false; }, (p) => { p.box.editor.isEditable = true; }],
  ["is not on screen", (p) => { p.box.shown = false; }, (p) => { p.box.shown = true; }],
  ["is in a hidden window", (p) => { p.visibility = "hidden"; }, (p) => { p.visibility = "visible"; }],
]) {
  test(`nothing is typed while the box ${name}`, async () => {
    const a = await opened();
    busy(a.page);
    await a.run(LONG);
    assert.strictEqual(a.page.box.editor.starts, 0);
    free(a.page);
    await a.run(LONG);
    assert.strictEqual(a.page.box.editor.starts, 1);
  });
}

// Catches: the box judged empty while the person is between two keystrokes (erased everything, typing again).
test("a box that keeps being emptied and typed into is left alone", async () => {
  const a = await opened();
  await a.run(LONG / 2);
  a.page.box = fakeBox();
  const editor = a.page.box.editor;
  for (let i = 0; i < 40; i++) {
    editor.text = i % 2 ? "" : "h";
    await a.run(500);
  }
  assert.strictEqual(editor.starts, 0);
});

// Catches: the letter left behind, the caret moved, or an undo step that brings the letter back.
test("the box ends empty with the caret and the undo history as they were", async () => {
  const a = await opened();
  const editor = a.page.box.editor;
  editor.history.push("earlier");
  await a.run(LONG);
  assert.deepStrictEqual([editor.starts, editor.text, editor.caret, editor.history], [1, "", 0, ["earlier"]]);
});

// Catches: the removal taking more than the one letter the script typed.
for (const [where, add] of [["after", (t) => `${t}xyz`], ["before", (t) => `xyz${t}`]]) {
  test(`text that appears ${where} the letter between the two steps stays`, async () => {
    const a = await opened();
    const editor = a.page.box.editor;
    editor.afterInsert = () => { editor.text = add(editor.text); };
    await a.run(LONG);
    assert.strictEqual(editor.text, "xyz");
  });
}

// Catches: a letter left in the box when the removal fails, or the script trying again in that page.
for (const broken of ["throws", "ignored"]) {
  test(`removal that ${broken === "throws" ? "throws" : "does nothing"}: the box still ends empty, one log line, no second try`, async () => {
    const a = await opened();
    const editor = a.page.box.editor;
    editor.broken = broken;
    await a.run(LONG);
    assert.strictEqual(editor.text, "");
    assert.strictEqual(a.lines.length, 1);
    if (broken === "throws") assert.ok(a.lines[0].includes("REMOVAL-BROKE-7"));
    a.page.box = fakeBox();
    await a.run(LONG);
    assert.strictEqual(a.page.box.editor.starts, 0);
  });
}

// Catches: a changed editor being typed into with no way back, or the same line logged at every load.
test("an editor without what the script needs is not touched and is reported once", async () => {
  const a = app();
  const editor = a.page.box.editor;
  const chain = editor.chain.bind(editor);
  editor.chain = () => ({ ...chain(), deleteRange: undefined });
  a.load();
  await a.run(LONG);
  a.load();
  await a.run(LONG);
  assert.deepStrictEqual([editor.starts, a.lines.length], [0, 1]);
});

// Catches: the page renaming what the script looks for, and the pane going missing with nothing in the log.
for (const [name, change] of [
  ["no box it knows", (p) => { p.box = null; }],
  ["a box that does not say whether it holds a file", (p) => { p.box.dataset = {}; }],
]) {
  test(`a page with ${name} is reported once`, async () => {
    const a = await opened();
    change(a.page);
    await a.run(3 * LONG);
    assert.strictEqual(a.lines.length, 1);
  });
}

// Catches: a slowly loading page reported as a changed one.
test("a box that comes late is served and nothing is reported", async () => {
  const a = await opened();
  a.page.box = null;
  await a.run(LONG / 2);
  a.page.box = fakeBox();
  await a.run(LONG);
  assert.deepStrictEqual([a.page.box.editor.starts, a.lines], [1, []]);
});

// Catches: the script acting outside the new-chat page of claude.ai.
for (const url of ["https://claude.ai/epitaxy/local_1", "https://claude.ai/new", "https://claude.ai.example.com/epitaxy", "http://claude.ai/epitaxy"]) {
  test(`nothing happens on ${url}`, async () => {
    const a = await opened({ url });
    await a.run(LONG);
    assert.strictEqual(a.page.box.editor.starts, 0);
  });
}

// Catches: the switch read only once, so turning it on or off needs an app restart.
test("the switch is asked at every load", async () => {
  let on = false;
  const a = await opened({ enabled: () => on });
  await a.run(LONG);
  assert.strictEqual(a.page.box.editor.starts, 0);
  on = true;
  a.load();
  await a.run(LONG);
  assert.strictEqual(a.page.box.editor.starts, 1);
});

// Catches: the hidden process gone after ten idle minutes and never started again for a person who came back.
for (const sign of ["focus", "pointermove", "pointerdown", "keydown"]) {
  test(`an old serving is repeated after a return (${sign})`, async () => {
    const a = await opened();
    await a.run(LONG);
    await a.run(STALE_MS);
    a.person(sign);
    await a.run(LONG);
    const editor = a.page.box.editor;
    assert.deepStrictEqual([editor.starts, editor.text, editor.caret, editor.history], [2, "", 0, []]);
  });
}

// Catches: a timer alone starting processes on an unattended Mac.
test("an old box is not served again without a return", async () => {
  const a = await opened();
  await a.run(STALE_MS * 3);
  assert.strictEqual(a.page.box.editor.starts, 1);
});

// Catches: every pointer move typing into the box again while the hidden process is still fresh.
test("a return soon after a serving does nothing, also later without another one", async () => {
  const a = await opened();
  await a.run(LONG);
  a.person("focus");
  await a.run(STALE_MS * 2);
  assert.strictEqual(a.page.box.editor.starts, 1);
});

// Catches: the age measured by the page's clock, which stands still while the Mac sleeps.
test("the time the Mac slept counts towards the age", async () => {
  const a = await opened();
  await a.run(LONG);
  a.sleep(STALE_MS);
  a.person("focus");
  await a.run(LONG);
  assert.strictEqual(a.page.box.editor.starts, 2);
});

// Catches: a return remembered for ever, so a timer types long after the person left.
test("a return while the box has text does not serve it later by itself", async () => {
  const a = await opened();
  await a.run(LONG);
  await a.run(STALE_MS);
  a.page.box.editor.text = "hi";
  a.person("pointermove");
  await a.run(LONG);
  a.page.box.editor.text = "";
  await a.run(LONG);
  assert.strictEqual(a.page.box.editor.starts, 1);
});

// Catches: a failed removal answered by clearing the box together with what the person typed.
for (const broken of ["throws", "ignored"]) {
  test(`removal that ${broken === "throws" ? "throws" : "does nothing"}: the person's text stays`, async () => {
    const a = await opened();
    const editor = a.page.box.editor;
    editor.broken = broken;
    editor.afterInsert = () => { editor.text += "xyz"; };
    await a.run(LONG);
    assert.ok(editor.text.includes("xyz"), editor.text);
  });
}

// Catches: typing before the app's flags load, when a start is refused and blocked for minutes.
test("nothing is typed in the first seconds of a loaded page", async () => {
  const a = await opened();
  await a.run(5000);
  assert.strictEqual(a.page.box.editor.starts, 0);
});

// Catches: an unhandled rejection in the app's main process when the page cannot run the script.
test("a page that rejects the script gives one log line and no unhandled rejection", async () => {
  const a = app({ execute: async () => { throw new Error("EXEC-BROKE-7"); } });
  a.load();
  await a.run(0);
  a.load();
  await a.run(0);
  assert.strictEqual(a.lines.length, 1);
  assert.ok(a.lines[0].includes("EXEC-BROKE-7"));
});
