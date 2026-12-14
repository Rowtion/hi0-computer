#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
IMAGE_REF="${HI0_VM_IMAGE:-hi0-runtime:v1}"
ARCH="${HI0_RUNTIME_ARCH:-arm64}"
# Format: oci | wsl-rootfs | both (default: oci on macOS Apple container, both on Docker)
ENGINE="${HI0_EXPORT_ENGINE:-auto}"
FORMAT="${HI0_EXPORT_FORMAT:-oci}"
VERSION="${HI0_RUNTIME_VERSION:-1.1.0}"
BASE_URL="${HI0_RELEASE_BASE_URL:-https://dl.hi0.app/runtime/v1}"
OUT_DIR="${HI0_RELEASE_OUT_DIR:-$ROOT_DIR/dist/release/runtime/v1}"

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

for req_cmd in python3; do
  if ! command -v "$req_cmd" >/dev/null 2>&1; then
    echo "Error: required command '$req_cmd' not found in PATH." >&2
    exit 1
  fi
done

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

export_oci() {
  local tar_name="${SAFE_STEM}-${ARCH}.tar"
  local tar_path="$OUT_DIR/$tar_name"
  local sha_path="$OUT_DIR/${tar_name}.sha256"
  local tmp_tar="$OUT_DIR/.${tar_name}.tmp.$$"

  echo "==> Exporting OCI archive ($ENGINE): $IMAGE_REF (linux/$ARCH)"
  if [[ "$ENGINE" == "apple-container" ]]; then
    container image save --platform "linux/$ARCH" -o "$tmp_tar" "$IMAGE_REF"
  else
    docker save -o "$tmp_tar" "$IMAGE_REF"
  fi

  local size_bytes sha256 created_at
  size_bytes="$(file_size_bytes "$tmp_tar")"
  sha256="$(compute_sha256 "$tmp_tar")"
  created_at="$(date -u +"%Y-%m-%dT%H:%M:%SZ")"
  printf '%s  %s\n' "$sha256" "$tar_name" > "$sha_path"
  mv -f "$tmp_tar" "$tar_path"

  update_manifest "linux/${ARCH}:oci" "$ARCH" "oci" "none" "${BASE_URL%/}/${tar_name}" "$size_bytes" "$sha256" "$created_at"
  echo "  OCI Archive : $tar_path ($(awk "BEGIN { printf \"%.1f MB\", $size_bytes / 1048576 }"))"
  echo "  OCI SHA-256 : $sha256"
}

export_wsl_rootfs() {
  if [[ "$ENGINE" != "docker" ]]; then
    echo "Error: wsl-rootfs export requires HI0_EXPORT_ENGINE=docker (docker create + docker export)." >&2
    exit 1
  fi
  local tar_name="${SAFE_STEM}-${ARCH}-rootfs.tar.gz"
  local tar_path="$OUT_DIR/$tar_name"
  local sha_path="$OUT_DIR/${tar_name}.sha256"
  local tmp_tar="$OUT_DIR/.${tar_name}.tmp.$$"
  local cid=""

  echo "==> Exporting flat WSL2 rootfs archive (docker export): $IMAGE_REF (linux/$ARCH)"
  cid="$(docker create --platform "linux/$ARCH" "$IMAGE_REF" /bin/true)"
  trap 'if [[ -n "${cid:-}" ]]; then docker rm -f "$cid" >/dev/null 2>&1 || true; fi; rm -f "$tmp_tar"' EXIT
  docker export "$cid" | gzip -6 > "$tmp_tar"
  docker rm -f "$cid" >/dev/null 2>&1 || true
  cid=""
  trap - EXIT

  local size_bytes sha256 created_at
  size_bytes="$(file_size_bytes "$tmp_tar")"
  sha256="$(compute_sha256 "$tmp_tar")"
  created_at="$(date -u +"%Y-%m-%dT%H:%M:%SZ")"
  printf '%s  %s\n' "$sha256" "$tar_name" > "$sha_path"
  mv -f "$tmp_tar" "$tar_path"

  update_manifest "linux/${ARCH}:wsl-rootfs" "$ARCH" "wsl-rootfs" "gzip" "${BASE_URL%/}/${tar_name}" "$size_bytes" "$sha256" "$created_at"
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
