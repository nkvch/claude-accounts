// Starts the app's hidden process for a new chat while its box is still empty, so the side pane is there before any typing.
const ORIGIN = "https://claude.ai";
const STALE_MS = 8 * 60 * 1000; // the page's own age limit for a hidden process

// Runs in the page, sent as its own source: nothing else from this file is in scope there.
// The returned promise resolves only with a failure, for hook.log.
function pageScript(staleMs) {
  if (window.__ccSpare) return undefined;
  window.__ccSpare = true;
  const LETTER = "a";
  const SETTLE_MS = 15000; // a start asked before the app's flags load is refused for 10 minutes
  const QUIET_MS = 1000; // lets a saved draft come back before the box counts as empty
  const RETURN_MS = 5000; // how long a sign of the person counts, so that no timer serves on its own
  const ABSENT_MS = 60000; // a page without a box we know for this long has changed

  const usable = (editor) => {
    const chain = editor.view && typeof editor.chain === "function" && editor.chain();
    return ["setMeta", "insertContent", "deleteRange", "clearContent", "run"].every((m) => typeof chain?.[m] === "function") &&
      typeof editor.state?.doc?.text === "string";
  };
  // Never the focus, never the undo history.
  const silently = (editor) => editor.chain().setMeta("addToHistory", false);

  // Types one letter and takes exactly that letter back; returns what went wrong, if anything did.
  const typeAndRemove = (editor) => {
    let failure;
    try { silently(editor).insertContent(LETTER).run(); } catch (e) { failure = e.message; }
    const typed = editor.state.doc.text;
    const at = typed.length === 1 || typed.startsWith(LETTER) ? 0 : typed.lastIndexOf(LETTER);
    if (!typed || at < 0) return failure ?? "the typed letter is not in the box";
    const rest = typed.slice(0, at) + typed.slice(at + 1);
    try { silently(editor).deleteRange({ from: at, to: at + 1 }).run(); } catch (e) { failure = e.message; }
    if (editor.state.doc.text === rest) return failure;
    // The whole box may be cleared only when our letter is all it holds.
    if (rest === "") silently(editor).clearContent().run();
    return failure ?? "the typed letter was not removed";
  };

  return new Promise((report) => {
    let done = null; // the box already served on this visit
    let quiet = null; // { box, since }
    let absentSince = null;
    let servedAt = 0; // wall clock: the app drops its hidden process while the Mac sleeps too
    let seenAt = -Infinity;
    const seen = () => { seenAt = performance.now(); };
    window.addEventListener("focus", seen); // no capture: the window's own focus, not an element's
    for (const type of ["pointermove", "pointerdown", "keydown"]) window.addEventListener(type, seen, { capture: true, passive: true });
    // The page drops a hidden process older than staleMs: serve the box again, but only to a person who is there.
    const again = () => Date.now() - servedAt > staleMs && performance.now() - seenAt < RETURN_MS;
    const timer = setInterval(() => {
      let typing = false;
      try {
        if (location.pathname !== "/epitaxy") { done = quiet = absentSince = null; return; }
        const box = document.querySelector('[data-testid="code-prompt-input"]');
        const editor = box?.editor;
        if (!editor || box.dataset.hasAttachments === undefined) {
          absentSince ??= performance.now();
          if (performance.now() - absentSince > ABSENT_MS) report("the page has no box this script knows, nothing is typed");
          quiet = null;
          return;
        }
        absentSince = null;
        if ((box === done && !again()) || document.visibilityState !== "visible" || performance.now() < SETTLE_MS ||
            !box.getClientRects().length || box.dataset.hasAttachments !== "false") { quiet = null; return; }
        if (!usable(editor)) { report("the page's editor changed, nothing is typed"); return; }
        if (!editor.isEditable || !editor.isEmpty || editor.view.composing) { quiet = null; return; }
        if (quiet?.box !== box) quiet = { box, since: performance.now() };
        if (performance.now() - quiet.since < QUIET_MS) return;
        done = box;
        servedAt = Date.now();
        typing = true;
        const failure = typeAndRemove(editor);
        if (failure) { clearInterval(timer); report(failure); }
      } catch (e) {
        if (typing) clearInterval(timer);
        report(String(e?.message ?? e));
      }
    }, 250);
  });
}

// `enabled` is asked at every load, so the switch in accounts.json works without a restart.
function start({ app, log, enabled }) {
  const told = new Set();
  const tell = (why) => {
    if (told.has(why)) return;
    told.add(why);
    log(`new chat pane: ${why}`);
  };
  const inject = async (wc) => {
    try {
      const url = wc.getURL();
      if (!URL.canParse(url) || new URL(url).origin !== ORIGIN || !enabled()) return;
      const failure = await wc.executeJavaScript(`(${pageScript})(${STALE_MS})`);
      if (failure) tell(failure);
    } catch (e) {
      tell(e.message);
    }
  };
  app.on("web-contents-created", (_, wc) => wc.on("dom-ready", () => inject(wc)));
}

exports.start = start;
exports.STALE_MS = STALE_MS;
