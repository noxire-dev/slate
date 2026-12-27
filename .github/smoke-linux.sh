#!/usr/bin/env bash
# Runs the built binary the way a person would: on a desktop without a keyring, on one with it, and
# then with the same tabs but the keyring gone, which must not touch them. Usage: xvfb-run -a .github/smoke-linux.sh <binary> <folder for screenshots>
set -euo pipefail
# Each round has a session bus of its own; the first one's knows no services to start.
if [ $# = 2 ]; then
  bare=$(mktemp)
  printf '%s' '<busconfig><type>session</type><listen>unix:tmpdir=/tmp</listen><policy context="default"><allow send_destination="*" eavesdrop="true"/><allow eavesdrop="true"/><allow own="*"/></policy></busconfig>' >"$bare"
  dbus-run-session --config-file="$bare" -- bash "$0" "$1" "$2" no-keyring
  export SMOKE_DATA; SMOKE_DATA=$(mktemp -d)
  dbus-run-session -- bash "$0" "$1" "$2" keyring
  exec dbus-run-session --config-file="$bare" -- bash "$0" "$1" "$2" keyring-gone
fi
slate=$(realpath "$1")
shots=$(mkdir -p "$2" && realpath "$2")
export XDG_DATA_HOME HOME
HOME=$(mktemp -d)
export NO_AT_BRIDGE=1
openbox >/dev/null 2>&1 & # something has to pass the close button on
trap 'kill $(jobs -p) 2>/dev/null || true' EXIT

fail() { echo "FAILED: $1" >&2; import -window root "$shots/failed.png" || true; exit 1; }
until_true() { # <seconds> <what> <command...>
  local tries=$(($1 * 5)) what=$2; shift 2
  while ! "$@" >/dev/null 2>&1; do ((tries-- > 0)) || fail "$what"; sleep 0.2; done
}

round() { # <name> <the byte that says where the key is>
  XDG_DATA_HOME=${SMOKE_DATA:-$(mktemp -d)}
  local data=$XDG_DATA_HOME/dev.mirako.slate/session.json note=$HOME/$1.md
  echo "# opened from the command line" >"$note"
  "$slate" "$note" & local pid=$!
  until_true 30 "no window" xdotool search --onlyvisible --name '^slate$'
  until_true 10 "tabs never written" test -s "$data"
  sleep 1
  import -window root "$shots/$1.png"
  [ "$(head -c 16 "$data" | tr '\n' ' ')" = "slate-xchacha1 $2" ] || fail "$1: session.json is not sealed with key source $2"
  grep -q "$note" "$XDG_DATA_HOME/dev.mirako.slate/grants.json" || fail "$1: the file was not granted"
  # A second launch hands over and leaves.
  timeout 10 "$slate" add "$note" || fail "$1: the second launch did not hand over"
  sleep 1
  local before; before=$(stat -c %Y.%y "$data")
  xdotool search --onlyvisible --name '^slate$' windowactivate --sync windowfocus --sync
  xdotool type "typed "
  until_true 5 "$1: typing did not reach the saved tabs" bash -c "[ \"\$(stat -c %Y.%y '$data')\" != '$before' ]"
  sleep 1
  before=$(stat -c %Y.%y "$data")
  # Typed and closed inside the 400 ms slate waits before it saves on its own.
  xdotool type --delay 5 "last words"
  sleep 0.1
  wmctrl -c slate
  until_true 10 "$1: still running after its window closed" bash -c "! kill -0 $pid"
  wait "$pid" || fail "$1: exit code $?"
  [ "$(stat -c %Y.%y "$data")" != "$before" ] || fail "$1: closing did not save"
  echo "ok: $1"
}

keyring_gone() {
  XDG_DATA_HOME=$SMOKE_DATA
  local data=$XDG_DATA_HOME/dev.mirako.slate before files
  before=$(sha256sum "$data/session.json") files=$(ls "$data")
  "$slate" & local pid=$!
  until_true 20 "no dialog about the missing keyring" xdotool search --onlyvisible --name '^slate$'
  sleep 1
  import -window root "$shots/keyring-gone.png"
  wmctrl -c slate # closing the dialog is Quit
  until_true 10 "still running after Quit" bash -c "! kill -0 $pid"
  [ "$(sha256sum "$data/session.json")" = "$before" ] || fail "the sealed tabs were changed"
  [ "$(ls "$data")" = "$files" ] || fail "files appeared or went: $(ls "$data")"
  echo "ok: keyring-gone"
}

case $3 in
  no-keyring) round no-keyring f ;;
  keyring)
    # --unlock takes the password for a new login keyring on stdin.
    printf 'smoke' | gnome-keyring-daemon --unlock --components=secrets >/dev/null
    round keyring k
    ;;
  keyring-gone) keyring_gone ;;
esac
