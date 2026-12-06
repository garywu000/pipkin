#!/bin/bash
# Builds Pipkin-macos-arm64.dmg: the app next to an Applications shortcut in a laid-out window, ready to drag and drop.
# Usage: sh shell/make-dmg.sh <path/to/Pipkin.app> <out/Pipkin-macos-arm64.dmg>
# dmgbuild (as Notch Island and Sonarc do) writes the window layout, icon spots and backdrop straight into the image's
# .DS_Store: no Finder automation, so it works headless (CI too) and gives the same window every time. The backdrop is
# the committed shell/dmg/background.tiff (edit background.html, then run shell/dmg/render-background.sh).
# The app is copied as built (already signed by package.sh); the image itself is not signed.
set -euo pipefail
APP="${1:?usage: make-dmg.sh <Pipkin.app> <out.dmg>}"
OUT="${2:?usage: make-dmg.sh <Pipkin.app> <out.dmg>}"
HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$HERE/.." && pwd)"
[[ -d "$APP" && "$APP" == *.app ]] || { echo "make-dmg.sh: $APP is not an .app bundle" >&2; exit 2; }
/usr/bin/codesign --verify --deep --strict "$APP"

STAGE="$(mktemp -d)"; MNT="$(mktemp -d)"
cleanup() {
  # Never delete through a volume that is still attached.
  if mount | grep -q " on $MNT "; then hdiutil detach -quiet "$MNT" || hdiutil detach -quiet -force "$MNT" || true; fi
  rm -rf "${STAGE:?}"
  rmdir "$MNT" 2>/dev/null || true
}
trap cleanup EXIT
# The bundle keeps its fixed name: the updater and the install guide look for Pipkin.app.
ditto "$APP" "$STAGE/Pipkin.app"
mkdir -p "$(dirname "$OUT")"
rm -f "$OUT"

# dmgbuild is installed once into a local venv under build/ (ignored by git).
VENV="$ROOT/build/release-tools/venv"
if [[ ! -x "$VENV/bin/dmgbuild" ]]; then
  python3 -m venv "$VENV"
  "$VENV/bin/python" -m pip install --quiet dmgbuild
fi
"$VENV/bin/dmgbuild" -s "$HERE/dmg/settings.py" -D app="$STAGE/Pipkin.app" \
  -D background="$HERE/dmg/background.tiff" "Pipkin" "$OUT" >/dev/null

# The app inside must still pass strict verification (a stray FinderInfo attribute would break it).
hdiutil attach -quiet -nobrowse -readonly -noautoopen -mountpoint "$MNT" "$OUT"
status=0
/usr/bin/codesign --verify --deep --strict "$MNT/Pipkin.app" || status=$?
if [[ ! -L "$MNT/Applications" ]]; then echo "make-dmg.sh: the Applications shortcut is missing" >&2; status=1; fi
hdiutil detach -quiet "$MNT" || hdiutil detach -quiet -force "$MNT" || true
[[ $status -eq 0 ]] || { echo "make-dmg.sh: the image failed its checks" >&2; exit 1; }
hdiutil verify -quiet "$OUT"
echo "$OUT ($(du -h "$OUT" | cut -f1))"
shasum -a 256 "$OUT"
