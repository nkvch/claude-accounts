#!/usr/bin/env bash
# claude-nudge splices agent-written text into Lua code that Hammerspoon runs.
# Check that every input comes back byte for byte as a string argument and
# never escapes the literal. Needs `lua` (brew install lua).
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
TMP=$(mktemp -d); trap 'rm -rf "$TMP"' EXIT

# A fake `hs` that saves the Lua it was asked to run.
mkdir "$TMP/bin"
printf '#!/bin/sh\nprintf "%%s" "$2" > "%s/call.lua"\n' "$TMP" > "$TMP/bin/hs"
chmod +x "$TMP/bin/hs"

fails=0
check() {  # check NAME TITLE BODY SESSION_ENV EXPECTED_SESSION [KEY [--key placement]]
  printf '%s' "$2" > "$TMP/title"; printf '%s' "$3" > "$TMP/body"; printf '%s' "$5" > "$TMP/session"
  rm -f "$TMP/key"; [ -z "${6:-}" ] || printf '%s' "$6" > "$TMP/key"
  local args=("$2" "$3")
  case "${7:-after}" in
    after) [ -z "${6:-}" ] || args+=(--key "$6") ;;
    before) [ -z "${6:-}" ] || args=(--key "$6" "${args[@]}") ;;
    equals) [ -z "${6:-}" ] || args+=("--key=$6") ;;
  esac
  PATH="$TMP/bin:$PATH" CLAUDE_CODE_HOST_SESSION_ID="$4" "$HERE/claude-nudge" "${args[@]}"
  if lua - "$TMP" <<'LUA'
local dir = arg[1]
local function slurp(n) local f = assert(io.open(dir .. "/" .. n, "rb")); local s = f:read("a"); f:close(); return s end
pwned = false
os.execute = function() pwned = true end
local got
function claudeNudge(...) got = table.pack(...) end
assert(load(slurp("call.lua")))()
assert(not pwned, "code ran")
assert(got, "claudeNudge not called")
assert(got[1] == slurp("title"), "title differs")
assert(got[2] == slurp("body"), "body differs")
assert(got[3] == slurp("session"), "session differs")
local kf = io.open(dir .. "/key", "rb")
if kf then
  local key = kf:read("a"); kf:close()
  assert(got.n == 5, "key call must have five arguments, got " .. got.n)
  assert(got[4] == "", "the action slot must be empty")
  assert(got[5] == key, "key differs")
else
  assert(got.n == 3, "without --key the call keeps its three arguments, got " .. got.n)
end
LUA
  then echo "ok   $1"; else echo "FAIL $1"; fails=$((fails + 1)); fi
}

SID=local_0123abcd-4567-89ef-0123-456789abcdef
check "plain"            "Title" "Body" "$SID" "$SID"
check "quotes"           'a"b' '"quoted"' "$SID" "$SID"
check "backslashes"      'back\slash' 'lone \ and literal \n' "$SID" "$SID"
check "newline in body"  "T" $'line one\nline two' "$SID" "$SID"
check "CR and tab"       $'a\rb' $'c\td' "$SID" "$SID"
check "backslash+quote"  $'\\\n"' '\"' "$SID" "$SID"
check "empty body"       "T" "" "$SID" "$SID"
check "cyrillic"         "Тест" "Залогинься в mBank" "$SID" "$SID"
check "injection"        '"); os.execute("x"); ("' '\"); os.execute("x"); --' "$SID" "$SID"
check "bad session id"   "T" "B" 'local_x"); os.execute("x' ""
check "no session"       "T" "B" "" ""
check "key"              "T" "B" "$SID" "$SID" "call-123"
check "key before text"  "T" "B" "$SID" "$SID" "call-123" before
check "key=value"        "T" "B" "$SID" "$SID" "call-123" equals
check "key quotes"       "T" "B" "$SID" "$SID" 'k"1\2' after
check "key injection"    "T" "B" "$SID" "$SID" '"); os.execute("x"); ("' after
check "key newline"      "T" "B" "$SID" "$SID" $'k\n1' after
check "key no session"   "T" "B" "" "" "call-9"

# After `--`, everything is text, even a title or body that looks like the flag.
dd() {  # dd NAME TITLE BODY
  printf '%s' "$2" > "$TMP/title"; printf '%s' "$3" > "$TMP/body"; printf '%s' "$SID" > "$TMP/session"; rm -f "$TMP/key"
  PATH="$TMP/bin:$PATH" CLAUDE_CODE_HOST_SESSION_ID="$SID" "$HERE/claude-nudge" -- "$2" "$3" && lua - "$TMP" <<'LUA'
local dir = arg[1]
local function slurp(n) local f = assert(io.open(dir .. "/" .. n, "rb")); local s = f:read("a"); f:close(); return s end
local got
function claudeNudge(...) got = table.pack(...) end
assert(load(slurp("call.lua")))()
assert(got.n == 3 and got[1] == slurp("title") and got[2] == slurp("body"))
LUA
  if [ $? = 0 ]; then echo "ok   $1"; else echo "FAIL $1"; fails=$((fails + 1)); fi
}
dd "-- then --key title"  "--key" "body"
dd "-- then --key= body"  "Title" "--key=x"

# Options arrive as a Lua table of the exact strings, in order, without ever being code.
opt() {  # opt NAME EXPECTED_COUNT OPTION...
  local name="$1" count="$2"; shift 2
  local args=(T B --key k1) o
  for o in "$@"; do args+=(--option "$o"); done
  printf '%s\0' "$@" > "$TMP/options"
  PATH="$TMP/bin:$PATH" CLAUDE_CODE_HOST_SESSION_ID="$SID" "$HERE/claude-nudge" "${args[@]}"
  if lua - "$TMP" "$count" <<'LUA'
local dir, count = arg[1], tonumber(arg[2])
local function slurp(n) local f = assert(io.open(dir .. "/" .. n, "rb")); local s = f:read("a"); f:close(); return s end
pwned = false
os.execute = function() pwned = true end
local got
function claudeNudge(...) got = table.pack(...) end
assert(load(slurp("call.lua")))()
assert(not pwned, "code ran")
assert(got.n == 6 and got[5] == "k1", "options call has six arguments, got " .. got.n)
local want = {}
for o in slurp("options"):gmatch("([^\0]*)\0") do want[#want + 1] = o end
assert(#want == count and #got[6] == count, "option count")
for i, o in ipairs(want) do assert(got[6][i] == o, "option " .. i .. " differs") end
LUA
  then echo "ok   $name"; else echo "FAIL $name"; fails=$((fails + 1)); fi
}
opt "options"           2 "Да, вносить" "Нет"
opt "options quotes"    2 'a"b' 'back\slash and \n'
opt "options injection" 1 '"}); os.execute("x"); ({"'
opt "options newline"   1 $'one\ntwo'
opt "four options"      4 a b c d

printf '%s' 0 > "$TMP/options"
if PATH="$TMP/bin:$PATH" "$HERE/claude-nudge" T B --option 1 --option 2 --option 3 --option 4 --option 5 2>/dev/null; then
  echo "FAIL five options refused"; fails=$((fails + 1)); else echo "ok   five options refused"; fi

# Without options the call keeps its old shape (the earlier checks above); options without --key still reach Lua.
PATH="$TMP/bin:$PATH" "$HERE/claude-nudge" T B --option x
if lua - "$TMP" <<'LUA'
local f = assert(io.open(arg[1] .. "/call.lua", "rb")); local src = f:read("a"); f:close()
local got
function claudeNudge(...) got = table.pack(...) end
assert(load(src))()
assert(got.n == 6 and got[5] == "" and got[6][1] == "x")
LUA
then echo "ok   options without key"; else echo "FAIL options without key"; fails=$((fails + 1)); fi

# Without Hammerspoon the command says so and fails; it does not die with a bare "command not found".
# A copy of the script looks for the app under a name that is not there, and PATH has no hs.
mkdir "$TMP/nohs" "$TMP/nohs/tools"
for t in sed awk ls head; do ln -s "/usr/bin/$t" "$TMP/nohs/tools/$t"; done
sed 's#Applications/Hammerspoon.app#Applications/NoSuch.app#g' "$HERE/claude-nudge" > "$TMP/nohs/claude-nudge"
set +e
NOHS_OUT=$(PATH="$TMP/nohs/tools" HOME="$TMP/nohs" /bin/bash "$TMP/nohs/claude-nudge" T B 2>&1)
NOHS_RC=$?
set -e
if [ "$NOHS_RC" != 0 ] && [ "$NOHS_RC" != 127 ] && [ -n "$NOHS_OUT" ]; then echo "ok   no hs: clear failure"; else echo "FAIL no hs: clear failure (rc=$NOHS_RC)"; fails=$((fails + 1)); fi

[ "$fails" = 0 ] && echo "all passed" || { echo "$fails failed"; exit 1; }
