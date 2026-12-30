#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
IMAGE_REF="${HI0_VM_IMAGE:-hi0-runtime:v1}"
ARCH="${HI0_RUNTIME_ARCH:-arm64}"
# Format: oci | wsl-rootfs | wsl-vhdx | both | all (default: oci on macOS Apple container)
ENGINE="${HI0_EXPORT_ENGINE:-auto}"
FORMAT="${HI0_EXPORT_FORMAT:-oci}"
# Archive compression for OCI, WSL2 rootfs & WSL2 VHDX: zstd (default) | gzip | none
OCI_COMPRESSION="${HI0_OCI_COMPRESSION:-zstd}"
# zstd compression level (1-19; default 6 for fast local builds, 19 for release packaging)
ZSTD_LEVEL="${HI0_ZSTD_LEVEL:-6}"
# Virtual disk size in MiB for dynamic ext4.vhdx (sparse on disk)
VHDX_SIZE_MB="${HI0_VHDX_SIZE_MB:-32768}"
VERSION="${HI0_RUNTIME_VERSION:-1.1.0}"
BASE_URL="${HI0_RELEASE_BASE_URL:-https://dl.hi0.dev/runtime/v1}"
OUT_DIR="${HI0_RELEASE_OUT_DIR:-$ROOT_DIR/dist/release/runtime/v1}"

case "$OCI_COMPRESSION" in
  gzip|zstd|none) ;;
  *)
    echo "Error: unknown HI0_OCI_COMPRESSION '$OCI_COMPRESSION' (expected gzip | zstd | none)" >&2
    exit 1
    ;;
esac

if [[ "$OCI_COMPRESSION" == "zstd" ]]; then
  if [[ ! "$ZSTD_LEVEL" =~ ^[1-9][0-9]*$ ]] || (( ZSTD_LEVEL < 1 || ZSTD_LEVEL > 19 )); then
    echo "Error: invalid HI0_ZSTD_LEVEL '$ZSTD_LEVEL' (expected integer 1-19)" >&2
    exit 1
  fi
fi

if [[ "$ENGINE" == "auto" ]]; then
  if command -v container >/dev/null 2>&1 && container image inspect "$IMAGE_REF" >/dev/null 2>&1; then
    ENGINE="apple-container"
  elif command -v docker >/dev/null 2>&1; then
    ENGINE="docker"
  else
    echo "Error: neither 'container' nor 'docker' CLI found in PATH." >&2
    exit 1
  fi
fi

if ! command -v python3 >/dev/null 2>&1; then
  echo "Error: required command 'python3' not found in PATH." >&2
  exit 1
fi

if [[ "$FORMAT" == "oci" || "$FORMAT" == "wsl-rootfs" || "$FORMAT" == "wsl-vhdx" || "$FORMAT" == "both" || "$FORMAT" == "all" ]]; then
  if [[ "$OCI_COMPRESSION" == "gzip" ]] && ! command -v gzip >/dev/null 2>&1; then
    echo "Error: required command 'gzip' not found in PATH." >&2
    exit 1
  fi
  if [[ "$OCI_COMPRESSION" == "zstd" ]] && ! command -v zstd >/dev/null 2>&1; then
    echo "Error: required command 'zstd' not found in PATH." >&2
    exit 1
  fi
fi

resolve_sbin_cmd() {
  local name="$1"
  if command -v "$name" >/dev/null 2>&1; then
    command -v "$name"
    return 0
  fi
  if [[ -x "/sbin/$name" ]]; then
    printf '%s\n' "/sbin/$name"
    return 0
  fi
  if [[ -x "/usr/sbin/$name" ]]; then
    printf '%s\n' "/usr/sbin/$name"
    return 0
  fi
  return 1
}

run_root() {
  if [[ "$(id -u)" -eq 0 ]]; then
    "$@"
  elif command -v sudo >/dev/null 2>&1 && sudo -n true 2>/dev/null; then
    sudo "$@"
  elif [[ "${HI0_ALLOW_UNPRIVILEGED_VHDX_TEST:-0}" == "1" ]]; then
    "$@"
  else
    echo "Error: wsl-vhdx export requires root privileges or passwordless sudo (-n) to preserve root ownership and setuid bits." >&2
    exit 1
  fi
}

compute_sha256() {
  local f="$1"
  if command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$f" | awk '{print $1}'
  else
    sha256sum "$f" | awk '{print $1}'
  fi
}

file_size_bytes() {
  local f="$1"
  stat -f%z "$f" 2>/dev/null || stat -c%s "$f"
}

SAFE_STEM="$(printf '%s' "$IMAGE_REF" | tr ':/' '--')"
MANIFEST_PATH="$OUT_DIR/manifest.json"
mkdir -p "$OUT_DIR"

CLEANUP_TMP_TAR=""
CLEANUP_RAW_TMP_TAR=""
CLEANUP_CONTAINER_ID=""
CLEANUP_VHDX_WORK_DIR=""

cleanup_exports() {
  if [[ -n "$CLEANUP_CONTAINER_ID" ]]; then
    docker rm -f "$CLEANUP_CONTAINER_ID" >/dev/null 2>&1 || true
    CLEANUP_CONTAINER_ID=""
  fi
  if [[ -n "$CLEANUP_TMP_TAR" ]]; then
    rm -f "$CLEANUP_TMP_TAR"
    CLEANUP_TMP_TAR=""
  fi
  if [[ -n "$CLEANUP_RAW_TMP_TAR" ]]; then
    rm -f "$CLEANUP_RAW_TMP_TAR"
    CLEANUP_RAW_TMP_TAR=""
  fi
  if [[ -n "$CLEANUP_VHDX_WORK_DIR" ]]; then
    run_root rm -rf "$CLEANUP_VHDX_WORK_DIR" 2>/dev/null || rm -rf "$CLEANUP_VHDX_WORK_DIR" 2>/dev/null || true
    CLEANUP_VHDX_WORK_DIR=""
  fi
}
trap cleanup_exports EXIT

export_oci() {
  local ext="tar.gz"
  if [[ "$OCI_COMPRESSION" == "zstd" ]]; then
    ext="tar.zst"
  elif [[ "$OCI_COMPRESSION" == "none" ]]; then
    ext="tar"
  fi

  local tar_name="${SAFE_STEM}-${ARCH}.${ext}"
  local tar_path="$OUT_DIR/$tar_name"
  local sha_path="$OUT_DIR/${tar_name}.sha256"
  local tmp_tar="$OUT_DIR/.${tar_name}.tmp.$$"
  local raw_tmp_tar="$OUT_DIR/.${SAFE_STEM}-${ARCH}.raw.tmp.$$"

  CLEANUP_TMP_TAR="$tmp_tar"
  CLEANUP_RAW_TMP_TAR="$raw_tmp_tar"

  echo "==> Exporting OCI archive ($ENGINE, compression=$OCI_COMPRESSION): $IMAGE_REF (linux/$ARCH)"
  if [[ "$ENGINE" == "apple-container" ]]; then
    if [[ "$OCI_COMPRESSION" == "none" ]]; then
      container image save --platform "linux/$ARCH" -o "$tmp_tar" "$IMAGE_REF"
    else
      container image save --platform "linux/$ARCH" -o "$raw_tmp_tar" "$IMAGE_REF"
      if [[ "$OCI_COMPRESSION" == "gzip" ]]; then
        gzip -6 -c "$raw_tmp_tar" > "$tmp_tar"
      else
        zstd -T0 "-${ZSTD_LEVEL}" -c "$raw_tmp_tar" > "$tmp_tar"
      fi
      rm -f "$raw_tmp_tar"
      CLEANUP_RAW_TMP_TAR=""
    fi
  else
    if [[ "$OCI_COMPRESSION" == "gzip" ]]; then
      docker save "$IMAGE_REF" | gzip -6 > "$tmp_tar"
    elif [[ "$OCI_COMPRESSION" == "zstd" ]]; then
      docker save "$IMAGE_REF" | zstd -T0 "-${ZSTD_LEVEL}" -c > "$tmp_tar"
    else
      docker save -o "$tmp_tar" "$IMAGE_REF"
    fi
  fi

  local size_bytes sha256 created_at
  size_bytes="$(file_size_bytes "$tmp_tar")"
  sha256="$(compute_sha256 "$tmp_tar")"
  created_at="$(date -u +"%Y-%m-%dT%H:%M:%SZ")"
  printf '%s  %s\n' "$sha256" "$tar_name" > "$sha_path"
  mv -f "$tmp_tar" "$tar_path"
  CLEANUP_TMP_TAR=""
  CLEANUP_RAW_TMP_TAR=""

  update_manifest "linux/${ARCH}:oci" "$ARCH" "oci" "$OCI_COMPRESSION" "${BASE_URL%/}/${tar_name}" "$size_bytes" "$sha256" "$created_at"
  echo "  OCI Archive : $tar_path ($(awk "BEGIN { printf \"%.1f MB\", $size_bytes / 1048576 }"))"
  echo "  OCI SHA-256 : $sha256"
}

export_wsl_rootfs() {
  if [[ "$ENGINE" != "docker" ]]; then
    echo "Error: wsl-rootfs export requires HI0_EXPORT_ENGINE=docker (docker create + docker export)." >&2
    exit 1
  fi
  local ext="tar.zst"
  if [[ "$OCI_COMPRESSION" == "gzip" ]]; then
    ext="tar.gz"
  elif [[ "$OCI_COMPRESSION" == "none" ]]; then
    ext="tar"
  fi
  local tar_name="${SAFE_STEM}-${ARCH}-rootfs.${ext}"
  local tar_path="$OUT_DIR/$tar_name"
  local sha_path="$OUT_DIR/${tar_name}.sha256"
  local tmp_tar="$OUT_DIR/.${tar_name}.tmp.$$"
  local cid=""

  CLEANUP_TMP_TAR="$tmp_tar"

  echo "==> Exporting flat WSL2 rootfs archive (docker export, compression=$OCI_COMPRESSION): $IMAGE_REF (linux/$ARCH)"
  cid="$(docker create --platform "linux/$ARCH" "$IMAGE_REF" /bin/true)"
  CLEANUP_CONTAINER_ID="$cid"
  if [[ "$OCI_COMPRESSION" == "zstd" ]]; then
    docker export "$cid" | zstd -T0 "-${ZSTD_LEVEL}" -c > "$tmp_tar"
  elif [[ "$OCI_COMPRESSION" == "gzip" ]]; then
    docker export "$cid" | gzip -6 > "$tmp_tar"
  else
    docker export -o "$tmp_tar" "$cid"
  fi
  docker rm -f "$cid" >/dev/null 2>&1 || true
  CLEANUP_CONTAINER_ID=""
  cid=""

  local size_bytes sha256 created_at
  size_bytes="$(file_size_bytes "$tmp_tar")"
  sha256="$(compute_sha256 "$tmp_tar")"
  created_at="$(date -u +"%Y-%m-%dT%H:%M:%SZ")"
  printf '%s  %s\n' "$sha256" "$tar_name" > "$sha_path"
  mv -f "$tmp_tar" "$tar_path"
  CLEANUP_TMP_TAR=""

  update_manifest "linux/${ARCH}:wsl-rootfs" "$ARCH" "wsl-rootfs" "$OCI_COMPRESSION" "${BASE_URL%/}/${tar_name}" "$size_bytes" "$sha256" "$created_at"
  echo "  WSL2 Rootfs : $tar_path ($(awk "BEGIN { printf \"%.1f MB\", $size_bytes / 1048576 }"))"
  echo "  WSL2 SHA-256: $sha256"
}

verify_ext4_wsl_conf() {
  local raw_img="$1"
  local debugfs_bin="$2"
  local wsl_conf_content
  if ! wsl_conf_content="$("$debugfs_bin" -R "cat /etc/wsl.conf" "$raw_img" 2>/dev/null)"; then
    echo "Error: failed to read /etc/wsl.conf from generated ext4 image $raw_img" >&2
    exit 1
  fi
  if [[ -z "$wsl_conf_content" ]]; then
    echo "Error: /etc/wsl.conf is missing or empty inside generated ext4 image $raw_img" >&2
    exit 1
  fi
  python3 - "$wsl_conf_content" <<'PY'
import configparser, sys

raw = sys.argv[1]
cfg = configparser.ConfigParser()
cfg.read_string(raw)

def assert_false(section: str, key: str) -> None:
    if not cfg.has_section(section):
        raise SystemExit(f"Error: /etc/wsl.conf missing [{section}] section")
    val = cfg.get(section, key, fallback="").strip().lower()
    if val != "false":
        raise SystemExit(f"Error: /etc/wsl.conf [{section}] {key} must be 'false', got {val!r}")

assert_false("automount", "enabled")
assert_false("interop", "enabled")
assert_false("interop", "appendWindowsPath")
print("  Verified /etc/wsl.conf hardening inside ext4 image (automount=false, interop=false, appendWindowsPath=false)")
PY
}

export_wsl_vhdx() {
  if [[ "$ENGINE" != "docker" ]]; then
    echo "Error: wsl-vhdx export requires HI0_EXPORT_ENGINE=docker (docker create + docker export)." >&2
    exit 1
  fi

  local mke2fs_bin debugfs_bin
  if ! mke2fs_bin="$(resolve_sbin_cmd mke2fs)"; then
    echo "Error: required command 'mke2fs' (e2fsprogs) not found in PATH or /sbin:/usr/sbin." >&2
    exit 1
  fi
  if ! debugfs_bin="$(resolve_sbin_cmd debugfs)"; then
    echo "Error: required command 'debugfs' (e2fsprogs) not found in PATH or /sbin:/usr/sbin." >&2
    exit 1
  fi
  if ! command -v qemu-img >/dev/null 2>&1; then
    echo "Error: required command 'qemu-img' (qemu-utils) not found in PATH." >&2
    exit 1
  fi

  local ext="vhdx.zst"
  if [[ "$OCI_COMPRESSION" == "gzip" ]]; then
    ext="vhdx.gz"
  elif [[ "$OCI_COMPRESSION" == "none" ]]; then
    ext="vhdx"
  fi

  local vhdx_name="${SAFE_STEM}-${ARCH}.${ext}"
  local vhdx_path="$OUT_DIR/$vhdx_name"
  local sha_path="$OUT_DIR/${vhdx_name}.sha256"
  local tmp_vhdx_out="$OUT_DIR/.${vhdx_name}.tmp.$$"
  local work_dir rootfs_dir raw_img tmp_vhdx cid=""
  work_dir="$(mktemp -d "${TMPDIR:-/tmp}/hi0-vhdx-export.XXXXXX")"
  rootfs_dir="$work_dir/rootfs"
  raw_img="$work_dir/ext4.raw"
  tmp_vhdx="$work_dir/ext4.vhdx"
  mkdir -p "$rootfs_dir"

  CLEANUP_TMP_TAR="$tmp_vhdx_out"
  CLEANUP_VHDX_WORK_DIR="$work_dir"

  echo "==> Exporting sparse WSL2 ext4.${ext} ($IMAGE_REF, linux/$ARCH, compression=$OCI_COMPRESSION)"
  cid="$(docker create --platform "linux/$ARCH" "$IMAGE_REF" /bin/true)"
  CLEANUP_CONTAINER_ID="$cid"
  docker export "$cid" | run_root tar --numeric-owner -xpf - -C "$rootfs_dir"
  docker rm -f "$cid" >/dev/null 2>&1 || true
  CLEANUP_CONTAINER_ID=""
  cid=""

  local rootfs_mb target_mb
  rootfs_mb="$(run_root du -sm "$rootfs_dir" | awk '{print $1}')"
  target_mb="$VHDX_SIZE_MB"
  if [[ "$rootfs_mb" =~ ^[0-9]+$ ]] && (( rootfs_mb + 2048 > target_mb )); then
    target_mb=$(( rootfs_mb + 2048 ))
  fi

  truncate -s "${target_mb}M" "$raw_img"
  run_root "$mke2fs_bin" -t ext4 -d "$rootfs_dir" -L hi0-runtime -m 1 -F "$raw_img" >/dev/null
  if [[ "$(id -u)" -ne 0 ]]; then
    run_root chown "$(id -u):$(id -g)" "$raw_img" 2>/dev/null || true
  fi
  run_root rm -rf "$rootfs_dir"

  verify_ext4_wsl_conf "$raw_img" "$debugfs_bin"

  qemu-img convert -f raw -O vhdx -o subformat=dynamic "$raw_img" "$tmp_vhdx"
  rm -f "$raw_img"

  local uncompressed_size_bytes size_bytes sha256 created_at
  uncompressed_size_bytes="$(file_size_bytes "$tmp_vhdx")"
  if [[ "$OCI_COMPRESSION" == "zstd" ]]; then
    zstd -T0 "-${ZSTD_LEVEL}" -c "$tmp_vhdx" > "$tmp_vhdx_out"
    rm -f "$tmp_vhdx"
  elif [[ "$OCI_COMPRESSION" == "gzip" ]]; then
    gzip -6 -c "$tmp_vhdx" > "$tmp_vhdx_out"
    rm -f "$tmp_vhdx"
  else
    mv -f "$tmp_vhdx" "$tmp_vhdx_out"
  fi

  size_bytes="$(file_size_bytes "$tmp_vhdx_out")"
  sha256="$(compute_sha256 "$tmp_vhdx_out")"
  created_at="$(date -u +"%Y-%m-%dT%H:%M:%SZ")"
  printf '%s  %s\n' "$sha256" "$vhdx_name" > "$sha_path"
  mv -f "$tmp_vhdx_out" "$vhdx_path"
  CLEANUP_TMP_TAR=""
  rm -rf "$work_dir"
  CLEANUP_VHDX_WORK_DIR=""

  update_manifest "linux/${ARCH}:wsl-vhdx" "$ARCH" "wsl-vhdx" "$OCI_COMPRESSION" "${BASE_URL%/}/${vhdx_name}" "$size_bytes" "$sha256" "$created_at" "$uncompressed_size_bytes"
  echo "  WSL2 VHDX   : $vhdx_path ($(awk "BEGIN { printf \"%.1f MB\", $size_bytes / 1048576 }"), uncompressed $(awk "BEGIN { printf \"%.1f MB\", $uncompressed_size_bytes / 1048576 }"))"
  echo "  WSL2 SHA-256: $sha256"
}

update_manifest() {
  local platform_key="$1"
  local arch="$2"
  local fmt="$3"
  local comp="$4"
  local url="$5"
  local size_raw="$6"
  local sha256="$7"
  local created_at="$8"
  local uncompressed_size_raw="${9:-}"

  python3 - "$MANIFEST_PATH" "$IMAGE_REF" "$VERSION" "$platform_key" "$arch" "$fmt" "$comp" "$url" "$size_raw" "$sha256" "$created_at" "$uncompressed_size_raw" <<'PY'
import json, os, sys

(
    manifest_path,
    image_ref,
    version,
    platform_key,
    arch,
    fmt,
    comp,
    url,
    size_raw,
    sha256,
    created_at,
    uncompressed_size_raw,
) = sys.argv[1:13]

payload = {}
if os.path.isfile(manifest_path):
    try:
        with open(manifest_path, "r", encoding="utf-8") as f:
            payload = json.load(f)
    except Exception:
        payload = {}

entry = {
    "image": image_ref,
    "arch": arch,
    "format": fmt,
    "version": version,
    "url": url,
    "mirrors": [],
    "sizeBytes": int(size_raw),
    "sha256": sha256,
    "compression": comp,
    "createdAt": created_at,
}
if uncompressed_size_raw:
    entry["uncompressedSizeBytes"] = int(uncompressed_size_raw)

# Preserve legacy top-level fields for macOS arm64 OCI backward compatibility
if platform_key == "linux/arm64:oci" or not payload.get("url"):
    payload.update(entry)

platforms = payload.get("platforms")
if not isinstance(platforms, dict):
    platforms = {}
platforms[platform_key] = entry
payload["platforms"] = platforms

tmp = f"{manifest_path}.tmp.{os.getpid()}"
with open(tmp, "w", encoding="utf-8") as f:
    json.dump(payload, f, indent=2)
    f.write("\n")
os.replace(tmp, manifest_path)
PY
}

case "$FORMAT" in
  oci)
    export_oci
    ;;
  wsl-rootfs)
    export_wsl_rootfs
    ;;
  wsl-vhdx)
    export_wsl_vhdx
    ;;
  both)
    export_oci
    export_wsl_rootfs
    ;;
  all)
    export_oci
    export_wsl_rootfs
    export_wsl_vhdx
    ;;
  *)
    echo "Error: unknown HI0_EXPORT_FORMAT '$FORMAT' (expected oci | wsl-rootfs | wsl-vhdx | both | all)" >&2
    exit 1
    ;;
esac

echo ""
echo "Updated manifest: $MANIFEST_PATH"
