#!/usr/bin/env bash
# Builds the Native Fusion prototype into dist/Hi0Fusion.app.
#
#   bash apps/mac-shell/fusion-build.sh            # build
#   bash apps/mac-shell/fusion-build.sh --run      # build and launch
#   bash apps/mac-shell/fusion-build.sh --demo     # build, launch, auto-run the flight demo
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "$0")/../.." && pwd)"
PKG_DIR="$ROOT_DIR/apps/mac-shell"
APP_DIR="${HI0_FUSION_APP_OUT_DIR:-$ROOT_DIR/dist/Hi0Fusion.app}"
CONFIG="${HI0_FUSION_CONFIG:-release}"
ENTITLEMENTS="$PKG_DIR/app-entitlements.plist"

if [[ "$APP_DIR" != *.app ]]; then
  echo "Error: HI0_FUSION_APP_OUT_DIR must end with .app (got '$APP_DIR')." >&2
  exit 1
fi

swift build --package-path "$PKG_DIR" -c "$CONFIG" --product Hi0Fusion
BIN_DIR="$(swift build --package-path "$PKG_DIR" -c "$CONFIG" --show-bin-path)"

rm -rf "$APP_DIR"
mkdir -p "$APP_DIR/Contents/MacOS" "$APP_DIR/Contents/Resources"
cp "$BIN_DIR/Hi0Fusion" "$APP_DIR/Contents/MacOS/Hi0Fusion"
if [[ -f "$PKG_DIR/Resources/AppIcon.icns" ]]; then
  cp "$PKG_DIR/Resources/AppIcon.icns" "$APP_DIR/Contents/Resources/AppIcon.icns"
fi

cat > "$APP_DIR/Contents/Info.plist" <<'PLIST'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleExecutable</key><string>Hi0Fusion</string>
  <key>CFBundleIdentifier</key><string>app.hi0.fusion.prototype</string>
  <key>CFBundleName</key><string>Hi0 Fusion</string>
  <key>CFBundleDisplayName</key><string>Hi0 Fusion</string>
  <key>CFBundleIconFile</key><string>AppIcon</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleShortVersionString</key><string>0.1.0</string>
  <key>CFBundleVersion</key><string>1</string>
  <key>LSMinimumSystemVersion</key><string>14.0</string>
  <!-- Starts as a pure capsule; the app switches itself to a regular Dock app
       only while Hi0 windows are on the desktop. -->
  <key>LSUIElement</key><true/>
  <key>NSHighResolutionCapable</key><true/>
  <key>NSSupportsAutomaticGraphicsSwitching</key><true/>
  <key>NSMicrophoneUsageDescription</key><string>Hi0 Fusion uses the microphone for on-device wake-word listening and Live Duplex voice interaction.</string>
  <key>NSSpeechRecognitionUsageDescription</key><string>Hi0 Fusion uses on-device speech recognition to detect your wake word locally without sending audio to the cloud.</string>
  <key>NSAppTransportSecurity</key>
  <dict>
    <key>NSAllowsLocalNetworking</key><true/>
  </dict>
</dict>
</plist>
PLIST

if [[ -f "$ENTITLEMENTS" ]]; then
  codesign --force --sign - --entitlements "$ENTITLEMENTS" "$APP_DIR" >/dev/null 2>&1 || true
else
  codesign --force --sign - "$APP_DIR" >/dev/null 2>&1 || true
fi
echo "Built $APP_DIR"

case "${1:-}" in
  --run) pkill -x Hi0Fusion 2>/dev/null || true; sleep 0.2; open -n "$APP_DIR" --args --debug-hooks ;;
  --demo) pkill -x Hi0Fusion 2>/dev/null || true; sleep 0.2; open -n "$APP_DIR" --args --demo --debug-hooks ;;
esac
