#!/bin/bash
# (Re)build the patched copy of Claude.app when the official one changed.
# Exit 0 = the copy is current, non-zero = patching failed (copy left as it was).
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
SRC=/Applications/Claude.app
LIVE="$HOME/Applications/Claude Accounts.app"
STATE="${CLAUDE_ACCOUNTS_HOME:-$HOME/.claude-accounts}/state"
if [ -n "${CLAUDE_ACCOUNTS_DST:-}" ]; then
  # Test build: another destination, and its own stamp, so the live copy and its stamp are never touched.
  DST="$CLAUDE_ACCOUNTS_DST"
  case "$DST" in *.app) ;; *) echo "CLAUDE_ACCOUNTS_DST must end in .app"; exit 1 ;; esac
  if [ "$DST" = "$LIVE" ]; then echo "CLAUDE_ACCOUNTS_DST is the live copy; leave it unset to build that one"; exit 1; fi
  STAMP="$DST.built-from"
else
  DST="$LIVE"
  STAMP="$STATE/built-from"
fi
mkdir -p "$STATE" "$(dirname "$DST")"

NODE=$(command -v node || ls "$HOME"/.nvm/versions/node/*/bin/node | tail -1)
ver=$(defaults read "$SRC/Contents/Info" CFBundleVersion)
# The copy is a function of the official app, the patcher, every file bundled into it, this script and where the repo is.
sig="$ver $("$NODE" "$HERE/patch.js" --stamp) $(shasum -a 256 "$HERE/build.sh" | cut -c1-16) $HERE"
if [ -d "$DST" ] && [ "$(cat "$STAMP" 2>/dev/null)" = "$sig" ] && [ "${1:-}" != "--force" ]; then
  exit 0
fi

TMP="${DST%.app}.building.app"   # must end in .app: electron-fuses finds the framework by it
rm -rf "$TMP"
cp -Rc "$SRC" "$TMP"
xattr -cr "$TMP" 2>/dev/null || true
if ! "$NODE" "$HERE/patch.js" "$TMP"; then
  rm -rf "$TMP"; exit 1
fi
# Electron 44 (Claude 4.4212) refuses a repacked app.asar even with a matching plist hash
# ("Failed to get integrity for validatable asar archive"); the copy is ad-hoc signed anyway.
"$NODE" "$HERE/node_modules/@electron/fuses/dist/bin.js" write --app "$TMP" EnableEmbeddedAsarIntegrityValidation=off >/dev/null
# Ad-hoc signing ties the Keychain's "Always Allow" for "Claude Safe Storage" to this one build, so
# every rebuild asks again. A self-signed code-signing identity named below keeps it across rebuilds;
# without one in the keychain the copy is signed ad-hoc.
SIGN_ID="Claude Accounts Local Signing"
if security find-identity -p codesigning | grep -qF "\"$SIGN_ID\""; then
  IDENTITY="$SIGN_ID"
else
  echo "signing ad-hoc: no \"$SIGN_ID\" identity in the keychain (Claude will ask for Claude Safe Storage after each rebuild)"
  IDENTITY="-"
fi
# Hardened runtime (the official app has it; without it DYLD_INSERT_LIBRARIES works against the copy).
# Done inside-out so every helper keeps its own entitlements (the renderer needs JIT): all Mach-O files,
# then the bundles deepest first, then the app. The app drops the entitlements bound to Anthropic's team
# (application-identifier, team identifier, keychain-access-groups, associated-domains since 19.39161) and
# the embedded provisioning profile that vouches for them: AMFI kills a copy that keeps any of them; every item gets disable-library-validation, because library validation compares
# team ids and a copy signed with a local identity has none (the copy dies on launch without it).
PB=/usr/libexec/PlistBuddy
ENTS="$(mktemp -d)"
trap 'rm -rf "$ENTS"' EXIT
resign() { # $1 = path, $2.. = entitlement keys to drop
  local f="$1" ents="$ENTS/e.plist"; shift
  codesign -d --entitlements :- "$f" 2>/dev/null > "$ents" || true
  [ -s "$ents" ] || plutil -create xml1 "$ents"
  local k
  for k in "$@"; do "$PB" -c "Delete :$k" "$ents" 2>/dev/null || true; done
  "$PB" -c "Add :com.apple.security.cs.disable-library-validation bool true" "$ents" 2>/dev/null || true
  codesign --force --options runtime --entitlements "$ents" --sign "$IDENTITY" "$f"
}
rm -f "$TMP/Contents/embedded.provisionprofile"
while IFS= read -r -d '' f; do
  if file -b "$f" | grep -q "^Mach-O"; then resign "$f"; fi
done < <(find "$TMP" -type f -print0)
while IFS= read -r f; do
  resign "$f"
done < <(find "$TMP/Contents" \( -name "*.app" -o -name "*.framework" \) -print | awk '{ print length($0) " " $0 }' | sort -rn | cut -d' ' -f2-)
resign "$TMP" com.apple.application-identifier com.apple.developer.team-identifier keychain-access-groups \
  com.apple.developer.associated-domains
rm -rf "$DST"; mv "$TMP" "$DST"
echo "$sig" > "$STAMP"
echo "built $DST from $ver"
