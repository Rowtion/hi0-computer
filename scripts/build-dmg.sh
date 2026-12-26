#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
APP_DIR="${HI0_APP_DIR:-$ROOT_DIR/dist/Hi0.app}"
VERSION="${HI0_VERSION:-$(node -p 'JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8")).version' "$ROOT_DIR/package.json")}"
DMG_NAME="${HI0_DMG_NAME:-Hi0-${VERSION}.dmg}"
DMG_OUT="$ROOT_DIR/dist/$DMG_NAME"
VOLUME_NAME="${HI0_VOLUME_NAME:-Hi0 Computer}"
BG_SVG="$ROOT_DIR/assets/dmg/dmg-background.svg"
VOLUME_ICON="$ROOT_DIR/apps/mac-shell/Resources/AppIcon.icns"

read_bundle_version() {
  local plist="$1/Contents/Info.plist"
  [[ -f "$plist" ]] || return 0
  if [[ -x /usr/libexec/PlistBuddy ]]; then
    /usr/libexec/PlistBuddy -c "Print :CFBundleShortVersionString" "$plist" 2>/dev/null || true
  else
    python3 -c 'import plistlib,sys; print(plistlib.load(open(sys.argv[1],"rb")).get("CFBundleShortVersionString",""))' "$plist" 2>/dev/null || true
  fi
}

BUNDLED_VERSION="$(read_bundle_version "$APP_DIR")"
if [[ "${HI0_SKIP_APP_BUILD:-0}" != "1" ]]; then
  echo "Building workspace packages and self-contained Hi0.app (target='$VERSION')..."
  pnpm --dir "$ROOT_DIR" build
  HI0_VERSION="$VERSION" HI0_BUNDLE_RUNTIME=1 bash "$ROOT_DIR/apps/mac-shell/build.sh"
  BUNDLED_VERSION="$(read_bundle_version "$APP_DIR")"
fi

if [[ ! -d "$APP_DIR" ]]; then
  echo "Error: $APP_DIR not found. Run HI0_BUNDLE_RUNTIME=1 bash apps/mac-shell/build.sh first." >&2
  exit 1
fi

if [[ "$BUNDLED_VERSION" != "$VERSION" ]]; then
  echo "Error: $APP_DIR CFBundleShortVersionString is '${BUNDLED_VERSION:-missing}', expected '$VERSION'. Rebuild Hi0.app before packing $DMG_NAME." >&2
  exit 1
fi

WORK_DIR="$(mktemp -d "${TMPDIR:-/tmp}/hi0-dmg.XXXXXX")"
MOUNT_DIR=""
DEV_DISK=""

cleanup() {
  if [[ -n "$DEV_DISK" ]]; then
    hdiutil detach "$DEV_DISK" -force >/dev/null 2>&1 || true
  elif [[ -n "$MOUNT_DIR" && -d "$MOUNT_DIR" ]]; then
    hdiutil detach "$MOUNT_DIR" -force >/dev/null 2>&1 || true
  fi
  rm -rf "$WORK_DIR"
}
trap cleanup EXIT

STAGE_DIR="$WORK_DIR/stage"
mkdir -p "$STAGE_DIR/.background"

echo "Staging Hi0.app and Applications link..."
cp -R "$APP_DIR" "$STAGE_DIR/Hi0.app"
ln -s /Applications "$STAGE_DIR/Applications"

# Render multi-resolution Retina TIFF background (660x400 @1x + 1320x800 @2x)
if [[ -f "$BG_SVG" ]]; then
  if command -v rsvg-convert >/dev/null 2>&1; then
    rsvg-convert -w 660 -h 400 "$BG_SVG" -o "$WORK_DIR/bg@1x.png"
    rsvg-convert -w 1320 -h 800 "$BG_SVG" -o "$WORK_DIR/bg@2x.png"
    tiffutil -cathidpicheck "$WORK_DIR/bg@1x.png" "$WORK_DIR/bg@2x.png" -out "$STAGE_DIR/.background/bg.tiff" >/dev/null 2>&1
  elif command -v magick >/dev/null 2>&1; then
    magick -density 144 "$BG_SVG" -resize 660x400 "$WORK_DIR/bg@1x.png"
    magick -density 288 "$BG_SVG" -resize 1320x800 "$WORK_DIR/bg@2x.png"
    tiffutil -cathidpicheck "$WORK_DIR/bg@1x.png" "$WORK_DIR/bg@2x.png" -out "$STAGE_DIR/.background/bg.tiff" >/dev/null 2>&1
  fi
fi

# Custom mounted disk icon
if [[ -f "$VOLUME_ICON" ]]; then
  cp "$VOLUME_ICON" "$STAGE_DIR/.VolumeIcon.icns"
fi

# Compute generous RW image size (staged bytes + 64 MB headroom)
STAGED_KB="$(du -sk "$STAGE_DIR" | awk '{print $1}')"
DMG_SIZE_MB="$(( (STAGED_KB / 1024) + 80 ))"
RW_DMG="$WORK_DIR/Hi0-rw.dmg"

echo "Creating read-write DMG (${DMG_SIZE_MB} MB)..."
hdiutil create \
  -srcfolder "$STAGE_DIR" \
  -volname "$VOLUME_NAME" \
  -fs HFS+ \
  -fsargs "-c c=64,a=16,e=16" \
  -format UDRW \
  -size "${DMG_SIZE_MB}m" \
  "$RW_DMG" >/dev/null

# Attach RW DMG so Finder can persist window geometry, icon positions, and Retina background into .DS_Store
ATTACH_OUT="$(hdiutil attach -readwrite -noverify -noautoopen "$RW_DMG")"
DEV_DISK="$(echo "$ATTACH_OUT" | awk '/^\/dev\// {print $1; exit}')"
MOUNT_DIR="$(echo "$ATTACH_OUT" | awk -F'\t' '/\/Volumes\// {print $NF; exit}')"

if [[ -z "$MOUNT_DIR" || ! -d "$MOUNT_DIR" ]]; then
  echo "Error: Failed to mount RW DMG." >&2
  exit 1
fi

# Custom mounted disk icon (written after mount so HFS+ preserves it reliably)
if [[ -f "$VOLUME_ICON" ]]; then
  cp "$VOLUME_ICON" "$MOUNT_DIR/.VolumeIcon.icns"
fi

# Enable custom volume icon bit and hide background directory
if [[ -d "$MOUNT_DIR/.background" ]]; then
  chflags hidden "$MOUNT_DIR/.background" 2>/dev/null || true
fi
if command -v SetFile >/dev/null 2>&1; then
  if [[ -f "$MOUNT_DIR/.VolumeIcon.icns" ]]; then
    SetFile -a C "$MOUNT_DIR" || true
  fi
  if [[ -d "$MOUNT_DIR/.background" ]]; then
    SetFile -a V "$MOUNT_DIR/.background" || true
  fi
fi

# Determine headless mode: explicit HI0_DMG_HEADLESS overrides, otherwise auto-enable on CI=true/1
RAW_DMG_HEADLESS="${HI0_DMG_HEADLESS:-}"
if [[ -z "$RAW_DMG_HEADLESS" ]]; then
  RAW_CI="$(printf '%s' "${CI:-}" | tr '[:upper:]' '[:lower:]')"
  if [[ "$RAW_CI" == "true" || "$RAW_CI" == "1" ]]; then
    DMG_HEADLESS=1
  else
    DMG_HEADLESS=0
  fi
else
  case "$(printf '%s' "$RAW_DMG_HEADLESS" | tr '[:upper:]' '[:lower:]')" in
    1|true|yes)
      DMG_HEADLESS=1
      ;;
    0|false|no)
      DMG_HEADLESS=0
      ;;
    *)
      echo "Error: HI0_DMG_HEADLESS must be '1'/'true' or '0'/'false' (got '$RAW_DMG_HEADLESS')." >&2
      exit 1
      ;;
  esac
fi

if [[ "$DMG_HEADLESS" -eq 1 ]]; then
  echo "Headless mode enabled (HI0_DMG_HEADLESS/CI); skipping Finder AppleScript DMG layout and .DS_Store requirement."
else
  # Apply pixel-exact Finder window layout via AppleScript
  # Always address the exact mounted folder by POSIX path (never ambiguous by volume name if another Hi0 DMG is mounted).
  echo "Applying custom Finder DMG layout on $MOUNT_DIR..."
  osascript - "$MOUNT_DIR" <<'APPLESCRIPT'
on run argv
  set mountPath to item 1 of argv
  set mountAlias to (POSIX file mountPath as alias)
  set bgPath to mountPath & "/.background/bg.tiff"
  tell application "Finder"
    open mountAlias
    delay 0.5
    set w to container window of mountAlias
    set current view of w to icon view
    set toolbar visible of w to false
    set statusbar visible of w to false
    set pathbar visible of w to false
    set sidebar width of w to 0
    -- Bounds: {left, top, right, bottom}; +28px for Finder titlebar on top of 660x400 canvas
    set the bounds of w to {200, 140, 860, 568}
    set viewOptions to the icon view options of w
    set arrangement of viewOptions to not arranged
    set icon size of viewOptions to 112
    set text size of viewOptions to 13
    set label position of viewOptions to bottom
    set background picture of viewOptions to (POSIX file bgPath as alias)
    set position of item "Hi0.app" of w to {190, 176}
    set position of item "Applications" of w to {470, 176}
    close w
    open mountAlias
    update mountAlias without registering applications
    delay 2
    try
      close (container window of mountAlias)
    on error
      try
        close front window
      end try
    end try
  end tell
end run
APPLESCRIPT

  if [[ ! -f "$MOUNT_DIR/.DS_Store" ]]; then
    echo "Error: Finder did not write $MOUNT_DIR/.DS_Store; DMG layout would be lost." >&2
    exit 1
  fi
fi

# Clean Spotlight/Trashes metadata & flush disk buffers before detaching
rm -rf "$MOUNT_DIR/.fseventsd" "$MOUNT_DIR/.Trashes" 2>/dev/null || true
sync
sleep 1

hdiutil detach "$DEV_DISK" >/dev/null
DEV_DISK=""
MOUNT_DIR=""

mkdir -p "$ROOT_DIR/dist"
rm -f "$DMG_OUT"

echo "Compressing final read-only DMG ($DMG_NAME)..."
hdiutil convert "$RW_DMG" \
  -format UDZO \
  -imagekey zlib-level=9 \
  -o "$DMG_OUT" >/dev/null

# Optional Developer ID signing & notarization
if [[ -n "${HI0_CODESIGN_IDENTITY:-}" ]]; then
  codesign --force --timestamp --sign "$HI0_CODESIGN_IDENTITY" "$DMG_OUT"
  if [[ -n "${HI0_NOTARY_PROFILE:-}" ]]; then
    NOTARY_ARGS=(--keychain-profile "$HI0_NOTARY_PROFILE" --wait)
    if [[ -n "${HI0_TEMP_KEYCHAIN:-}" ]]; then
      NOTARY_ARGS+=(--keychain "$HI0_TEMP_KEYCHAIN")
    fi
    xcrun notarytool submit "$DMG_OUT" "${NOTARY_ARGS[@]}"
    xcrun stapler staple "$DMG_OUT"
  fi
fi

DMG_SIZE="$(du -sh "$DMG_OUT" | awk '{print $1}')"
echo "Built $DMG_OUT ($DMG_SIZE)"
