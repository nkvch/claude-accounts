// Runs hook.js from the folder in argv[2] as the app's main process would (a stand-in Electron, timers run by hand)
// and prints what happened as JSON. CLAUDE_ACCOUNTS_HOME is the caller's.
const Module = require("module");
const path = require("path");

const missing = []; // own files that could not be required, also the ones whose error the hook swallows
const pageHandlers = [];
const electron = {
  app: {
    isReady: () => true,
    whenReady: async () => {},
    on: (event, fn) => { if (event === "web-contents-created") pageHandlers.push(fn); },
  },
  safeStorage: { isEncryptionAvailable: () => true },
  webContents: { getAllWebContents: () => [] },
  dialog: {},
};
const load = Module._load;
Module._load = function (request, ...rest) {
  if (request === "electron") return electron;
  try { return load.call(this, request, ...rest); } catch (e) {
    if (request.startsWith(".")) missing.push(request);
    throw e;
  }
};

const intervals = [];
global.setTimeout = () => ({ unref() {} });
global.setInterval = (fn) => { intervals.push(fn); return { unref() {} }; };
const settle = () => new Promise(setImmediate);
const tick = async () => { for (const fn of intervals) fn(); await settle(); };

(async () => {
  process.type = "browser";
  require(path.join(process.argv[2], "hook.js"));
  await settle();
  await tick(); // the app's session manager is not there yet
  let reclaimed = 0;
  const manager = {
    sessions: new Map(),
    reclaimPrewarmSlots: async () => { reclaimed++; },
    cliGovernor: {
      acquireSlot() {}, effective() {}, memoryIsCritical: () => false, passesIdleGuard() {},
      cfg: { cap: () => 1, peekLruIdleVictim() {}, evictVictim() {} },
    },
  };
  globalThis.__ccManager = manager;
  await tick();
  await manager.reclaimPrewarmSlots(); // with room installed another start no longer takes the hidden process
  globalThis.__ccAcct("local_abcd", __dirname, {}, { hiddenPrewarm: true, options: {} });
  let pageScripts = 0;
  const page = {
    getURL: () => "https://claude.ai/epitaxy",
    executeJavaScript: async () => { pageScripts++; },
    on: (event, fn) => { if (event === "dom-ready") fn(); },
  };
  for (const fn of pageHandlers) fn({}, page);
  await settle();
  process.stdout.write(JSON.stringify({ missing, roomInstalled: reclaimed === 0, pageScripts }), () => process.exit(0));
})().catch((e) => { console.error(e); process.exit(1); });
