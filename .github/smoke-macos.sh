#!/usr/bin/env bash
# Opens a file with the built app the way Finder does, and quits it the way the Dock does.
# It uses this account's real data folder and keychain, so it only runs on a CI machine.
# Usage: .github/smoke-macos.sh <slate.app> <folder for screenshots>
set -euo pipefail
[ -n "${CI:-}" ] || { echo "CI only: this would use your own tabs" >&2; exit 1; }
app=$(cd "$(dirname "$1")" && pwd)/$(basename "$1") # `open -a` takes a full path or a name
shots=$2
mkdir -p "$shots"
data="$HOME/Library/Application Support/dev.mirako.slate"
note="$(mktemp -d)/opened.md"
echo "# opened from Finder" >"$note"

fail() { echo "FAILED: $1" >&2; screencapture -x "$shots/failed.png" || true; exit 1; }
until_true() { # <seconds> <what> <command...>
  local tries=$(($1 * 2)) what=$2; shift 2
  while ! "$@" >/dev/null 2>&1; do ((tries-- > 0)) || fail "$what"; sleep 0.5; done
}
cat >"$shots/../window.swift" <<'S'
import CoreGraphics
import Foundation
let all = CGWindowListCopyWindowInfo([.optionOnScreenOnly], kCGNullWindowID) as? [[String: Any]] ?? []
exit(all.contains { $0[kCGWindowOwnerName as String] as? String == "slate" && $0[kCGWindowLayer as String] as? Int == 0 } ? 0 : 1)
S
swiftc -o "$shots/../window" "$shots/../window.swift"

open -a "$app" "$note"
until_true 30 "no window" "$shots/../window"
until_true 10 "tabs never written" test -s "$data/session.json"
sleep 2
screencapture -x "$shots/macos.png" || echo "no screenshot: this runner does not allow it"
[ "$(head -c 16 "$data/session.json" | tr '\n' ' ')" = "slate-xchacha1 k" ] || fail "session.json is not sealed with a keychain key"
grep -q "opened.md" "$data/grants.json" || fail "the file Finder opened was not granted"
osascript -e 'tell application id "dev.mirako.slate" to quit' || true # "user canceled": slate closes on its own terms
until_true 15 "still running after Quit" bash -c "! pgrep -x slate"
# Whether the last keystrokes are saved isn't checked here: a runner may not send keys to an app.
echo "ok"
