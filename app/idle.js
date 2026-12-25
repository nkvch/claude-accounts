// Normal (not scheduled) Code sessions get the app's idle pause after 30 minutes when the server flag
// gives no timeout of its own; a session with Remote Control on is never paused. See patch.js.
const IDLE_MS = 30 * 60 * 1000;

// The app may keep the default-timeout function and the session config in different chunks (19.39161) or in one
// (19.56994), so the patch is two functions, each applied to the chunk that holds its part (patch.js step 2b).
function patchIdleDefault(src, once) {
  // The default-timeout function: the server flag's "not a positive number" branch returns 0 (no timer).
  // Make it 30 min for a session that is not marked `remote`; a positive server value is left as it is.
  return once(src, /(function [\w$]+\(([\w$]+)\)\{(?:if\(\2\.(?:unused|unattended)\)(?:\{[^{}]*\}|return [\w$]+;)){2}let ([\w$]+)=(?:[\w$]+\.)?[\w$]+\("\d+",null\);return typeof \3!="number"\|\|Number\.isNaN\(\3\)\|\|\3<=0\?)0(:)/,
    (m, head, e, n, colon) => `${head}(${e}.remote?0:${IDLE_MS})${colon}`, "idle timeout default");
}

function patchIdleConfig(src, once) {
  // The config's idleTimeoutMs: tell the default-timeout function whether the live session has Remote
  // Control on (or is switching it on). `held` is the session already looked up there.
  return once(src, /(idleTimeoutMs:([\w$]+)=>\{let ([\w$]+)=\2===void 0\?void 0:[\w$]+\.held\(\2\),([\w$]+)=[^{}]*?;return[^{}]*?\{unattended:[^{}]*?unused:\4)(,startsOnIntent:|\}\))/,
    (m, head, r, held, unused, tail) => `${head},remote:${held}?.remoteControlEnabled===!0||${held}?.remoteControlConnecting===!0${tail}`, "idle remote control");
}

// Every change of a session's Remote Control state ends in the session manager's emitSessionUpdated.
// There, on a change of "RC on or connecting": on -> cancel the session's idle timer (the timeout
// function above would now say 0 anyway, but an already armed timer is not re-read); off -> arm it
// again by the app's own startIdleTimeout, unless the session is running or its tab is on screen
// (the app arms those later itself: turn complete, tab hidden).
function patchIdleRemoteChange(src, once) {
  return once(src, /emitSessionUpdated\(([\w$]+)\)\{(this\.sessionUpdates\.announce\(\1\))\}/,
    (m, e, announce) => `emitSessionUpdated(${e}){let $w=this.warmLifecycle?.getState(${e}.sessionId);if($w){let $n=${e}.remoteControlEnabled===!0||${e}.remoteControlConnecting===!0;if($n!==($w.remoteControl===!0)){$w.remoteControl=$n;$n?this.warmLifecycle.clearIdleTimeout(${e}.sessionId,{silent:!0}):!${e}.isRunning&&!($w.visibilityKnown&&$w.isTabVisible)&&this.warmLifecycle.startIdleTimeout(${e}.sessionId)}}${announce}}`,
    "idle remote control change");
}

exports.patchIdleDefault = patchIdleDefault;
exports.patchIdleConfig = patchIdleConfig;
exports.patchIdleRemoteChange = patchIdleRemoteChange;
exports.IDLE_MS = IDLE_MS;
