#!/usr/bin/env bash
# Renders background.html to shell/dmg/background.tiff (1x and 2x in one file, for Retina Finder windows).
# Run after editing background.html and commit both; make-dmg.sh uses the committed TIFF (no Chrome needed to release).
set -euo pipefail
cd "$(dirname "$0")"
chrome="/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
tmp=$(mktemp -d)
trap 'rm -rf "${tmp:?}"' EXIT
for scale in 1 2; do
  "$chrome" --headless=new --disable-gpu --hide-scrollbars --force-device-scale-factor=$scale --window-size=660,400 \
    --user-data-dir="$tmp/profile" --screenshot="$tmp/bg@$scale.png" "file://$PWD/background.html" >/dev/null 2>&1
done
sips -s dpiWidth 144 -s dpiHeight 144 "$tmp/bg@2.png" >/dev/null
tiffutil -cathidpicheck "$tmp/bg@1.png" "$tmp/bg@2.png" -out "$PWD/background.tiff" >/dev/null
cp "$tmp/bg@2.png" "$PWD/background-preview.png"
echo "Wrote shell/dmg/background.tiff"
