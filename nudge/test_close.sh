#!/usr/bin/env bash
# claude-nudge --close against the real claude_nudge.lua: a fake `hs` loads it with a
# stubbed Hammerspoon API, raises the card `k1`, then runs the CLI's Lua. Needs `lua`.
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
TMP=$(mktemp -d); trap 'rm -rf "$TMP"' EXIT

cat > "$TMP/harness.lua" <<'LUA'
local lua_dir, code, quiet = arg[1], arg[2], arg[3] == "1"
local noop = function() end
local function canvas()
    local c, f = {}, { x = 0, y = 0, w = 380, h = 100 }
    for _, m in ipairs({ "level", "behavior", "show", "delete", "mouseCallback", "canvasMouseEvents", "clickActivating" }) do c[m] = noop end
    c.frame = function(_, v) if v then f = v end return f end
    return c
end
hs = {
    canvas = { new = canvas, windowLevels = {}, windowBehaviors = {} },
    screen = { mainScreen = function() return { frame = function() return { x = 0, y = 0, w = 1000, h = 800 } end } end },
    timer = { doEvery = function() return { stop = noop } end, secondsSinceEpoch = os.time },
    hotkey = { bind = function() return { delete = noop } end },
    fs = { attributes = noop },
    alert = { show = noop },
}
print = noop
dofile(lua_dir .. "/claude_nudge.lua")
if quiet then claudeNudgeSetQuiet(true) end
claudeNudge("T", "B", "", "", "k1")
local result = load(code)()
io.write(tostring(result), "\n", claudeNudgeState("k1"))
LUA
mkdir "$TMP/bin"
cat > "$TMP/bin/hs" <<SH
#!/bin/sh
out=\$(lua "$TMP/harness.lua" "$HERE" "\$2" "\${QUIET:-0}") || exit 1
echo "\$out" | tail -n 1 > "$TMP/after"
echo "\$out" | head -n 1
SH
chmod +x "$TMP/bin/hs"

fails=0
close() {  # close NAME KEY WANT_EXIT WANT_K1_STATE
  local rc=0; PATH="$TMP/bin:$PATH" "$HERE/claude-nudge" --close "$2" 2>"$TMP/err" || rc=$?
  local after; after=$(cat "$TMP/after")
  if [ "$rc" = "$3" ] && [ "$after" = "$4" ] && { [ "$3" = 0 ] || grep -qF -- "$2" "$TMP/err"; }; then echo "ok   $1"
  else echo "FAIL $1 (exit $rc, k1 $after, stderr: $(cat "$TMP/err"))"; fails=$((fails + 1)); fi
}
close "a shown card is taken down"  k1     0 gone
QUIET=1 close "a queued card is taken down" k1 0 gone
close "an unknown key fails and leaves other cards" nobody 1 open

[ "$fails" = 0 ] && echo "all passed" || { echo "$fails failed"; exit 1; }
