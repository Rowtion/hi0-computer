"""Lightweight stdlib-only OS and socket helpers for Hi0 guest daemons.

Keeps imports strictly to ``os`` and ``socket`` so standalone daemons
(``session_supervisor.py``, ``audio_streamer.py``, ``guest_launcher.py``) avoid
pulling in ``shutil``, HTTP framing modules, or ``json`` during cold start.
"""

from __future__ import annotations

import os
import socket

DEV_SHM_PATH = "/dev/shm"
DEV_SHM_MIN_BYTES = 256 * 1024 * 1024
DEV_SHM_MIN_KB = DEV_SHM_MIN_BYTES // 1024
DISABLE_DEV_SHM_USAGE_FLAG = "--disable-dev-shm-usage"
DISABLE_DEV_SHM_USAGE_ENV = "HI0_DISABLE_DEV_SHM_USAGE"
ELECTRON_BASE_FLAGS: tuple[str, ...] = (
    "--ozone-platform=wayland",
    "--enable-features=UseOzonePlatform",
    "--no-sandbox",
    "--disable-gpu-sandbox",
)


def needs_disable_dev_shm_usage(
    shm_path: str = DEV_SHM_PATH,
    min_bytes: int = DEV_SHM_MIN_BYTES,
) -> bool:
    """Return True when Electron should receive ``--disable-dev-shm-usage``.

    Honors ``HI0_DISABLE_DEV_SHM_USAGE=1`` (force on) and ``=0`` (force off).
    Otherwise verifies that ``shm_path`` is a writable directory with at least
    ``min_bytes`` (default 256 MiB) total capacity via ``os.statvfs``.
    Never raises on missing or inaccessible ``shm_path``.
    """
    override = os.environ.get(DISABLE_DEV_SHM_USAGE_ENV, "").strip()
    if override == "1":
        return True
    if override == "0":
        return False
    try:
        if not os.path.isdir(shm_path) or not os.access(shm_path, os.W_OK | os.X_OK):
            return True
        st = os.statvfs(shm_path)
    except (OSError, AttributeError):
        return True
    block_size = st.f_frsize or st.f_bsize
    return (block_size * st.f_blocks) < min_bytes


def get_electron_auto_flags(
    shm_path: str = DEV_SHM_PATH,
    min_bytes: int = DEV_SHM_MIN_BYTES,
) -> tuple[str, ...]:
    """Return runtime Electron flags, gating ``--disable-dev-shm-usage`` on ``/dev/shm``."""
    if needs_disable_dev_shm_usage(shm_path=shm_path, min_bytes=min_bytes):
        return (*ELECTRON_BASE_FLAGS, DISABLE_DEV_SHM_USAGE_FLAG)
    return ELECTRON_BASE_FLAGS


def build_electron_shm_wrapper_lines(quoted_cmd: str) -> list[str]:
    """Return ``set -euo pipefail``-safe bash lines gating ``--disable-dev-shm-usage``."""
    return [
        "_hi0_disable_shm=0",
        f'if [[ "${{{DISABLE_DEV_SHM_USAGE_ENV}:-}}" == "1" ]]; then',
        "  _hi0_disable_shm=1",
        f'elif [[ "${{{DISABLE_DEV_SHM_USAGE_ENV}:-}}" != "0" ]]; then',
        "  _hi0_shm_kb=0",
        f'  if [[ -d "{DEV_SHM_PATH}" && -w "{DEV_SHM_PATH}" && -x "{DEV_SHM_PATH}" ]] && _hi0_df_out="$(df -Pk "{DEV_SHM_PATH}" 2>/dev/null)"; then',
        "    while IFS= read -r _hi0_df_line; do",
        '      read -r _ _hi0_kb _ <<< "$_hi0_df_line" || true',
        '      if [[ "${_hi0_kb:-}" =~ ^[0-9]+$ ]]; then',
        '        _hi0_shm_kb="$_hi0_kb"',
        "      fi",
        '    done <<< "$_hi0_df_out"',
        "  fi",
        f"  if (( _hi0_shm_kb < {DEV_SHM_MIN_KB} )); then",
        "    _hi0_disable_shm=1",
        "  fi",
        "fi",
        "if (( _hi0_disable_shm )); then",
        '  for _hi0_arg in "$@"; do',
        f'    if [[ "$_hi0_arg" == "{DISABLE_DEV_SHM_USAGE_FLAG}" ]]; then',
        "      _hi0_disable_shm=0",
        "      break",
        "    fi",
        "  done",
        "fi",
        "if (( _hi0_disable_shm )); then",
        f'  exec {quoted_cmd} {DISABLE_DEV_SHM_USAGE_FLAG} "$@"',
        "fi",
        f'exec {quoted_cmd} "$@"',
    ]


def which_executable(name: str) -> str | None:
    """Lightweight POSIX PATH lookup avoiding eager shutil import."""
    if not name:
        return None
    if os.sep in name:
        return name if os.path.isfile(name) and os.access(name, os.X_OK) else None
    path_env = os.environ.get("PATH")
    if path_env is None:
        path_env = os.defpath
    if not path_env:
        return None
    for directory in path_env.split(os.pathsep):
        candidate = os.path.join(directory or ".", name)
        if os.path.isfile(candidate) and os.access(candidate, os.X_OK):
            return candidate
    return None


def probe_unix_socket(path: str, timeout: float = 0.25) -> bool:
    """Return True if an AF_UNIX stream socket at ``path`` actively accepts connections."""
    if not path:
        return False
    try:
        with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as sock:
            sock.settimeout(timeout)
            sock.connect(path)
            return True
    except OSError:
        return False
