#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "$0")/../.." && pwd)"
APP_DIR="${HI0_APP_OUT_DIR:-$ROOT_DIR/dist/Hi0.app}"
APP_BUNDLE_ID="${HI0_BUNDLE_ID:-app.hi0.space}"
APP_DISPLAY_NAME="${HI0_DISPLAY_NAME:-Hi0 Computer}"
RAW_LS_UI_ELEMENT="$(printf '%s' "${HI0_LS_UI_ELEMENT:-true}" | tr '[:upper:]' '[:lower:]')"
case "$RAW_LS_UI_ELEMENT" in
  true|1|yes)
    LS_UI_ELEMENT_TAG="<true/>"
    ;;
  false|0|no)
    LS_UI_ELEMENT_TAG="<false/>"
    ;;
  *)
    echo "Error: HI0_LS_UI_ELEMENT must be 'true' or 'false' (got '${HI0_LS_UI_ELEMENT:-}')." >&2
    exit 1
    ;;
esac

if [[ -z "$APP_DIR" || "$APP_DIR" != *.app ]]; then
  echo "Error: HI0_APP_OUT_DIR must be a non-empty .app bundle path (got '$APP_DIR')." >&2
  exit 1
fi

mkdir -p "$(dirname "$APP_DIR")"
ROOT_DIR_REAL="$(cd "$ROOT_DIR" && pwd -P)"
APP_PARENT_REAL="$(cd "$(dirname "$APP_DIR")" && pwd -P)"
APP_REAL="$APP_PARENT_REAL/$(basename "$APP_DIR")"

if [[ "$APP_REAL" == "/" || "$APP_REAL" == "$ROOT_DIR_REAL" || "$APP_REAL" == /Applications/* ]]; then
  echo "Error: Refusing to build directly into protected path: $APP_DIR ($APP_REAL)" >&2
  exit 1
fi

EMBED_DATA_DIR="${HI0_EMBED_DATA_DIR:-}"
EMBED_EXTERNAL_HUB_URL="${HI0_EMBED_EXTERNAL_HUB_URL:-}"
EMBED_PORT="${HI0_EMBED_PORT:-}"
EMBED_HUB_SESSION_TOKEN="${HI0_EMBED_HUB_SESSION_TOKEN:-}"

if [[ -n "$EMBED_DATA_DIR" || -n "$EMBED_EXTERNAL_HUB_URL" || -n "$EMBED_PORT" || -n "$EMBED_HUB_SESSION_TOKEN" ]]; then
  IS_TMP_BUNDLE=0
  if [[ "$APP_REAL" != "$ROOT_DIR_REAL"/* ]]; then
    case "$APP_REAL" in
      /tmp/*|/private/tmp/*)
        IS_TMP_BUNDLE=1
        ;;
      *)
        if [[ -n "${TMPDIR:-}" && -d "${TMPDIR}" ]]; then
          TMP_REAL="$(cd "$TMPDIR" && pwd -P)"
          if [[ -n "$TMP_REAL" && "$APP_REAL" == "$TMP_REAL"/* ]]; then
            IS_TMP_BUNDLE=1
          fi
        fi
        ;;
    esac
  fi
  if [[ "$IS_TMP_BUNDLE" -ne 1 ]]; then
    echo "Error: HI0_EMBED_* Info.plist overrides are only allowed for external /tmp preview bundles outside the repo (got '$APP_REAL')." >&2
    exit 1
  fi
fi

MACOS_DIR="$APP_DIR/Contents/MacOS"
RESOURCES_DIR="$APP_DIR/Contents/Resources"

rm -rf "$APP_DIR"
mkdir -p "$MACOS_DIR" "$RESOURCES_DIR"

swiftc -O -target arm64-apple-macosx15.0 \
  -framework Cocoa \
  -framework WebKit \
  -framework AVFoundation \
  -framework Speech \
  -framework Security \
  -framework LocalAuthentication \
  -framework Carbon \
  "$ROOT_DIR/apps/mac-shell/Sources/MacShellCore/"*.swift \
  "$ROOT_DIR/apps/mac-shell/Sources/NativeFusion/"*.swift \
  "$ROOT_DIR/apps/mac-shell/Sources/main.swift" \
  -o "$MACOS_DIR/Hi0"

if [[ -f "$ROOT_DIR/apps/mac-shell/Resources/AppIcon.icns" ]]; then
  cp "$ROOT_DIR/apps/mac-shell/Resources/AppIcon.icns" "$RESOURCES_DIR/AppIcon.icns"
fi

if [[ -f "$ROOT_DIR/THIRD_PARTY_NOTICES.md" ]]; then
  cp "$ROOT_DIR/THIRD_PARTY_NOTICES.md" "$RESOURCES_DIR/THIRD_PARTY_NOTICES.md"
fi

# Self-contained release bundle: set HI0_BUNDLE_RUNTIME=1 to embed standalone Node ARM64 + built hub/MCP/console
if [[ "${HI0_BUNDLE_RUNTIME:-0}" == "1" ]]; then
  RUNTIME_DIR="$RESOURCES_DIR/runtime"
  mkdir -p "$RUNTIME_DIR/packages" "$RUNTIME_DIR/apps/space-console"

  NODE_VERSION="${HI0_NODE_VERSION:-24.24.0}"
  NODE_SRC="${HI0_NODE_BIN:-}"

  is_standalone_node() {
    local bin="$1"
    [[ -x "$bin" ]] || return 1
    if otool -L "$bin" 2>/dev/null | grep -qE '/opt/homebrew/|/usr/local/Cellar/|@rpath/libnode'; then
      return 1
    fi
    return 0
  }

  if [[ -n "$NODE_SRC" ]]; then
    if ! is_standalone_node "$NODE_SRC"; then
      echo "Warning: HI0_NODE_BIN ($NODE_SRC) links non-system dylibs; falling back to official standalone Node v$NODE_VERSION." >&2
      NODE_SRC=""
    fi
  fi

  trim_ws() {
    local s="$1"
    s="${s#"${s%%[![:space:]]*}"}"
    s="${s%"${s##*[![:space:]]}"}"
    printf '%s' "$s"
  }

  resolve_expected_node_sha256() {
    local version="$1"
    local tarball="$2"
    local node_url="$3"

    local raw_override="${HI0_NODE_SHA256:-}"
    local trimmed_override
    trimmed_override="$(trim_ws "$raw_override")"
    if [[ -n "$trimmed_override" ]]; then
      local normalized_override
      normalized_override="$(printf '%s' "$trimmed_override" | tr '[:upper:]' '[:lower:]')"
      if [[ ${#normalized_override} -ne 64 || ! "$normalized_override" =~ ^[0-9a-f]+$ ]]; then
        echo "Error: Invalid HI0_NODE_SHA256 value '${raw_override}': expected a 64-character hexadecimal SHA-256 digest." >&2
        return 1
      fi
      printf '%s\n' "$normalized_override"
      return 0
    fi

    case "$version" in
      24.24.0)
        printf '%s\n' "a729e07b7a04780eaf657544ab0a6d6c25a64a06f835cbc4caf50d9fe4126e14"
        return 0
        ;;
      22.15.0)
        printf '%s\n' "92eb58f54d172ed9dee320b8450f1390db629d4262c936d5c074b25a110fed02"
        return 0
        ;;
      22.14.0)
        printf '%s\n' "e9404633bc02a5162c5c573b1e2490f5fb44648345d64a958b17e325729a5e42"
        return 0
        ;;
    esac

    local shasums_candidates=()
    local url_re='^(https?://.+)/[^/]+$'
    if [[ -n "${HI0_NODE_URL:-}" && "$node_url" =~ $url_re ]]; then
      shasums_candidates+=("${BASH_REMATCH[1]}/SHASUMS256.txt")
    fi
    local official_shasums="https://nodejs.org/dist/v${version}/SHASUMS256.txt"
    if [[ ${#shasums_candidates[@]} -eq 0 || "${shasums_candidates[0]}" != "$official_shasums" ]]; then
      shasums_candidates+=("$official_shasums")
    fi

    local last_error=""
    local shasums_url
    for shasums_url in "${shasums_candidates[@]}"; do
      echo "Fetching Node.js SHA-256 checksums from ${shasums_url}..." >&2
      local shasums_content=""
      if ! shasums_content="$(curl -fsSL --retry 3 --connect-timeout 15 "$shasums_url")"; then
        last_error="Failed to fetch ${shasums_url}"
        continue
      fi
      local resolved_hash=""
      resolved_hash="$(printf '%s\n' "$shasums_content" | awk -v file="$tarball" '
        {
          sub(/\r$/, "")
          if (NF == 2) {
            h = tolower($1)
            f = $2
            sub(/^\*/, "", f)
            if (f == file && length(h) == 64 && h ~ /^[0-9a-f]+$/) {
              print h
              exit 0
            }
          }
        }
      ')"
      if [[ -n "$resolved_hash" ]]; then
        printf '%s\n' "$resolved_hash"
        return 0
      fi
      last_error="No SHA-256 entry found for ${tarball} in ${shasums_url}"
    done

    echo "Error: Unable to determine expected SHA-256 for ${tarball}. ${last_error}. Set HI0_NODE_SHA256 to provide an explicit digest." >&2
    return 1
  }

  if [[ -z "$NODE_SRC" ]]; then
    CACHE_DIR="${HI0_BUILD_CACHE_DIR:-$HOME/.cache/hi0-build}"
    NODE_FOLDER="node-v${NODE_VERSION}-darwin-arm64"
    TARBALL="${NODE_FOLDER}.tar.gz"
    NODE_URL="${HI0_NODE_URL:-https://nodejs.org/dist/v${NODE_VERSION}/${TARBALL}}"
    EXPECTED_NODE_SHA256="$(resolve_expected_node_sha256 "$NODE_VERSION" "$TARBALL" "$NODE_URL")"

    NODE_CACHE_DIR="$CACHE_DIR/$NODE_FOLDER"
    CACHED_NODE="$NODE_CACHE_DIR/bin/node"
    DIGEST_MARKER="$NODE_CACHE_DIR/.sha256"

    CACHE_VALID=0
    if is_standalone_node "$CACHED_NODE" && [[ -f "$DIGEST_MARKER" ]]; then
      CACHED_NODE_SHA256="$(trim_ws "$(cat "$DIGEST_MARKER" 2>/dev/null || true)" | tr '[:upper:]' '[:lower:]')"
      if [[ "$CACHED_NODE_SHA256" == "$EXPECTED_NODE_SHA256" ]]; then
        CACHE_VALID=1
      fi
    fi

    if [[ "$CACHE_VALID" -ne 1 ]]; then
      if [[ -d "$NODE_CACHE_DIR" ]]; then
        echo "Cached Node.js at $NODE_CACHE_DIR is missing or has a mismatched SHA-256 marker; re-downloading..."
      fi
      mkdir -p "$CACHE_DIR"
      TARBALL_TMP="$CACHE_DIR/${TARBALL}.tmp.$$"
      echo "Fetching official standalone Node.js v${NODE_VERSION} (darwin-arm64)..."
      if ! curl -fL --retry 3 --connect-timeout 15 -o "$TARBALL_TMP" "$NODE_URL"; then
        rm -f "$TARBALL_TMP"
        exit 1
      fi
      ACTUAL_NODE_SHA256="$(shasum -a 256 "$TARBALL_TMP" | awk '{print tolower($1)}')"
      if [[ "$ACTUAL_NODE_SHA256" != "$EXPECTED_NODE_SHA256" ]]; then
        rm -f "$TARBALL_TMP"
        echo "Error: SHA-256 verification failed for ${TARBALL} from ${NODE_URL} (expected ${EXPECTED_NODE_SHA256}, got ${ACTUAL_NODE_SHA256})." >&2
        exit 1
      fi
      echo "Verified Node.js SHA-256 (${ACTUAL_NODE_SHA256})"

      EXTRACT_TMP_DIR="$(mktemp -d "$CACHE_DIR/${NODE_FOLDER}.tmp.XXXXXX")"
      if ! tar -xzf "$TARBALL_TMP" -C "$EXTRACT_TMP_DIR" "${NODE_FOLDER}/bin/node"; then
        rm -rf "$TARBALL_TMP" "$EXTRACT_TMP_DIR"
        exit 1
      fi
      rm -f "$TARBALL_TMP"
      if [[ ! -x "$EXTRACT_TMP_DIR/${NODE_FOLDER}/bin/node" ]]; then
        rm -rf "$EXTRACT_TMP_DIR"
        echo "Error: Extracted Node.js archive did not contain expected binary at ${NODE_FOLDER}/bin/node." >&2
        exit 1
      fi
      printf '%s\n' "$EXPECTED_NODE_SHA256" > "$EXTRACT_TMP_DIR/${NODE_FOLDER}/.sha256"

      BACKUP_DIR=""
      if [[ -e "$NODE_CACHE_DIR" ]]; then
        BACKUP_DIR="$CACHE_DIR/${NODE_FOLDER}.old.$$"
        rm -rf "$BACKUP_DIR"
        mv "$NODE_CACHE_DIR" "$BACKUP_DIR"
      fi
      mv "$EXTRACT_TMP_DIR/${NODE_FOLDER}" "$NODE_CACHE_DIR"
      rm -rf "$EXTRACT_TMP_DIR"
      if [[ -n "$BACKUP_DIR" ]]; then
        rm -rf "$BACKUP_DIR"
      fi
    fi
    NODE_SRC="$CACHED_NODE"
  fi

  if ! is_standalone_node "$NODE_SRC"; then
    echo "Error: Failed to obtain a standalone ARM64 Node.js binary." >&2
    exit 1
  fi

  cp "$NODE_SRC" "$RUNTIME_DIR/node"
  chmod 0755 "$RUNTIME_DIR/node"

  # Stage production dependencies in an external temp dir so pnpm deploy never creates phantom folders inside repo
  DEPLOY_TMP="$(mktemp -d "${TMPDIR:-/tmp}/hi0-deploy.XXXXXX")"
  trap 'rm -rf "$DEPLOY_TMP"' EXIT
  pnpm --dir "$ROOT_DIR" --filter @hi0/wland-hub --prod --legacy deploy "$DEPLOY_TMP/wland-hub" >/dev/null
  cp -R "$ROOT_DIR/packages/wland-hub/dist" "$DEPLOY_TMP/wland-hub/"
  pnpm --dir "$ROOT_DIR" --filter @hi0/mcp-server --prod --legacy deploy "$DEPLOY_TMP/mcp-server" >/dev/null
  cp -R "$ROOT_DIR/packages/mcp-server/dist" "$DEPLOY_TMP/mcp-server/"
  mv "$DEPLOY_TMP/wland-hub" "$RUNTIME_DIR/packages/wland-hub"
  mv "$DEPLOY_TMP/mcp-server" "$RUNTIME_DIR/packages/mcp-server"
  rm -rf "$DEPLOY_TMP"
  trap - EXIT
  # Strip pnpm package-manager metadata (.modules.yaml embeds builder machine's local storeDir path)
  # and TypeScript declaration/sourcemap dev artifacts not used at Node runtime
  find "$RUNTIME_DIR" -name '.modules.yaml' -type f -delete
  find "$RUNTIME_DIR/packages" -type f \( \
    -name '*.d.ts' -o -name '*.d.mts' -o -name '*.d.cts' \
    -o -name '*.js.map' -o -name '*.mjs.map' -o -name '*.cjs.map' \
    -o -name '*.d.ts.map' -o -name '*.tsbuildinfo' \
  \) -delete
  cp -R "$ROOT_DIR/apps/space-console/dist" "$RUNTIME_DIR/apps/space-console/dist"
  if [[ -d "$ROOT_DIR/skills" ]]; then
    cp -R "$ROOT_DIR/skills" "$RUNTIME_DIR/skills"
  fi
  if [[ -d "$ROOT_DIR/plugins" ]]; then
    cp -R "$ROOT_DIR/plugins" "$RUNTIME_DIR/plugins"
    # Exclude Windows-only plugin manifests from macOS Hi0.app bundle
    find "$RUNTIME_DIR/plugins" -type f -name '*.win32.json' -delete
  fi

  # Embed offline Linux sandbox image into Hi0.app/Contents/Resources/runtime/images/
  # so first boot runs locally with zero secondary CDN downloads.
  BUNDLED_IMG_SRC_DIR="${HI0_BUNDLED_RUNTIME_IMAGE_DIR:-$ROOT_DIR/dist/release/runtime/v1}"
  BUNDLED_IMG_FILE="${HI0_BUNDLED_RUNTIME_IMAGE_PATH:-}"
  if [[ -z "$BUNDLED_IMG_FILE" && ! -f "$BUNDLED_IMG_SRC_DIR/hi0-runtime-v1-arm64.tar.zst" && ! -f "$BUNDLED_IMG_SRC_DIR/hi0-runtime-v1-arm64.tar" && ! -f "$BUNDLED_IMG_SRC_DIR/hi0-runtime-v1-arm64.tar.gz" ]]; then
    if [[ "${HI0_AUTO_EXPORT_RUNTIME_IMAGE:-0}" == "1" ]]; then
      echo "Exporting local arm64 OCI runtime image for offline bundling..."
      HI0_RUNTIME_ARCH=arm64 HI0_EXPORT_FORMAT=oci HI0_ZSTD_LEVEL="${HI0_ZSTD_LEVEL:-19}" HI0_RELEASE_OUT_DIR="$BUNDLED_IMG_SRC_DIR" \
        bash "$ROOT_DIR/scripts/export-runtime-image.sh"
    fi
  fi

  BUNDLED_IMG_OUT_DIR="$RUNTIME_DIR/images"
  if [[ -n "$BUNDLED_IMG_FILE" && -f "$BUNDLED_IMG_FILE" ]]; then
    mkdir -p "$BUNDLED_IMG_OUT_DIR"
    cp "$BUNDLED_IMG_FILE" "$BUNDLED_IMG_OUT_DIR/$(basename "$BUNDLED_IMG_FILE")"
    if [[ -f "${BUNDLED_IMG_FILE}.sha256" ]]; then
      cp "${BUNDLED_IMG_FILE}.sha256" "$BUNDLED_IMG_OUT_DIR/$(basename "$BUNDLED_IMG_FILE").sha256"
    fi
    if [[ -f "$(dirname "$BUNDLED_IMG_FILE")/manifest.json" ]]; then
      cp "$(dirname "$BUNDLED_IMG_FILE")/manifest.json" "$BUNDLED_IMG_OUT_DIR/manifest.json"
    fi
    echo "Bundled offline runtime image into $BUNDLED_IMG_OUT_DIR/$(basename "$BUNDLED_IMG_FILE")"
  elif [[ -d "$BUNDLED_IMG_SRC_DIR" ]]; then
    FOUND_ARM64_ARCHIVE=""
    for cand in \
      "$BUNDLED_IMG_SRC_DIR/hi0-runtime-v1-arm64.tar.zst" \
      "$BUNDLED_IMG_SRC_DIR/hi0-runtime-v1-arm64.tar.gz" \
      "$BUNDLED_IMG_SRC_DIR/hi0-runtime-v1-arm64.tar"; do
      if [[ -f "$cand" ]]; then
        FOUND_ARM64_ARCHIVE="$cand"
        break
      fi
    done
    if [[ -n "$FOUND_ARM64_ARCHIVE" ]]; then
      mkdir -p "$BUNDLED_IMG_OUT_DIR"
      cp "$FOUND_ARM64_ARCHIVE" "$BUNDLED_IMG_OUT_DIR/$(basename "$FOUND_ARM64_ARCHIVE")"
      if [[ -f "${FOUND_ARM64_ARCHIVE}.sha256" ]]; then
        cp "${FOUND_ARM64_ARCHIVE}.sha256" "$BUNDLED_IMG_OUT_DIR/$(basename "$FOUND_ARM64_ARCHIVE").sha256"
      fi
      if [[ -f "$BUNDLED_IMG_SRC_DIR/manifest.json" ]]; then
        cp "$BUNDLED_IMG_SRC_DIR/manifest.json" "$BUNDLED_IMG_OUT_DIR/manifest.json"
      fi
      echo "Bundled offline runtime image into $BUNDLED_IMG_OUT_DIR/$(basename "$FOUND_ARM64_ARCHIVE")"
    elif [[ "${HI0_REQUIRE_BUNDLED_IMAGE:-0}" == "1" ]]; then
      echo "Error: HI0_REQUIRE_BUNDLED_IMAGE=1 but no arm64 OCI archive was found in $BUNDLED_IMG_SRC_DIR. Run 'bash scripts/export-runtime-image.sh' first." >&2
      exit 1
    fi
  elif [[ "${HI0_REQUIRE_BUNDLED_IMAGE:-0}" == "1" ]]; then
    echo "Error: HI0_REQUIRE_BUNDLED_IMAGE=1 but $BUNDLED_IMG_SRC_DIR does not exist. Run 'bash scripts/export-runtime-image.sh' first." >&2
    exit 1
  fi

  # 1. Strip any pnpm deploy symlinks escaping the app bundle (required for strict macOS codesign/notarization)
  # 2. Break any pnpm store/workspace hardlinks so subsequent repo builds or branch switches never mutate Hi0.app
  python3 - "$RUNTIME_DIR" <<'PY'
import os, shutil, sys
root = os.path.realpath(sys.argv[1])
removed = 0
unlinked = 0
for dirpath, dirnames, filenames in os.walk(root):
    for name in list(dirnames) + list(filenames):
        full = os.path.join(dirpath, name)
        if os.path.islink(full):
            target = os.path.realpath(full)
            if target != root and not target.startswith(root + os.sep):
                os.unlink(full)
                removed += 1
        elif os.path.isfile(full):
            st = os.lstat(full)
            if st.st_nlink > 1:
                tmp = full + ".hi0copy"
                shutil.copy2(full, tmp)
                os.replace(tmp, full)
                unlinked += 1
if removed:
    print(f"Pruned {removed} external pnpm symlink(s) for strict codesign compliance")
if unlinked:
    print(f"Decoupled {unlinked} pnpm hardlink(s) for full app-bundle isolation")
PY

  # Verify embedded standalone Node, syntax, real ESM dependency graph (@hi0/managed-agent + libfx + wland-hub + mcp-server),
  # and Node --permission sandboxed HTML smoke test under the bundled binary.
  "$RUNTIME_DIR/node" --version >/dev/null
  "$RUNTIME_DIR/node" --check "$RUNTIME_DIR/packages/wland-hub/dist/cli.js"
  "$RUNTIME_DIR/node" --check "$RUNTIME_DIR/packages/wland-hub/dist/hi0-cli.js"
  "$RUNTIME_DIR/node" --check "$RUNTIME_DIR/packages/mcp-server/dist/stdio.js"
  "$RUNTIME_DIR/node" -e '
    const fs = require("node:fs");
    const os = require("node:os");
    const path = require("node:path");
    const { pathToFileURL } = require("node:url");
    (async () => {
      const [srv, mcp, managed] = await Promise.all([
        import(pathToFileURL(process.argv[1]).href),
        import(pathToFileURL(process.argv[2]).href),
        import(pathToFileURL(process.argv[3]).href),
      ]);
      if (typeof srv.createHubServer !== "function") throw new Error("missing createHubServer");
      if (typeof mcp !== "object" || !mcp) throw new Error("missing mcp-server export");
      const ok = await managed.smokeTestInteractiveHtmlApp("<!doctype html><html><body><canvas></canvas><script>1+1</script></body></html>");
      if (!ok || !ok.ok) throw new Error("bundled smokeTestInteractiveHtmlApp failed: " + JSON.stringify(ok));
      // Boot a real ephemeral Hub on port:0 using the bundled Node binary to catch runtime incompatibilities (e.g. SQLite modules) at build time
      const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "hi0-bundle-boot-"));
      try {
        const hub = await srv.createHubServer({
          port: 0,
          workspaceDir: path.join(tmpRoot, "workspace"),
          baseDataDir: path.join(tmpRoot, "data"),
          consoleDistDir: process.argv[4],
        });
        try {
          const res = await fetch(hub.url + "/api/health");
          if (!res.ok) throw new Error("bundled Hub /api/health returned " + res.status);
        } finally {
          await hub.close();
        }
      } finally {
        fs.rmSync(tmpRoot, { recursive: true, force: true });
      }
    })().catch((err) => {
      console.error("Bundled runtime boot verification failed:", err);
      process.exit(1);
    });
  ' \
    "$RUNTIME_DIR/packages/wland-hub/dist/server.js" \
    "$RUNTIME_DIR/packages/mcp-server/dist/index.js" \
    "$RUNTIME_DIR/packages/wland-hub/node_modules/@hi0/managed-agent/dist/index.js" \
    "$RUNTIME_DIR/apps/space-console/dist"
  echo "Bundled self-contained runtime ($("$RUNTIME_DIR/node" --version)) into $RUNTIME_DIR"
fi

APP_VERSION="${HI0_VERSION:-$(node -p 'JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8")).version' "$ROOT_DIR/package.json")}"

xml_escape() {
  local s="$1"
  s="${s//&/&amp;}"
  s="${s//</&lt;}"
  s="${s//>/&gt;}"
  s="${s//\"/&quot;}"
  printf '%s' "$s"
}

strings_escape() {
  local s="$1"
  s="${s//\\/\\\\}"
  s="${s//\"/\\\"}"
  printf '%s' "$s"
}

XML_BUNDLE_ID="$(xml_escape "$APP_BUNDLE_ID")"
XML_DISPLAY_NAME="$(xml_escape "$APP_DISPLAY_NAME")"
XML_APP_VERSION="$(xml_escape "$APP_VERSION")"

EMBED_PLIST_BLOCK=""
if [[ -n "$EMBED_DATA_DIR" ]]; then
  EMBED_PLIST_BLOCK+="  <key>HI0DataDir</key>"$'\n'"  <string>$(xml_escape "$EMBED_DATA_DIR")</string>"$'\n'
fi
if [[ -n "$EMBED_EXTERNAL_HUB_URL" ]]; then
  EMBED_PLIST_BLOCK+="  <key>HI0ExternalHubURL</key>"$'\n'"  <string>$(xml_escape "$EMBED_EXTERNAL_HUB_URL")</string>"$'\n'
fi
if [[ -n "$EMBED_PORT" ]]; then
  EMBED_PLIST_BLOCK+="  <key>HI0Port</key>"$'\n'"  <string>$(xml_escape "$EMBED_PORT")</string>"$'\n'
fi
if [[ -n "$EMBED_HUB_SESSION_TOKEN" ]]; then
  EMBED_PLIST_BLOCK+="  <key>HI0HubSessionToken</key>"$'\n'"  <string>$(xml_escape "$EMBED_HUB_SESSION_TOKEN")</string>"$'\n'
fi

cat > "$APP_DIR/Contents/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleDevelopmentRegion</key>
  <string>en</string>
  <key>CFBundleLocalizations</key>
  <array>
    <string>en</string>
    <string>zh-Hans</string>
  </array>
  <key>CFBundleExecutable</key>
  <string>Hi0</string>
  <key>CFBundleIconFile</key>
  <string>AppIcon</string>
  <key>CFBundleIdentifier</key>
  <string>${XML_BUNDLE_ID}</string>
  <key>CFBundleInfoDictionaryVersion</key>
  <string>6.0</string>
  <key>CFBundleName</key>
  <string>${XML_DISPLAY_NAME}</string>
  <key>CFBundleDisplayName</key>
  <string>${XML_DISPLAY_NAME}</string>
  <key>LSHasLocalizedDisplayName</key>
  <true/>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>CFBundleShortVersionString</key>
  <string>${XML_APP_VERSION}</string>
  <key>CFBundleVersion</key>
  <string>1</string>
  <key>LSMinimumSystemVersion</key>
  <string>15.0</string>
  <key>LSUIElement</key>
  ${LS_UI_ELEMENT_TAG}
  <key>NSHighResolutionCapable</key>
  <true/>
  <key>NSMicrophoneUsageDescription</key>
  <string>Hi0 uses your microphone only when you turn on Live Duplex Voice or opt-in offline wake word.</string>
  <key>NSSpeechRecognitionUsageDescription</key>
  <string>Hi0 uses Apple on-device Speech Recognition only when you opt in to offline wake-word detection ("Hi Zero"). No wake-word audio leaves your Mac.</string>
  <key>NSAppTransportSecurity</key>
  <dict>
    <key>NSAllowsLocalNetworking</key>
    <true/>
  </dict>
${EMBED_PLIST_BLOCK}</dict>
</plist>
PLIST

# Localized InfoPlist.strings so Finder/Launchpad/Spotlight display APP_DISPLAY_NAME ("Hi0 Computer" by default)
# while keeping the production bundle path at /Applications/Hi0.app for zero-breakage compatibility.
STRINGS_DISPLAY_NAME="$(strings_escape "$APP_DISPLAY_NAME")"
for loc in en zh-Hans; do
  mkdir -p "$RESOURCES_DIR/${loc}.lproj"
  if [[ "$loc" == "zh-Hans" ]]; then
    MIC_USAGE_DESC="仅在你主动开启实时全双工语音或离线唤醒词时使用麦克风。"
    SPEECH_USAGE_DESC="仅在你主动开启离线唤醒词「Hi Zero」时使用 Apple 端侧语音识别，音频绝不上传云端。"
  else
    MIC_USAGE_DESC="Hi0 uses your microphone only when you turn on Live Duplex Voice or opt-in offline wake word."
    SPEECH_USAGE_DESC="Hi0 uses Apple on-device Speech Recognition only when you opt in to offline wake-word detection (\"Hi Zero\"). No wake-word audio leaves your Mac."
  fi
  STRINGS_MIC_DESC="$(strings_escape "$MIC_USAGE_DESC")"
  STRINGS_SPEECH_DESC="$(strings_escape "$SPEECH_USAGE_DESC")"
  cat > "$RESOURCES_DIR/${loc}.lproj/InfoPlist.strings" <<STRINGS
"CFBundleDisplayName" = "${STRINGS_DISPLAY_NAME}";
"CFBundleName" = "${STRINGS_DISPLAY_NAME}";
"NSMicrophoneUsageDescription" = "${STRINGS_MIC_DESC}";
"NSSpeechRecognitionUsageDescription" = "${STRINGS_SPEECH_DESC}";
STRINGS
done

APP_ENTITLEMENTS_ARGS=()
if [[ -f "$ROOT_DIR/apps/mac-shell/app-entitlements.plist" ]]; then
  APP_ENTITLEMENTS_ARGS=(--entitlements "$ROOT_DIR/apps/mac-shell/app-entitlements.plist")
fi

if [[ -n "${HI0_CODESIGN_IDENTITY:-}" ]]; then
  ENTITLEMENTS_ARGS=()
  if [[ -f "$ROOT_DIR/apps/mac-shell/entitlements.plist" ]]; then
    ENTITLEMENTS_ARGS=(--entitlements "$ROOT_DIR/apps/mac-shell/entitlements.plist")
  fi
  # Sign every nested Mach-O binary (.node/.dylib/.so and standalone node) before signing the outer .app bundle
  if [[ -d "$RESOURCES_DIR/runtime" ]]; then
    while IFS= read -r -d '' bin; do
      if file -b "$bin" | grep -q "Mach-O"; then
        if [[ "$bin" == "$RESOURCES_DIR/runtime/node" ]]; then
          codesign --force --options runtime --timestamp "${ENTITLEMENTS_ARGS[@]}" --sign "$HI0_CODESIGN_IDENTITY" "$bin"
        else
          codesign --force --timestamp --sign "$HI0_CODESIGN_IDENTITY" "$bin"
        fi
      fi
    done < <(find "$RESOURCES_DIR/runtime" -type f \( -name "*.node" -o -name "*.dylib" -o -name "*.so" -o -path "$RESOURCES_DIR/runtime/node" \) -print0)
  fi
  # Outer Swift shell uses strict Apple Hardened Runtime WITHOUT Node JIT/disable-library-validation entitlements
  codesign --force --options runtime --timestamp "${APP_ENTITLEMENTS_ARGS[@]}" --sign "$HI0_CODESIGN_IDENTITY" "$APP_DIR"
  if [[ -n "${HI0_NOTARY_PROFILE:-}" ]]; then
    NOTARY_ZIP="$(dirname "$APP_DIR")/$(basename "$APP_DIR" .app)-notary.zip"
    rm -f "$NOTARY_ZIP"
    ditto -c -k --keepParent "$APP_DIR" "$NOTARY_ZIP"
    NOTARY_ARGS=(--keychain-profile "$HI0_NOTARY_PROFILE" --wait)
    if [[ -n "${HI0_TEMP_KEYCHAIN:-}" ]]; then
      NOTARY_ARGS+=(--keychain "$HI0_TEMP_KEYCHAIN")
    fi
    xcrun notarytool submit "$NOTARY_ZIP" "${NOTARY_ARGS[@]}"
    xcrun stapler staple "$APP_DIR"
    rm -f "$NOTARY_ZIP"
  fi
else
  if [[ -d "$RESOURCES_DIR/runtime" ]]; then
    while IFS= read -r -d '' bin; do
      if file -b "$bin" | grep -q "Mach-O"; then
        codesign --force --sign - "$bin"
      fi
    done < <(find "$RESOURCES_DIR/runtime" -type f \( -name "*.node" -o -name "*.dylib" -o -name "*.so" -o -path "$RESOURCES_DIR/runtime/node" \) -print0)
  fi
  codesign --force "${APP_ENTITLEMENTS_ARGS[@]}" --sign - "$APP_DIR"
fi
echo "Built $APP_DIR"
