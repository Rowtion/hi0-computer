#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "$0")/.." && pwd)"

PREVIEW_APP_OUT_DIR="${HI0_PREVIEW_APP_OUT_DIR:-/tmp/Hi0-v04-Preview/Hi0-Preview.app}"
PREVIEW_BUNDLE_ID="${HI0_PREVIEW_BUNDLE_ID:-app.hi0.space.preview}"
PREVIEW_DISPLAY_NAME="${HI0_PREVIEW_DISPLAY_NAME:-Hi0 Preview}"
PREVIEW_LS_UI_ELEMENT="${HI0_PREVIEW_LS_UI_ELEMENT:-false}"
PREVIEW_DATA_DIR="${HI0_PREVIEW_DATA_DIR:-/tmp/hi0-v04-preview-data}"
PREVIEW_HUB_URL="${HI0_PREVIEW_HUB_URL:-http://127.0.0.1:17788}"
PREVIEW_SESSION_TOKEN="${HI0_PREVIEW_SESSION_TOKEN:-${HI0_PREVIEW_TOKEN:-}}"

if [[ "$PREVIEW_BUNDLE_ID" == "app.hi0.space" ]]; then
  echo "Error: Preview bundle ID must not collide with production 'app.hi0.space'." >&2
  exit 1
fi

if [[ "$PREVIEW_DATA_DIR" == *"Library/Application Support/Hi0"* || "$PREVIEW_DATA_DIR" == *"Library/Logs/Hi0"* ]]; then
  echo "Error: Preview data directory must not point to production Hi0 paths ($PREVIEW_DATA_DIR)." >&2
  exit 1
fi

if [[ "$PREVIEW_HUB_URL" == *":17700"* ]]; then
  echo "Error: Preview Hub URL must never target protected production port 17700 ($PREVIEW_HUB_URL)." >&2
  exit 1
fi

if [[ ! "$PREVIEW_HUB_URL" =~ ^http://(127\.0\.0\.1|localhost)(:[0-9]+)?(/.*)?$ ]]; then
  echo "Error: Preview Hub URL must use loopback http://127.0.0.1:<port> or http://localhost:<port> ($PREVIEW_HUB_URL)." >&2
  exit 1
fi

mkdir -p "$(dirname "$PREVIEW_APP_OUT_DIR")"
ROOT_DIR_REAL="$(cd "$ROOT_DIR" && pwd -P)"
OUT_PARENT_REAL="$(cd "$(dirname "$PREVIEW_APP_OUT_DIR")" && pwd -P)"
OUT_REAL="$OUT_PARENT_REAL/$(basename "$PREVIEW_APP_OUT_DIR")"

if [[ "$OUT_REAL" == "$ROOT_DIR_REAL"/* ]]; then
  echo "Error: Preview app output path must reside outside the git workspace (got '$OUT_REAL')." >&2
  exit 1
fi

case "$OUT_REAL" in
  /tmp/*|/private/tmp/*)
    ;;
  *)
    TMP_REAL=""
    if [[ -n "${TMPDIR:-}" && -d "${TMPDIR}" ]]; then
      TMP_REAL="$(cd "$TMPDIR" && pwd -P)"
    fi
    if [[ -z "$TMP_REAL" || "$OUT_REAL" != "$TMP_REAL"/* ]]; then
      echo "Error: Preview app output path must reside under /tmp (got '$OUT_REAL')." >&2
      exit 1
    fi
    ;;
esac

capture_prod_app_snapshot() {
  local prod_app="/Applications/Hi0.app"
  if [[ ! -e "$prod_app" ]]; then
    printf 'ABSENT\n'
    return 0
  fi
  stat -f "%m:%z:%N" \
    "$prod_app" \
    "$prod_app/Contents/Info.plist" \
    "$prod_app/Contents/MacOS/Hi0"
  shasum -a 256 \
    "$prod_app/Contents/Info.plist" \
    "$prod_app/Contents/MacOS/Hi0"
}

PRE_PROD_SNAPSHOT="$(capture_prod_app_snapshot)"

BUILD_ENV=(
  "HI0_APP_OUT_DIR=$PREVIEW_APP_OUT_DIR"
  "HI0_BUNDLE_ID=$PREVIEW_BUNDLE_ID"
  "HI0_DISPLAY_NAME=$PREVIEW_DISPLAY_NAME"
  "HI0_LS_UI_ELEMENT=$PREVIEW_LS_UI_ELEMENT"
  "HI0_EMBED_DATA_DIR=$PREVIEW_DATA_DIR"
  "HI0_EMBED_EXTERNAL_HUB_URL=$PREVIEW_HUB_URL"
)
if [[ -n "$PREVIEW_SESSION_TOKEN" ]]; then
  BUILD_ENV+=("HI0_EMBED_HUB_SESSION_TOKEN=$PREVIEW_SESSION_TOKEN")
fi

env "${BUILD_ENV[@]}" bash "$ROOT_DIR/apps/mac-shell/build.sh"

echo "Verifying Info.plist and localized InfoPlist.strings..."
plutil -lint "$PREVIEW_APP_OUT_DIR/Contents/Info.plist"
plutil -lint "$PREVIEW_APP_OUT_DIR/Contents/Resources/en.lproj/InfoPlist.strings"
plutil -lint "$PREVIEW_APP_OUT_DIR/Contents/Resources/zh-Hans.lproj/InfoPlist.strings"

python3 - "$PREVIEW_APP_OUT_DIR/Contents/Info.plist" "$PREVIEW_BUNDLE_ID" "$PREVIEW_DISPLAY_NAME" "$PREVIEW_LS_UI_ELEMENT" "$PREVIEW_DATA_DIR" "$PREVIEW_HUB_URL" <<'PY'
import plistlib, sys

plist_path, exp_id, exp_name, exp_lsui_raw, exp_data, exp_hub = sys.argv[1:7]
with open(plist_path, "rb") as fh:
    pl = plistlib.load(fh)

exp_lsui = exp_lsui_raw.strip().lower() in ("true", "1", "yes")
assert pl.get("CFBundleIdentifier") == exp_id, f"CFBundleIdentifier mismatch: {pl.get('CFBundleIdentifier')} != {exp_id}"
assert pl.get("CFBundleDisplayName") == exp_name, f"CFBundleDisplayName mismatch: {pl.get('CFBundleDisplayName')} != {exp_name}"
assert pl.get("CFBundleName") == exp_name, f"CFBundleName mismatch: {pl.get('CFBundleName')} != {exp_name}"
assert pl.get("LSUIElement") is exp_lsui, f"LSUIElement mismatch: {pl.get('LSUIElement')} != {exp_lsui}"
assert pl.get("HI0DataDir") == exp_data, f"HI0DataDir mismatch: {pl.get('HI0DataDir')} != {exp_data}"
assert pl.get("HI0ExternalHubURL") == exp_hub, f"HI0ExternalHubURL mismatch: {pl.get('HI0ExternalHubURL')} != {exp_hub}"
assert bool(pl.get("NSMicrophoneUsageDescription")), "Missing NSMicrophoneUsageDescription in Info.plist"
PY

echo "Verifying strict deep code signature..."
codesign --verify --deep --strict "$PREVIEW_APP_OUT_DIR"

POST_PROD_SNAPSHOT="$(capture_prod_app_snapshot)"
if [[ "$PRE_PROD_SNAPSHOT" != "$POST_PROD_SNAPSHOT" ]]; then
  echo "CRITICAL ERROR: /Applications/Hi0.app mtime or SHA-256 changed!" >&2
  exit 1
fi

if [[ "$POST_PROD_SNAPSHOT" == "ABSENT" ]]; then
  echo "Verified: /Applications/Hi0.app not installed (untouched)."
else
  echo "Verified: /Applications/Hi0.app mtime & SHA-256 100% untouched."
fi
echo "Isolated preview bundle ready: $PREVIEW_APP_OUT_DIR (bundleId=$PREVIEW_BUNDLE_ID, hub=$PREVIEW_HUB_URL, dataDir=$PREVIEW_DATA_DIR)"
