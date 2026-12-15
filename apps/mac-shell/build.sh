#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "$0")/../.." && pwd)"
APP_DIR="$ROOT_DIR/dist/Hi0.app"
MACOS_DIR="$APP_DIR/Contents/MacOS"
RESOURCES_DIR="$APP_DIR/Contents/Resources"

rm -rf "$APP_DIR"
mkdir -p "$MACOS_DIR" "$RESOURCES_DIR"

swiftc -O -target arm64-apple-macosx15.0 \
  -framework Cocoa \
  -framework WebKit \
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

  NODE_VERSION="${HI0_NODE_VERSION:-22.14.0}"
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

  if [[ -z "$NODE_SRC" ]]; then
    CACHE_DIR="${HI0_BUILD_CACHE_DIR:-$HOME/.cache/hi0-build}"
    CACHED_NODE="$CACHE_DIR/node-v${NODE_VERSION}-darwin-arm64/bin/node"
    if ! is_standalone_node "$CACHED_NODE"; then
      mkdir -p "$CACHE_DIR"
      TARBALL="node-v${NODE_VERSION}-darwin-arm64.tar.gz"
      TARBALL_PATH="$CACHE_DIR/$TARBALL"
      NODE_URL="${HI0_NODE_URL:-https://nodejs.org/dist/v${NODE_VERSION}/${TARBALL}}"
      echo "Fetching official standalone Node.js v${NODE_VERSION} (darwin-arm64)..."
      curl -fL --retry 3 --connect-timeout 15 -o "$TARBALL_PATH.tmp" "$NODE_URL"
      mv "$TARBALL_PATH.tmp" "$TARBALL_PATH"
      rm -rf "$CACHE_DIR/node-v${NODE_VERSION}-darwin-arm64"
      tar -xzf "$TARBALL_PATH" -C "$CACHE_DIR" "node-v${NODE_VERSION}-darwin-arm64/bin/node"
      rm -f "$TARBALL_PATH"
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
  pnpm --filter @hi0/wland-hub --prod --legacy deploy "$DEPLOY_TMP/wland-hub" >/dev/null
  cp -R "$ROOT_DIR/packages/wland-hub/dist" "$DEPLOY_TMP/wland-hub/"
  pnpm --filter @hi0/mcp-server --prod --legacy deploy "$DEPLOY_TMP/mcp-server" >/dev/null
  cp -R "$ROOT_DIR/packages/mcp-server/dist" "$DEPLOY_TMP/mcp-server/"
  mv "$DEPLOY_TMP/wland-hub" "$RUNTIME_DIR/packages/wland-hub"
  mv "$DEPLOY_TMP/mcp-server" "$RUNTIME_DIR/packages/mcp-server"
  rm -rf "$DEPLOY_TMP"
  trap - EXIT
  # Strip pnpm package-manager metadata (.modules.yaml embeds builder machine's local storeDir path)
  find "$RUNTIME_DIR" -name '.modules.yaml' -type f -delete
  cp -R "$ROOT_DIR/apps/space-console/dist" "$RUNTIME_DIR/apps/space-console/dist"
  if [[ -d "$ROOT_DIR/skills" ]]; then
    cp -R "$ROOT_DIR/skills" "$RUNTIME_DIR/skills"
  fi
  if [[ -d "$ROOT_DIR/plugins" ]]; then
    cp -R "$ROOT_DIR/plugins" "$RUNTIME_DIR/plugins"
    # Exclude Windows-only plugin manifests from macOS Hi0.app bundle
    find "$RUNTIME_DIR/plugins" -type f -name '*.win32.json' -delete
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

  # Verify embedded standalone Node and bundled MCP stdio entry load cleanly
  "$RUNTIME_DIR/node" --version >/dev/null
  "$RUNTIME_DIR/node" --check "$RUNTIME_DIR/packages/wland-hub/dist/cli.js"
  "$RUNTIME_DIR/node" --check "$RUNTIME_DIR/packages/mcp-server/dist/stdio.js"
  echo "Bundled self-contained runtime ($("$RUNTIME_DIR/node" --version)) into $RUNTIME_DIR"
fi

APP_VERSION="${HI0_VERSION:-$(node -p "require('$ROOT_DIR/package.json').version")}"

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
  <string>app.hi0.space</string>
  <key>CFBundleInfoDictionaryVersion</key>
  <string>6.0</string>
  <key>CFBundleName</key>
  <string>Hi0 Computer</string>
  <key>CFBundleDisplayName</key>
  <string>Hi0 Computer</string>
  <key>LSHasLocalizedDisplayName</key>
  <true/>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>CFBundleShortVersionString</key>
  <string>${APP_VERSION}</string>
  <key>CFBundleVersion</key>
  <string>1</string>
  <key>LSMinimumSystemVersion</key>
  <string>15.0</string>
  <key>LSUIElement</key>
  <true/>
  <key>NSHighResolutionCapable</key>
  <true/>
  <key>NSAppTransportSecurity</key>
  <dict>
    <key>NSAllowsLocalNetworking</key>
    <true/>
  </dict>
</dict>
</plist>
PLIST

# Localized InfoPlist.strings so Finder/Launchpad/Spotlight display "Hi0 Computer"
# while keeping the bundle path at /Applications/Hi0.app for zero-breakage compatibility.
for loc in en zh-Hans; do
  mkdir -p "$RESOURCES_DIR/${loc}.lproj"
  cat > "$RESOURCES_DIR/${loc}.lproj/InfoPlist.strings" <<'STRINGS'
"CFBundleDisplayName" = "Hi0 Computer";
"CFBundleName" = "Hi0 Computer";
STRINGS
done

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
  codesign --force --options runtime --timestamp --sign "$HI0_CODESIGN_IDENTITY" "$APP_DIR"
  if [[ -n "${HI0_NOTARY_PROFILE:-}" ]]; then
    NOTARY_ZIP="$ROOT_DIR/dist/Hi0-notary.zip"
    rm -f "$NOTARY_ZIP"
    ditto -c -k --keepParent "$APP_DIR" "$NOTARY_ZIP"
    xcrun notarytool submit "$NOTARY_ZIP" --keychain-profile "$HI0_NOTARY_PROFILE" --wait
    xcrun stapler staple "$APP_DIR"
    rm -f "$NOTARY_ZIP"
  fi
else
  codesign --force --sign - "$APP_DIR"
fi
echo "Built $APP_DIR"
