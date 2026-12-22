#!/bin/bash
set -euo pipefail

entry=/usr/share/applications/casewright-studio.desktop
desktop-file-validate "$entry"
grep -qx 'Terminal=false' "$entry"
launcher=$(sed -n 's/^Exec=//p' "$entry")
resources=/opt/casewright-studio/Resources
profile=$(mktemp -d)
export HOME="$profile"
export CASEWRIGHT_DB=:memory:
"$launcher" &
studio=$!
cleanup() {
  kill "$studio" 2>/dev/null || true
  rm -rf "$profile"
}
trap cleanup EXIT

# Chromium can remove a temporary window while xdotool walks the X11 tree.
window=$(timeout 45 bash -c '
  until id=$(xdotool search --sync --onlyvisible --limit 1 --name "Casewright Studio") && [[ -n $id ]]; do
    sleep 0.2
  done
  echo "$id"
')
test "$(readlink /proc/$studio/exe)" = "$resources/node"
listeners=$(ss -H -ltnp | awk -v pid="pid=$studio," 'index($0, pid) {print $4}')
if [[ ! $listeners =~ ^127\.0\.0\.1:[0-9]+$ ]]; then
  echo "Expected one IPv4 loopback listener, got $listeners" >&2
  exit 1
fi
export PLAYWRIGHT_BROWSERS_PATH="$resources/browsers"
"$resources/node" desktop/check-workflow.js "http://$listeners" "$HOME"

xdotool windowfocus --sync "$window" key --clearmodifiers ctrl+w
timeout 15 tail --pid="$studio" -f /dev/null
wait "$studio"
trap - EXIT
rm -rf "$profile"
