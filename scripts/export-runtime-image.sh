#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
IMAGE_REF="${HI0_VM_IMAGE:-hi0-runtime:v1}"
ARCH="${HI0_RUNTIME_ARCH:-arm64}"
# Format: oci | wsl-rootfs | both (default: oci on macOS Apple container, both on Docker)
ENGINE="${HI0_EXPORT_ENGINE:-auto}"
FORMAT="${HI0_EXPORT_FORMAT:-oci}"
# Archive compression: zstd (default) | gzip | none
OCI_COMPRESSION="${HI0_OCI_COMPRESSION:-zstd}"
VERSION="${HI0_RUNTIME_VERSION:-1.1.0}"
BASE_URL="${HI0_RELEASE_BASE_URL:-https://dl.hi0.app/runtime/v1}"
OUT_DIR="${HI0_RELEASE_OUT_DIR:-$ROOT_DIR/dist/release/runtime/v1}"

case "$OCI_COMPRESSION" in
  gzip|zstd|none) ;;
  *)
    echo "Error: unknown HI0_OCI_COMPRESSION '$OCI_COMPRESSION' (expected gzip | zstd | none)" >&2
    exit 1
    ;;
esac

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

if [[ "$OCI_COMPRESSION" == "gzip" ]] && ! command -v gzip >/dev/null 2>&1; then
  echo "Error: required command 'gzip' not found in PATH." >&2
  exit 1
fi
if [[ "$OCI_COMPRESSION" == "zstd" ]] && ! command -v zstd >/dev/null 2>&1; then
  echo "Error: required command 'zstd' not found in PATH." >&2
  exit 1
fi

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
        zstd -T0 -6 -c "$raw_tmp_tar" > "$tmp_tar"
      fi
      rm -f "$raw_tmp_tar"
      CLEANUP_RAW_TMP_TAR=""
    fi
  else
    if [[ "$OCI_COMPRESSION" == "gzip" ]]; then
      docker save "$IMAGE_REF" | gzip -6 > "$tmp_tar"
    elif [[ "$OCI_COMPRESSION" == "zstd" ]]; then
      docker save "$IMAGE_REF" | zstd -T0 -6 -c > "$tmp_tar"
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
    docker export "$cid" | zstd -T0 -6 -c > "$tmp_tar"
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

update_manifest() {
  local platform_key="$1"
  local arch="$2"
  local fmt="$3"
  local comp="$4"
  local url="$5"
  local size_raw="$6"
  local sha256="$7"
  local created_at="$8"

  python3 - "$MANIFEST_PATH" "$IMAGE_REF" "$VERSION" "$platform_key" "$arch" "$fmt" "$comp" "$url" "$size_raw" "$sha256" "$created_at" <<'PY'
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
) = sys.argv[1:12]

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
  both)
    export_oci
    export_wsl_rootfs
    ;;
  *)
    echo "Error: unknown HI0_EXPORT_FORMAT '$FORMAT' (expected oci | wsl-rootfs | both)" >&2
    exit 1
    ;;
esac

echo ""
echo "Updated manifest: $MANIFEST_PATH"
