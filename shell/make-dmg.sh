#!/bin/bash
# Builds Pipkin-macos-arm64.dmg: the app next to an Applications shortcut in a laid-out Finder window, ready to drag and drop.
# Usage: sh shell/make-dmg.sh <path/to/Pipkin.app> <out/Pipkin-macos-arm64.dmg>
#   NO_FINDER_LAYOUT=1 skips the Finder window layout (no GUI session needed, e.g. CI): a plain window instead.
# The app is copied as built (already signed by package.sh); the image itself is not signed.
set -euo pipefail
APP="${1:?usage: make-dmg.sh <Pipkin.app> <out.dmg>}"
OUT="${2:?usage: make-dmg.sh <Pipkin.app> <out.dmg>}"
HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$HERE/.." && pwd)"
[[ -d "$APP" && "$APP" == *.app ]] || { echo "make-dmg.sh: $APP is not an .app bundle" >&2; exit 2; }
/usr/bin/codesign --verify --deep --strict "$APP"

STAGE="$(mktemp -d)"; MNT="$(mktemp -d)"; RW="$(mktemp -u).rw.dmg"
cleanup() {
  # Never delete through a volume that is still attached.
  if mount | grep -q " on $MNT "; then hdiutil detach -quiet "$MNT" || hdiutil detach -quiet -force "$MNT" || true; fi
  if mount | grep -q " on $MNT "; then
    echo "make-dmg.sh: $MNT is still attached (image $RW); detach it with: hdiutil detach -force \"$MNT\"" >&2
    rm -rf "$STAGE"
  else
    rm -rf "$MNT" "$STAGE" "$RW"
  fi
}
trap cleanup EXIT
ditto "$APP" "$STAGE/Pipkin.app"
ln -s /Applications "$STAGE/Applications"
mkdir -p "$(dirname "$OUT")"
rm -f "$OUT"

if [[ "${NO_FINDER_LAYOUT:-0}" == 1 ]]; then
  hdiutil create -quiet -volname "Pipkin" -srcfolder "$STAGE" -fs HFS+ -format ULFO -ov "$OUT"
else
  # The window backdrop, drawn at 1x and 2x and joined so Retina screens get the sharp one.
  mkdir "$STAGE/.background"
  swift "$HERE/dmg-background.swift" "$STAGE/bg1.png" 1 "$ROOT/dist/favicon.png"
  swift "$HERE/dmg-background.swift" "$STAGE/bg2.png" 2 "$ROOT/dist/favicon.png"
  tiffutil -cathidpicheck "$STAGE/bg1.png" "$STAGE/bg2.png" -out "$STAGE/.background/background.tiff" >/dev/null
  rm "$STAGE/bg1.png" "$STAGE/bg2.png"
  hdiutil create -quiet -volname "Pipkin" -srcfolder "$STAGE" -fs HFS+ -format UDRW -ov "$RW"
  hdiutil attach -quiet -noautoopen -mountpoint "$MNT" "$RW"
  touch "$MNT/.metadata_never_index"   # keeps Spotlight from holding the volume open at detach
  # Finder lays out the window and saves it in the volume's .DS_Store. Positions match dmg-background.swift.
  osascript <<OSA
tell application "Finder"
  set d to (POSIX file "$MNT" as alias)
  open d
  set w to container window of d
  set current view of w to icon view
  set toolbar visible of w to false
  set statusbar visible of w to false
  set bounds of w to {200, 120, 840, 548}
  set o to icon view options of w
  set arrangement of o to not arranged
  set icon size of o to 112
  set text size of o to 13
  set background picture of o to file ".background:background.tiff" of d
  set position of item "Pipkin.app" of d to {170, 220}
  set position of item "Applications" of d to {470, 220}
  update d without registering applications
  delay 1
  close w
end tell
OSA
  sync
  rm -rf "$MNT/.fseventsd"
  for attempt in 1 2 3 4; do hdiutil detach -quiet "$MNT" && break; sleep 2; done
  if mount | grep -q " on $MNT "; then hdiutil detach -quiet -force "$MNT"; fi
  hdiutil convert -quiet "$RW" -format ULFO -o "$OUT"
fi
hdiutil verify -quiet "$OUT"
echo "$OUT ($(du -h "$OUT" | cut -f1))"
shasum -a 256 "$OUT"
