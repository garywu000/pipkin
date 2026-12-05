#!/bin/bash
# Regenerates every Pipkin icon from design/icon/make-icon.swift:
#   shell/LocalModel.icns (Mac app), windows/Pipkin.ico (Windows app and installer),
#   dist/favicon.png (in-app mark, README, DMG), site/assets/pipkin.png, icon-512.png and og.png (website).
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
DRAW="$ROOT/design/icon/make-icon.swift"
TMP="$(mktemp -d)"; trap 'rm -rf "$TMP"' EXIT

# Mac: the full icon (margin and shadow on the macOS grid) at every iconset size.
ICONSET="$TMP/Pipkin.iconset"; mkdir "$ICONSET"
for spec in 16:icon_16x16 32:icon_16x16@2x 32:icon_32x32 64:icon_32x32@2x 128:icon_128x128 256:icon_128x128@2x \
            256:icon_256x256 512:icon_256x256@2x 512:icon_512x512 1024:icon_512x512@2x; do
  swift "$DRAW" "$ICONSET/${spec#*:}.png" "${spec%%:*}"
done
iconutil -c icns "$ICONSET" -o "$ROOT/shell/LocalModel.icns"

# Flat (edge to edge) for small UI marks, the web and Windows.
swift "$DRAW" "$ROOT/dist/favicon.png" 256 --flat
mkdir -p "$ROOT/site/assets"
cp "$ROOT/dist/favicon.png" "$ROOT/site/assets/pipkin.png"
swift "$DRAW" "$ROOT/site/assets/icon-512.png" 512 --flat
swift "$ROOT/design/icon/make-og.swift" "$ROOT/site/assets/og.png" "$ROOT/site/assets/icon-512.png"
for size in 16 24 32 48 64 128 256; do swift "$DRAW" "$TMP/win-$size.png" "$size" --flat; done
python3 - "$TMP" "$ROOT/windows/Pipkin.ico" <<'PY'
import struct, sys, pathlib
tmp, out = pathlib.Path(sys.argv[1]), sys.argv[2]
sizes = [16, 24, 32, 48, 64, 128, 256]
images = [(tmp / f"win-{s}.png").read_bytes() for s in sizes]
header = struct.pack("<HHH", 0, 1, len(sizes))
offset = 6 + 16 * len(sizes)
entries = b""
for size, data in zip(sizes, images):
    entries += struct.pack("<BBBBHHII", size % 256, size % 256, 0, 0, 1, 32, len(data), offset)
    offset += len(data)
pathlib.Path(out).write_bytes(header + entries + b"".join(images))
PY
echo "Icons written: shell/LocalModel.icns, windows/Pipkin.ico, dist/favicon.png, site/assets/pipkin.png, site/assets/icon-512.png, site/assets/og.png"
