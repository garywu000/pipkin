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
mkdir -p "$(dirname "$OUT")"
# Build beside the output and move it into place only once every check has passed, so a failed build never sits at $OUT.
WORK="$(dirname "$OUT")/.building-$$-$(basename "$OUT")"
detach() { hdiutil detach -quiet "$MNT" || hdiutil detach -quiet -force "$MNT"; }
cleanup() {
  # Never delete through a volume that is still attached.
  if mount | grep -q " on $MNT "; then detach || { echo "make-dmg.sh: could not detach $MNT; left it and $STAGE in place" >&2; return; }; fi
  rm -rf "${STAGE:?}"
  rm -f "$WORK"
  rmdir "$MNT" 2>/dev/null || true
}
trap cleanup EXIT
# The bundle keeps its fixed name: the updater and the install guide look for Pipkin.app.
ditto "$APP" "$STAGE/Pipkin.app"

# dmgbuild is installed once into a local venv under build/ (ignored by git), pinned to the version this layout was
# checked with. It only ever writes inside the new image it creates and mounts itself (it tidies that image's .Trashes).
DMGBUILD_VERSION="2.0.0"
VENV="$ROOT/build/release-tools/venv"
if [[ "$("$VENV/bin/python" -m pip show dmgbuild 2>/dev/null | sed -n 's/^Version: //p')" != "$DMGBUILD_VERSION" ]]; then
  [[ -x "$VENV/bin/python" ]] || python3 -m venv "$VENV"
  "$VENV/bin/python" -m pip install --quiet "dmgbuild==$DMGBUILD_VERSION"
fi
"$VENV/bin/dmgbuild" -s "$HERE/dmg/settings.py" -D app="$STAGE/Pipkin.app" \
  -D background="$HERE/dmg/background.tiff" "Pipkin" "$WORK" >/dev/null

# The app inside must still pass strict verification (a stray FinderInfo attribute would break it).
hdiutil attach -quiet -nobrowse -readonly -noautoopen -mountpoint "$MNT" "$WORK"
status=0
/usr/bin/codesign --verify --deep --strict "$MNT/Pipkin.app" || status=$?
if [[ ! -L "$MNT/Applications" ]]; then echo "make-dmg.sh: the Applications shortcut is missing" >&2; status=1; fi
detach || { echo "make-dmg.sh: could not detach the image at $MNT" >&2; exit 1; }
[[ $status -eq 0 ]] || { echo "make-dmg.sh: the image failed its checks" >&2; exit 1; }
hdiutil verify -quiet "$WORK"
mv -f "$WORK" "$OUT"
echo "$OUT ($(du -h "$OUT" | cut -f1))"
shasum -a 256 "$OUT"
