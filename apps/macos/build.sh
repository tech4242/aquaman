#!/usr/bin/env bash
# Builds Aquaman.app into apps/macos/build.
#
#   ./build.sh                 for this Mac, signed ad hoc; runs the `aquaman` of this checkout
#   ./build.sh --release       for both kinds of Mac; runs the installed `aquaman`. Set
#                              SIGN_IDENTITY to a Developer ID to sign it for other Macs.
set -euo pipefail
cd "$(dirname "$0")"
VERSION="$(sed -n 's/^  "version": "\(.*\)",$/\1/p' ../../package.json)"
APP=build/Aquaman.app
COMMAND=""
FLAGS=(-c release)
if [ "${1:-}" = "--release" ]; then
  FLAGS+=(--arch arm64 --arch x86_64)
else
  TOOL="$(cd ../.. && pwd)/packages/proxy/dist/cli/index.js"
  [ -x "$TOOL" ] || { echo "run first, in the repository: npm run build"; exit 1; }
  COMMAND="<key>AquamanCommand</key><string>$TOOL</string>"
fi
swift build "${FLAGS[@]}" --product Aquaman
BIN="$(swift build "${FLAGS[@]}" --show-bin-path)/Aquaman"
rm -rf build
mkdir -p "$APP/Contents/MacOS" "$APP/Contents/Resources"
cp "$BIN" "$APP/Contents/MacOS/Aquaman"
grep -o '"[.olswk]\{12\}"' Sources/AquamanKit/Mascot.swift | tr -d '"' > build/mascot.txt
swift icon.swift build/Aquaman.iconset build/mascot.txt
iconutil -c icns -o "$APP/Contents/Resources/Aquaman.icns" build/Aquaman.iconset
cat > "$APP/Contents/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>CFBundleIdentifier</key><string>sh.aquaman.app</string>
<key>CFBundleName</key><string>Aquaman</string>
<key>CFBundleExecutable</key><string>Aquaman</string>
<key>CFBundleIconFile</key><string>Aquaman</string>
<key>CFBundlePackageType</key><string>APPL</string>
<key>CFBundleShortVersionString</key><string>$VERSION</string>
<key>CFBundleVersion</key><string>$VERSION</string>
<key>LSMinimumSystemVersion</key><string>14.0</string>
<key>LSUIElement</key><true/>
<key>NSDesktopFolderUsageDescription</key><string>To look for API keys in your projects there.</string>
<key>NSDocumentsFolderUsageDescription</key><string>To look for API keys in your projects there.</string>
<key>NSDownloadsFolderUsageDescription</key><string>To look for API keys in your projects there.</string>
$COMMAND
</dict></plist>
PLIST
plutil -lint "$APP/Contents/Info.plist" >/dev/null
if [ -n "${SIGN_IDENTITY:-}" ]; then
  codesign --force --options runtime --timestamp --sign "$SIGN_IDENTITY" "$APP"
else
  codesign --force --sign - "$APP" 2>/dev/null
fi
codesign --verify --strict "$APP"
echo "built $APP ($VERSION)"
