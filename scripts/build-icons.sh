#!/usr/bin/env bash
# Build app icons for DeepSeekDeck from the official DeepSeek whale logo.
# No ImageMagick: python3 (PIL + numpy) renders the whale, sips+iconutil
# assemble the .icns. Requires: python3 with pillow and numpy.
set -euo pipefail
cd "$(dirname "$0")/.."

ASSETS="assets"
PNG="$ASSETS/icon.png"
ICONSET="$ASSETS/icon.iconset"
ICNS="$ASSETS/icon.icns"

# 1) Render icon.png (white squircle + official blue whale) and the
#    monochrome tray template icons directly from assets/whale.svg.
python3 scripts/render-icons.py
echo "rendered $PNG + trayTemplate icons"

# 2) Build the .iconset with all required sizes
rm -rf "$ICONSET"
mkdir -p "$ICONSET"
declare -a specs=(
  "16:icon_16x16.png"
  "32:icon_16x16@2x.png"
  "32:icon_32x32.png"
  "64:icon_32x32@2x.png"
  "128:icon_128x128.png"
  "256:icon_128x128@2x.png"
  "256:icon_256x256.png"
  "512:icon_256x256@2x.png"
  "512:icon_512x512.png"
  "1024:icon_512x512@2x.png"
)
for spec in "${specs[@]}"; do
  size="${spec%%:*}"
  name="${spec##*:}"
  sips -z "$size" "$size" "$PNG" --out "$ICONSET/$name" >/dev/null
done

iconutil -c icns "$ICONSET" -o "$ICNS"
echo "built $ICNS"

rm -rf "$ICONSET"
