#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "$0")/.." && pwd)"

usage() {
  cat <<'EOF'
Usage: bash scripts/build-linux.sh [options]

Build self-contained Hi0 Computer Linux .AppImage and .deb packages.

Options:
  --arch <x64|arm64>         Target architecture (default: host arch)
  --format <all|appimage|deb>
                             Output format(s) to build (default: all)
  --out-dir <dir>            Output directory (default: <repo>/dist)
  --skip-build               Skip running `pnpm build` before packaging
  -h, --help                 Show this help message

Environment:
  HI0_VERSION                Override package version (default: package.json)
  HI0_NODE_VERSION           Standalone Node.js version (default: .node-version)
  HI0_NODE_BIN               Optional path to a pre-fetched standalone Node binary
  HI0_NODE_URL               Optional override URL for Node.js tarball
  HI0_NODE_SHA256            Optional SHA-256 digest override for Node.js tarball
  HI0_APPIMAGETOOL_BIN       Optional path to appimagetool binary
  HI0_BUILD_CACHE_DIR        Cache directory for downloaded toolchains
  HI0_SKIP_WORKSPACE_BUILD   Set to 1 to skip `pnpm build`
  HI0_UPDATE_PUBLIC_KEY      Ed25519 public key pinned during workspace build
EOF
}

detect_host_arch() {
  case "$(uname -m)" in
    x86_64|amd64) printf '%s\n' "x64" ;;
    aarch64|arm64) printf '%s\n' "arm64" ;;
    *)
      echo "Error: Unsupported Linux host architecture: $(uname -m)" >&2
      exit 1
      ;;
  esac
}

HOST_ARCH="$(detect_host_arch)"
TARGET_ARCH="${HI0_LINUX_ARCH:-$HOST_ARCH}"
FORMAT="${HI0_LINUX_FORMAT:-all}"
OUT_DIR="${HI0_OUT_DIR:-$ROOT_DIR/dist}"
SKIP_BUILD="${HI0_SKIP_WORKSPACE_BUILD:-0}"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --arch)
      [[ $# -ge 2 ]] || { echo "Error: --arch requires a value" >&2; exit 1; }
      TARGET_ARCH="$2"
      shift 2
      ;;
    --arch=*)
      TARGET_ARCH="${1#--arch=}"
      shift
      ;;
    --format)
      [[ $# -ge 2 ]] || { echo "Error: --format requires a value" >&2; exit 1; }
      FORMAT="$2"
      shift 2
      ;;
    --format=*)
      FORMAT="${1#--format=}"
      shift
      ;;
    --out-dir)
      [[ $# -ge 2 ]] || { echo "Error: --out-dir requires a value" >&2; exit 1; }
      OUT_DIR="$2"
      shift 2
      ;;
    --out-dir=*)
      OUT_DIR="${1#--out-dir=}"
      shift
      ;;
    --skip-build)
      SKIP_BUILD="1"
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "Error: Unknown argument: $1" >&2
      usage >&2
      exit 1
      ;;
  esac
done

case "$TARGET_ARCH" in
  x64|amd64|x86_64)
    TARGET_ARCH="x64"
    DEB_ARCH="amd64"
    APPIMAGE_ARCH="x86_64"
    ;;
  arm64|aarch64)
    TARGET_ARCH="arm64"
    DEB_ARCH="arm64"
    APPIMAGE_ARCH="aarch64"
    ;;
  *)
    echo "Error: Unsupported target architecture '${TARGET_ARCH}' (expected x64 or arm64)." >&2
    exit 1
    ;;
esac

case "$HOST_ARCH" in
  x64) HOST_APPIMAGE_ARCH="x86_64" ;;
  arm64) HOST_APPIMAGE_ARCH="aarch64" ;;
esac

case "$FORMAT" in
  all|appimage|deb) ;;
  *)
    echo "Error: Unsupported --format '${FORMAT}' (expected all, appimage, or deb)." >&2
    exit 1
    ;;
esac

trim_ws() {
  local s="$1"
  s="${s#"${s%%[![:space:]]*}"}"
  s="${s%"${s##*[![:space:]]}"}"
  printf '%s' "$s"
}

VERSION="${HI0_VERSION:-$(node -p 'JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8")).version' "$ROOT_DIR/package.json")}"
VERSION="$(trim_ws "${VERSION#v}")"
if [[ -z "$VERSION" ]]; then
  echo "Error: Unable to determine Hi0 version from HI0_VERSION or package.json." >&2
  exit 1
fi

DEFAULT_NODE_VERSION="24.24.0"
if [[ -f "$ROOT_DIR/.node-version" ]]; then
  PINNED_NV="$(trim_ws "$(cat "$ROOT_DIR/.node-version")")"
  if [[ -n "$PINNED_NV" ]]; then
    DEFAULT_NODE_VERSION="${PINNED_NV#v}"
  fi
fi
NODE_VERSION="${HI0_NODE_VERSION:-$DEFAULT_NODE_VERSION}"
CACHE_DIR="${HI0_BUILD_CACHE_DIR:-$HOME/.cache/hi0-build}"

if [[ "$SKIP_BUILD" != "1" ]]; then
  echo "Building workspace packages (version=${VERSION}, target=linux-${TARGET_ARCH})..."
  pnpm --dir "$ROOT_DIR" build
fi

for required_artifact in \
  "$ROOT_DIR/packages/wland-hub/dist/cli.js" \
  "$ROOT_DIR/packages/wland-hub/dist/hi0-cli.js" \
  "$ROOT_DIR/packages/wland-hub/dist/server.js" \
  "$ROOT_DIR/packages/mcp-server/dist/stdio.js" \
  "$ROOT_DIR/apps/space-console/dist/index.html"; do
  if [[ ! -f "$required_artifact" ]]; then
    echo "Error: Missing built workspace artifact: $required_artifact (run pnpm build first)." >&2
    exit 1
  fi
done

is_valid_elf_for_arch() {
  local bin="$1"
  local arch="$2"
  [[ -x "$bin" ]] || return 1
  local magic
  magic="$(od -An -tx1 -N4 "$bin" 2>/dev/null | tr -d ' \n')"
  [[ "$magic" == "7f454c46" ]] || return 1
  if command -v file >/dev/null 2>&1; then
    local info
    info="$(file -b "$bin" 2>/dev/null || true)"
    case "$arch" in
      x64)
        [[ "$info" == *"x86-64"* || "$info" == *"x86_64"* ]] || return 1
        ;;
      arm64)
        [[ "$info" == *"aarch64"* || "$info" == *"ARM aarch64"* ]] || return 1
        ;;
    esac
  fi
  return 0
}

resolve_expected_node_sha256() {
  local version="$1"
  local arch="$2"
  local tarball="$3"
  local node_url="$4"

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

  case "${version}:${arch}:${tarball}" in
    24.24.0:x64:node-v24.24.0-linux-x64.tar.xz)
      printf '%s\n' "e18f625c59096773a08eabc889e41a9b44a265478ca3ad36441b66f8216dde17"
      return 0
      ;;
    24.24.0:arm64:node-v24.24.0-linux-arm64.tar.xz)
      printf '%s\n' "1d72b6c0f94bed300f455af7a57c373b1b899cf6768c51176b336a200db5de31"
      return 0
      ;;
    24.24.0:x64:node-v24.24.0-linux-x64.tar.gz)
      printf '%s\n' "dde10a3a9dc4b3a942ecd0aef322dd9ed3ad869eebe7988cfba8101efd6ea937"
      return 0
      ;;
    24.24.0:arm64:node-v24.24.0-linux-arm64.tar.gz)
      printf '%s\n' "b6f6681e3560e4d61ffbcd6686e25640624276f4b6b28015647bbeee0fb9a5a8"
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

fetch_standalone_node() {
  local node_src="${HI0_NODE_BIN:-}"
  if [[ -n "$node_src" ]]; then
    if is_valid_elf_for_arch "$node_src" "$TARGET_ARCH"; then
      printf '%s\n' "$node_src"
      return 0
    fi
    echo "Warning: HI0_NODE_BIN ($node_src) is not a valid linux-${TARGET_ARCH} ELF binary; falling back to official standalone Node v${NODE_VERSION}." >&2
  fi

  local node_folder="node-v${NODE_VERSION}-linux-${TARGET_ARCH}"
  local tarball="${node_folder}.tar.xz"
  local node_url="${HI0_NODE_URL:-https://nodejs.org/dist/v${NODE_VERSION}/${tarball}}"
  local expected_sha256
  expected_sha256="$(resolve_expected_node_sha256 "$NODE_VERSION" "$TARGET_ARCH" "$tarball" "$node_url")"

  local node_cache_dir="$CACHE_DIR/$node_folder"
  local cached_node="$node_cache_dir/bin/node"
  local digest_marker="$node_cache_dir/.sha256"

  local cache_valid=0
  if is_valid_elf_for_arch "$cached_node" "$TARGET_ARCH" && [[ -f "$digest_marker" ]]; then
    local cached_sha256
    cached_sha256="$(trim_ws "$(cat "$digest_marker" 2>/dev/null || true)" | tr '[:upper:]' '[:lower:]')"
    if [[ "$cached_sha256" == "$expected_sha256" ]]; then
      cache_valid=1
    fi
  fi

  if [[ "$cache_valid" -ne 1 ]]; then
    mkdir -p "$CACHE_DIR"
    local tarball_tmp="$CACHE_DIR/${tarball}.tmp.$$"
    echo "Fetching official standalone Node.js v${NODE_VERSION} (linux-${TARGET_ARCH})..." >&2
    if ! curl -fL --retry 3 --connect-timeout 15 -o "$tarball_tmp" "$node_url"; then
      rm -f "$tarball_tmp"
      exit 1
    fi
    local actual_sha256
    actual_sha256="$(sha256sum "$tarball_tmp" | awk '{print tolower($1)}')"
    if [[ "$actual_sha256" != "$expected_sha256" ]]; then
      rm -f "$tarball_tmp"
      echo "Error: SHA-256 verification failed for ${tarball} (expected ${expected_sha256}, got ${actual_sha256})." >&2
      exit 1
    fi
    echo "Verified Node.js SHA-256 (${actual_sha256})" >&2

    local extract_tmp_dir
    extract_tmp_dir="$(mktemp -d "$CACHE_DIR/${node_folder}.tmp.XXXXXX")"
    if [[ "$tarball" == *.tar.xz ]]; then
      tar -xJf "$tarball_tmp" -C "$extract_tmp_dir" "${node_folder}/bin/node"
    else
      tar -xzf "$tarball_tmp" -C "$extract_tmp_dir" "${node_folder}/bin/node"
    fi
    rm -f "$tarball_tmp"

    if ! is_valid_elf_for_arch "$extract_tmp_dir/${node_folder}/bin/node" "$TARGET_ARCH"; then
      rm -rf "$extract_tmp_dir"
      echo "Error: Extracted Node.js binary is missing or invalid for linux-${TARGET_ARCH}." >&2
      exit 1
    fi

    printf '%s\n' "$expected_sha256" > "$extract_tmp_dir/${node_folder}/.sha256"
    rm -rf "$node_cache_dir"
    mv "$extract_tmp_dir/${node_folder}" "$node_cache_dir"
    rm -rf "$extract_tmp_dir"
  fi

  printf '%s\n' "$cached_node"
}

resolve_appimagetool() {
  if [[ -n "${HI0_APPIMAGETOOL_BIN:-}" && -x "${HI0_APPIMAGETOOL_BIN}" ]]; then
    printf '%s\n' "$HI0_APPIMAGETOOL_BIN"
    return 0
  fi
  if command -v appimagetool >/dev/null 2>&1; then
    command -v appimagetool
    return 0
  fi

  local tool_version="1.9.1"
  local tool_name="appimagetool-${HOST_APPIMAGE_ARCH}.AppImage"
  local tool_url="https://github.com/AppImage/appimagetool/releases/download/${tool_version}/${tool_name}"
  local expected_sha256=""
  case "$HOST_APPIMAGE_ARCH" in
    x86_64)
      expected_sha256="ed4ce84f0d9caff66f50bcca6ff6f35aae54ce8135408b3fa33abfc3cb384eb0"
      ;;
    aarch64)
      expected_sha256="f0837e7448a0c1e4e650a93bb3e85802546e60654ef287576f46c71c126a9158"
      ;;
  esac

  local tool_dir="$CACHE_DIR/appimagetool-${tool_version}-${HOST_APPIMAGE_ARCH}"
  local tool_bin="$tool_dir/${tool_name}"
  local tool_marker="$tool_dir/.sha256"

  local cache_ok=0
  if [[ -x "$tool_bin" && -f "$tool_marker" ]]; then
    local cached_hash
    cached_hash="$(trim_ws "$(cat "$tool_marker" 2>/dev/null || true)" | tr '[:upper:]' '[:lower:]')"
    if [[ "$cached_hash" == "$expected_sha256" ]]; then
      cache_ok=1
    fi
  fi

  if [[ "$cache_ok" -ne 1 ]]; then
    mkdir -p "$tool_dir"
    local tmp_tool="${tool_bin}.tmp.$$"
    echo "Fetching pinned appimagetool v${tool_version} (${HOST_APPIMAGE_ARCH})..." >&2
    if ! curl -fL --retry 3 --connect-timeout 15 -o "$tmp_tool" "$tool_url"; then
      rm -f "$tmp_tool"
      exit 1
    fi
    local actual_hash
    actual_hash="$(sha256sum "$tmp_tool" | awk '{print tolower($1)}')"
    if [[ "$actual_hash" != "$expected_sha256" ]]; then
      rm -f "$tmp_tool"
      echo "Error: SHA-256 verification failed for ${tool_name} (expected ${expected_sha256}, got ${actual_hash})." >&2
      exit 1
    fi
    chmod 0755 "$tmp_tool"
    mv "$tmp_tool" "$tool_bin"
    printf '%s\n' "$expected_sha256" > "$tool_marker"
    echo "Verified appimagetool SHA-256 (${actual_hash})" >&2
  fi

  printf '%s\n' "$tool_bin"
}

write_launcher_script() {
  local dest="$1"
  local install_mode="$2"
  local app_version="$3"

  cat > "$dest" <<EOF
#!/usr/bin/env bash
set -euo pipefail

HI0_INSTALL_MODE="${install_mode}"
export HI0_APP_VERSION="\${HI0_APP_VERSION:-${app_version}}"
export HI0_SHELL_PID="\$\$"

if [[ "\$HI0_INSTALL_MODE" == "appimage" ]]; then
  SCRIPT_DIR="\$(cd "\$(dirname "\$0")" && pwd)"
  APP_ROOT="\${APPDIR:-\$SCRIPT_DIR}"
  RUNTIME_DIR="\$APP_ROOT/usr/lib/hi0/runtime"
  if [[ -n "\${APPIMAGE:-}" ]]; then
    export APPIMAGE
    export HI0_APP_BUNDLE_PATH="\${HI0_APP_BUNDLE_PATH:-\$APPIMAGE}"
  fi
else
  RUNTIME_DIR="/usr/lib/hi0/runtime"
  export HI0_APP_BUNDLE_PATH="\${HI0_APP_BUNDLE_PATH:-/usr/lib/hi0}"
fi

NODE_BIN="\$RUNTIME_DIR/node"
HUB_CLI="\$RUNTIME_DIR/packages/wland-hub/dist/cli.js"
HI0_CLI="\$RUNTIME_DIR/packages/wland-hub/dist/hi0-cli.js"
export HI0_CONSOLE_DIST="\${HI0_CONSOLE_DIST:-\$RUNTIME_DIR/apps/space-console/dist}"

if [[ ! -x "\$NODE_BIN" ]]; then
  echo "Error: Bundled Node.js runtime not found at \$NODE_BIN" >&2
  exit 1
fi

HEADLESS=0
if [[ "\${HI0_NO_BROWSER:-0}" == "1" ]]; then
  HEADLESS=1
fi

if [[ \$# -gt 0 ]]; then
  case "\$1" in
    --version|-v)
      printf 'Hi0 Computer %s\n' "\$HI0_APP_VERSION"
      exit 0
      ;;
    --help|-h)
      cat <<'HELP'
Hi0 Computer — Local-first AI desktop environment

Usage:
  hi0 [options]
  hi0 <doctor|init|uninstall> [args...]

Options:
  --show-window    Start Hi0 Hub and open Space Console in the browser (default)
  --headless       Start Hi0 Hub without opening a browser window
  --version, -v    Print Hi0 Computer version
  --help, -h       Show this help message

Environment:
  HI0_VM_RUNTIME   Container runtime ('docker' default, or 'podman')
  HI0_HUB_PORT     Preferred local Hub port (default: 1108)
  HI0_NO_BROWSER   Set to 1 to skip launching the browser
  HI0_BROWSER_MODE Set to 'xdg-open' to force default browser instead of Chromium --app mode
HELP
      exit 0
      ;;
    doctor|init|uninstall)
      exec "\$NODE_BIN" "\$HI0_CLI" "\$@"
      ;;
  esac
fi

for arg in "\$@"; do
  case "\$arg" in
    --headless)
      HEADLESS=1
      ;;
    --show-window)
      ;;
  esac
done

if ! command -v docker >/dev/null 2>&1 && ! command -v podman >/dev/null 2>&1; then
  echo "[hi0] Note: neither 'docker' nor 'podman' was found on PATH. Install Docker or Podman (HI0_VM_RUNTIME=podman) to run the isolated Linux desktop." >&2
fi

if [[ -z "\${HI0_HUB_SESSION_TOKEN:-}" ]]; then
  HI0_HUB_SESSION_TOKEN="\$("\$NODE_BIN" -e 'process.stdout.write(require("node:crypto").randomBytes(32).toString("hex"))')"
  export HI0_HUB_SESSION_TOKEN
fi

DATA_DIR="\${HI0_DATA_DIR:-\${XDG_DATA_HOME:-\$HOME/.local/share}/hi0}"
mkdir -p "\$DATA_DIR"
STARTUP_LOG="\$(mktemp "\$DATA_DIR/hub-startup.XXXXXX.log")"

HUB_PID=""
cleanup() {
  rm -f "\$STARTUP_LOG" 2>/dev/null || true
  if [[ -n "\$HUB_PID" ]] && kill -0 "\$HUB_PID" 2>/dev/null; then
    kill -TERM "\$HUB_PID" 2>/dev/null || true
    wait "\$HUB_PID" 2>/dev/null || true
  fi
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

"\$NODE_BIN" "\$HUB_CLI" > >(tee "\$STARTUP_LOG") 2>&1 &
HUB_PID="\$!"

HUB_URL=""
PREFERRED_PORT="\${HI0_HUB_PORT:-1108}"
i=0
while [[ "\$i" -lt 150 ]]; do
  if ! kill -0 "\$HUB_PID" 2>/dev/null; then
    echo "[hi0] Hub process exited during startup." >&2
    wait "\$HUB_PID"
    exit \$?
  fi

  if [[ -z "\$HUB_URL" && -s "\$STARTUP_LOG" ]]; then
    PARSED_URL="\$(grep -Eo 'listening on http://[0-9a-zA-Z.:-]+' "\$STARTUP_LOG" | head -n 1 | awk '{print \$3}' || true)"
    if [[ -n "\$PARSED_URL" ]]; then
      HUB_URL="\$PARSED_URL"
    fi
  fi

  CHECK_URL="\${HUB_URL:-http://127.0.0.1:\${PREFERRED_PORT}}"
  if "\$NODE_BIN" -e '
    fetch(process.argv[1] + "/api/health", { signal: AbortSignal.timeout(1000) })
      .then((res) => process.exit(res.ok ? 0 : 1))
      .catch(() => process.exit(1));
  ' "\$CHECK_URL" >/dev/null 2>&1; then
    HUB_URL="\$CHECK_URL"
    break
  fi

  sleep 0.2
  i=\$((i + 1))
done

open_console() {
  local target_url="\$1"
  local mode="\${HI0_BROWSER_MODE:-auto}"

  if [[ "\$mode" != "xdg-open" ]]; then
    local browser
    for browser in chromium chromium-browser google-chrome google-chrome-stable brave-browser; do
      if command -v "\$browser" >/dev/null 2>&1; then
        nohup "\$browser" --app="\$target_url" --class=hi0 >/dev/null 2>&1 &
        return 0
      fi
    done
  fi

  if command -v xdg-open >/dev/null 2>&1; then
    nohup xdg-open "\$target_url" >/dev/null 2>&1 &
    return 0
  fi

  echo "[hi0] Open Space Console in your browser: \$target_url" >&2
  return 0
}

if [[ -n "\$HUB_URL" && "\$HEADLESS" -ne 1 ]]; then
  AUTH_URL="\${HUB_URL}/?sessionToken=\${HI0_HUB_SESSION_TOKEN}"
  open_console "\$AUTH_URL"
fi

wait "\$HUB_PID"
EOF
  chmod 0755 "$dest"
}

write_desktop_file() {
  local dest="$1"
  cat > "$dest" <<'EOF'
[Desktop Entry]
Type=Application
Name=Hi0 Computer
GenericName=AI Desktop Environment
Comment=Local-first AI desktop environment with live voice and isolated Linux micro-VM
Exec=hi0 %U
Icon=hi0
Terminal=false
Categories=Development;
StartupNotify=true
StartupWMClass=hi0
EOF
  chmod 0644 "$dest"
}

to_deb_version() {
  local ver="$1"
  if [[ "$ver" == *-* ]]; then
    printf '%s~%s\n' "${ver%%-*}" "${ver#*-}"
  else
    printf '%s\n' "$ver"
  fi
}

mkdir -p "$OUT_DIR"

WORK_DIR="$(mktemp -d "${TMPDIR:-/tmp}/hi0-linux-build.XXXXXX")"
trap 'rm -rf "$WORK_DIR"' EXIT

STAGE_BASE="$OUT_DIR/Hi0-linux-${TARGET_ARCH}"
RUNTIME_DIR="$STAGE_BASE/runtime"
rm -rf "$STAGE_BASE"
mkdir -p "$RUNTIME_DIR/packages" "$RUNTIME_DIR/apps/space-console"

NODE_SRC="$(fetch_standalone_node)"
cp "$NODE_SRC" "$RUNTIME_DIR/node"
chmod 0755 "$RUNTIME_DIR/node"

echo "Staging @hi0/wland-hub, @hi0/mcp-server, and @hi0/space-console..."
DEPLOY_TMP="$WORK_DIR/deploy"
mkdir -p "$DEPLOY_TMP"
pnpm --dir "$ROOT_DIR" --filter @hi0/wland-hub --prod --legacy deploy "$DEPLOY_TMP/wland-hub" >/dev/null
cp -R "$ROOT_DIR/packages/wland-hub/dist" "$DEPLOY_TMP/wland-hub/"
pnpm --dir "$ROOT_DIR" --filter @hi0/mcp-server --prod --legacy deploy "$DEPLOY_TMP/mcp-server" >/dev/null
cp -R "$ROOT_DIR/packages/mcp-server/dist" "$DEPLOY_TMP/mcp-server/"
mv "$DEPLOY_TMP/wland-hub" "$RUNTIME_DIR/packages/wland-hub"
mv "$DEPLOY_TMP/mcp-server" "$RUNTIME_DIR/packages/mcp-server"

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
  find "$RUNTIME_DIR/plugins" -type f -name '*.win32.json' -delete
fi
if [[ -f "$ROOT_DIR/THIRD_PARTY_NOTICES.md" ]]; then
  cp "$ROOT_DIR/THIRD_PARTY_NOTICES.md" "$RUNTIME_DIR/THIRD_PARTY_NOTICES.md"
fi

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
    print(f"Pruned {removed} external pnpm symlink(s)")
if unlinked:
    print(f"Decoupled {unlinked} pnpm hardlink(s)")
PY

if [[ "$TARGET_ARCH" == "$HOST_ARCH" ]]; then
  echo "Verifying bundled standalone Node.js and Hub boot..."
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
      const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "hi0-linux-boot-"));
      try {
        const hub = await srv.createHubServer({
          port: 0,
          workspaceDir: path.join(tmpRoot, "workspace"),
          baseDataDir: path.join(tmpRoot, "data"),
          staticDir: process.argv[4],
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
      console.error("Bundled Linux runtime boot verification failed:", err);
      process.exit(1);
    });
  ' \
    "$RUNTIME_DIR/packages/wland-hub/dist/server.js" \
    "$RUNTIME_DIR/packages/mcp-server/dist/index.js" \
    "$RUNTIME_DIR/packages/wland-hub/node_modules/@hi0/managed-agent/dist/index.js" \
    "$RUNTIME_DIR/apps/space-console/dist"
fi

ICON_SVG="$ROOT_DIR/apps/mac-shell/Resources/AppIcon.svg"
if [[ ! -f "$ICON_SVG" ]]; then
  echo "Error: Hi0 application icon not found at $ICON_SVG" >&2
  exit 1
fi

if [[ "$FORMAT" == "all" || "$FORMAT" == "appimage" ]]; then
  APPIMAGE_OUT="$OUT_DIR/Hi0-${VERSION}-linux-${TARGET_ARCH}.AppImage"
  APPDIR="$WORK_DIR/Hi0.AppDir"
  mkdir -p "$APPDIR/usr/bin" "$APPDIR/usr/lib/hi0" "$APPDIR/usr/share/applications" "$APPDIR/usr/share/icons/hicolor/scalable/apps"

  cp -a "$RUNTIME_DIR" "$APPDIR/usr/lib/hi0/runtime"
  write_launcher_script "$APPDIR/AppRun" "appimage" "$VERSION"
  ln -sf "../../AppRun" "$APPDIR/usr/bin/hi0"
  write_desktop_file "$APPDIR/hi0.desktop"
  cp "$APPDIR/hi0.desktop" "$APPDIR/usr/share/applications/hi0.desktop"
  cp "$ICON_SVG" "$APPDIR/hi0.svg"
  cp "$ICON_SVG" "$APPDIR/usr/share/icons/hicolor/scalable/apps/hi0.svg"
  ln -sf "hi0.svg" "$APPDIR/.DirIcon"

  APPIMAGETOOL="$(resolve_appimagetool)"
  rm -f "$APPIMAGE_OUT"
  echo "Building AppImage ($APPIMAGE_OUT)..."
  APPIMAGE_EXTRACT_AND_RUN=1 ARCH="$APPIMAGE_ARCH" "$APPIMAGETOOL" --no-appstream "$APPDIR" "$APPIMAGE_OUT"
  chmod 0755 "$APPIMAGE_OUT"

  if ! is_valid_elf_for_arch "$APPIMAGE_OUT" "$TARGET_ARCH"; then
    echo "Error: Generated AppImage is not a valid linux-${TARGET_ARCH} ELF executable: $APPIMAGE_OUT" >&2
    exit 1
  fi
  echo "Built $APPIMAGE_OUT"
fi

if [[ "$FORMAT" == "all" || "$FORMAT" == "deb" ]]; then
  if ! command -v dpkg-deb >/dev/null 2>&1; then
    echo "Error: dpkg-deb is required to build .deb packages." >&2
    exit 1
  fi

  DEB_OUT="$OUT_DIR/Hi0-${VERSION}-linux-${TARGET_ARCH}.deb"
  DEB_ROOT="$WORK_DIR/deb-root"
  mkdir -p \
    "$DEB_ROOT/DEBIAN" \
    "$DEB_ROOT/usr/bin" \
    "$DEB_ROOT/usr/lib/hi0" \
    "$DEB_ROOT/usr/share/applications" \
    "$DEB_ROOT/usr/share/icons/hicolor/scalable/apps" \
    "$DEB_ROOT/usr/share/doc/hi0"

  cp -a "$RUNTIME_DIR" "$DEB_ROOT/usr/lib/hi0/runtime"
  write_launcher_script "$DEB_ROOT/usr/bin/hi0" "deb" "$VERSION"
  write_desktop_file "$DEB_ROOT/usr/share/applications/hi0.desktop"
  cp "$ICON_SVG" "$DEB_ROOT/usr/share/icons/hicolor/scalable/apps/hi0.svg"
  if [[ -f "$ROOT_DIR/THIRD_PARTY_NOTICES.md" ]]; then
    cp "$ROOT_DIR/THIRD_PARTY_NOTICES.md" "$DEB_ROOT/usr/share/doc/hi0/THIRD_PARTY_NOTICES.md"
    chmod 0644 "$DEB_ROOT/usr/share/doc/hi0/THIRD_PARTY_NOTICES.md"
  fi
  if [[ -f "$ROOT_DIR/LICENSE" ]]; then
    cp "$ROOT_DIR/LICENSE" "$DEB_ROOT/usr/share/doc/hi0/copyright"
    chmod 0644 "$DEB_ROOT/usr/share/doc/hi0/copyright"
  fi

  INSTALLED_SIZE_KB="$(du -sk "$DEB_ROOT/usr" | awk '{print $1}')"
  DEB_VERSION="$(to_deb_version "$VERSION")"

  cat > "$DEB_ROOT/DEBIAN/control" <<EOF
Package: hi0
Version: ${DEB_VERSION}
Section: utils
Priority: optional
Architecture: ${DEB_ARCH}
Maintainer: Hi0 Computer <releases@hi0.dev>
Homepage: https://hi0.dev
Recommends: xdg-utils, docker.io | podman
Installed-Size: ${INSTALLED_SIZE_KB}
Description: Hi0 Computer - Local-first AI desktop environment
 Hi0 Computer bundles the local Hub, Space Console, and standalone Node.js
 runtime to run an isolated Linux micro-VM desktop via Docker or Podman.
EOF
  chmod 0644 "$DEB_ROOT/DEBIAN/control"

  cat > "$DEB_ROOT/DEBIAN/postinst" <<'EOF'
#!/bin/sh
set -e
if command -v update-desktop-database >/dev/null 2>&1; then
  update-desktop-database -q /usr/share/applications 2>/dev/null || true
fi
if command -v gtk-update-icon-cache >/dev/null 2>&1; then
  gtk-update-icon-cache -q -t -f /usr/share/icons/hicolor 2>/dev/null || true
fi
EOF
  chmod 0755 "$DEB_ROOT/DEBIAN/postinst"

  cat > "$DEB_ROOT/DEBIAN/postrm" <<'EOF'
#!/bin/sh
set -e
if command -v update-desktop-database >/dev/null 2>&1; then
  update-desktop-database -q /usr/share/applications 2>/dev/null || true
fi
if command -v gtk-update-icon-cache >/dev/null 2>&1; then
  gtk-update-icon-cache -q -t -f /usr/share/icons/hicolor 2>/dev/null || true
fi
EOF
  chmod 0755 "$DEB_ROOT/DEBIAN/postrm"

  rm -f "$DEB_OUT"
  echo "Building Debian package ($DEB_OUT)..."
  dpkg-deb --root-owner-group --build "$DEB_ROOT" "$DEB_OUT"
  echo "Built $DEB_OUT"
fi
