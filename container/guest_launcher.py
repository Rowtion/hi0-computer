#!/usr/bin/env python3
"""Minimal guest app launcher & AT-SPI2 / dev-port bridge for Hi0 App Runtime."""

from __future__ import annotations

import atexit
import contextlib
import json
import os
import re
import signal
import socket
import stat
import sys
import threading
import time

try:
    import pwd
except ImportError:
    pwd = None  # type: ignore[assignment]

_SELF_DIR = os.path.dirname(os.path.abspath(__file__))
if _SELF_DIR not in sys.path:
    sys.path.insert(0, _SELF_DIR)

from hi0_guest.http_lite import (
    CLIENT_SOCKET_TIMEOUT_SEC,
    DEFAULT_LAUNCHER_BACKEND_SOCKET,
    MAX_CLIPBOARD_IMAGE_BYTES,
    MAX_JSON_BODY_BYTES,
    LiteHTTPRequestHandler,
    ThreadingHTTPServer,
    ThreadingUnixStreamHTTPServer,
    init_launcher_token,
    reset_launcher_token_cache,  # noqa: F401
)
from hi0_guest.http_lite import (
    connect_guest_loopback as _connect_guest_loopback,
)
from hi0_guest.http_lite import (
    read_token_file_no_symlink as _read_token_file_no_symlink,  # noqa: F401
)

WAYLAND_PROBE_TIMEOUT_SEC = 0.25
MAX_CLIPBOARD_TEXT_BYTES = 1024 * 1024  # 1 MiB UTF-8 text clipboard cap
MAX_CLIPBOARD_TYPES_BYTES = 64 * 1024  # 64 KiB cap for wl-paste --list-types
PNG_SIGNATURE = b"\x89PNG\r\n\x1a\n"
CLIPBOARD_WRITE_TIMEOUT_SEC = 2.5

PROC_ROOT = "/proc"
DPKG_STATUS_PATH = "/var/lib/dpkg/status"
RUNTIME_DIR = "/run/hi0-gui"
WAYLAND_SOCKET = os.path.join(RUNTIME_DIR, "wayland-0")
GPU_STATUS_PATH = os.path.join(RUNTIME_DIR, "gpu.json")
WORKSPACE_DIR = "/workspace"
LOG_DIR = "/tmp"

DEFAULT_THEMES_DIR = "/usr/local/lib/hi0/themes"
LOCAL_THEMES_DIR = os.path.join(os.path.dirname(os.path.abspath(__file__)), "configs")
FIREWALL_STATUS_PATH = "/run/hi0-firewall.json"
_LAUNCHER_TOKEN_ENV_KEYS: tuple[str, ...] = (
    "HI0_LAUNCHER_TOKEN",
    "HI0_LAUNCHER_TOKEN_FILE",
    "HI0_LAUNCHER_TOKEN_FD",
    "HI0_LAUNCHER_TOKEN_UNLINK",
    "HI0_LAUNCHER_BACKEND_SOCKET",
)
_LAUNCHER_TOKEN: str | None = None
_LAUNCHER_TOKEN_LOCK = threading.Lock()
DESKTOP_APP_DIRS = [
    "/usr/share/applications",
    "/home/guiuser/.local/share/applications",
    "/opt/hi0-apps/user/applications",
]
USER_APPS_DIR = "/opt/hi0-apps/user"
ALLOWED_DIRECT_LAUNCH_ROOTS = (
    os.path.join(USER_APPS_DIR, "apps"),
    os.path.join(USER_APPS_DIR, "bin"),
)
ELECTRON_MARKERS = (
    "resources.pak",
    "chrome-sandbox",
    "libffmpeg.so",
    "snapshot_blob.bin",
)
ELECTRON_AUTO_FLAGS: tuple[str, ...] = (
    "--ozone-platform=wayland",
    "--enable-features=UseOzonePlatform",
    "--no-sandbox",
    "--disable-gpu-sandbox",
    "--disable-dev-shm-usage",
)

BUILTIN_APPS: tuple[dict, ...] = (
    {
        "id": "foot",
        "title": "终端",
        "kind": "builtin",
        "pkg": "foot",
        "bin": "foot",
        "args": ["--working-directory=/workspace"],
        "wmAppIds": ["foot"],
        "category": "dev",
        "description": "轻量系统命令行终端",
        "pinnedInDock": True,
        "preinstalled": True,
    },
)

PKG_NAME_RE = re.compile(r"^[a-z0-9][a-z0-9+.-]{1,63}$")
SAFE_SLUG_RE = re.compile(r"^[a-z0-9][a-z0-9._-]{0,63}$")
APP_ICON_ID_RE = re.compile(r"^[a-zA-Z0-9._-]{1,64}$")
APP_ICON_MAX_BYTES = 512 * 1024
APP_ICON_EXT_ORDER: tuple[str, ...] = ("svg", "png", "webp", "jpg")
APP_ICON_MIME_TYPES: dict[str, str] = {
    "svg": "image/svg+xml",
    "png": "image/png",
    "webp": "image/webp",
    "jpg": "image/jpeg",
}
APP_ICON_ALIASES: dict[str, tuple[str, ...]] = {
    "eog": ("org.gnome.eog", "eog", "image-x-generic"),
    "loupe": ("org.gnome.Loupe", "loupe", "image-x-generic"),
    "gnome-text-editor": (
        "org.gnome.TextEditor",
        "gnome-text-editor",
        "accessories-text-editor",
    ),
    "papers": (
        "org.gnome.Papers",
        "papers",
        "org.gnome.Evince",
        "accessories-document-viewer",
    ),
    "celluloid": (
        "io.github.celluloid_player.Celluloid",
        "celluloid",
        "multimedia-video-player",
    ),
    "mousepad": ("org.xfce.mousepad", "mousepad", "accessories-text-editor"),
    "galculator": ("galculator", "accessories-calculator"),
    "ristretto": ("org.xfce.ristretto", "ristretto", "image-x-generic"),
    "footclient": ("foot",),
}
APP_ICON_SEARCH_DIRS: tuple[str, ...] = (
    "/opt/hi0-apps/user/icons",
    "/home/guiuser/.local/share/icons",
    "/usr/share/icons/hicolor/scalable/apps",
    "/usr/share/icons/hicolor/256x256/apps",
    "/usr/share/icons/hicolor/128x128/apps",
    "/usr/share/icons/hicolor/96x96/apps",
    "/usr/share/icons/hicolor/64x64/apps",
    "/usr/share/icons/hicolor/48x48/apps",
    "/usr/share/icons/Adwaita/scalable/apps",
    "/usr/share/icons/Adwaita/scalable/places",
    "/usr/share/pixmaps",
)
APP_ICON_ALLOWED_ROOTS: tuple[str, ...] = (
    "/opt/hi0-apps/user",
    "/home/guiuser/.local/share/icons",
    "/usr/share/icons",
    "/usr/share/pixmaps",
    "/usr/local/share/icons",
    "/usr/local/share/pixmaps",
)
DESKTOP_FIELD_CODE_RE = re.compile(r"^%[fFuUdDnNickvm]$")
GENERIC_DESKTOP_CATEGORIES = {
    "application",
    "gtk",
    "qt",
    "gnome",
    "kde",
    "xfce",
    "lxde",
    "lxqt",
    "x-xfce",
    "x-gnome",
    "core",
}


def ensure_workspace_subdirs() -> None:
    """Create standard workspace subdirectories without altering existing host file permissions."""
    for path in (
        os.path.join(WORKSPACE_DIR, "input"),
        os.path.join(WORKSPACE_DIR, "downloads"),
        os.path.join(WORKSPACE_DIR, "out"),
    ):
        try:
            os.makedirs(path, exist_ok=True)
        except OSError:
            pass


def read_gpu_status() -> dict:
    """Read WSL2 /dev/dxg DirectX 12 vGPU probe status with runtime env & fallback awareness."""
    mode = (os.environ.get("HI0_GPU", "") or "").strip().lower()
    raw: dict = {}
    gpu_path = GPU_STATUS_PATH
    if os.path.isfile(gpu_path) and not os.path.islink(gpu_path):
        try:
            with open(gpu_path, encoding="utf-8") as f:
                loaded = json.load(f)
            if isinstance(loaded, dict):
                raw = loaded
        except (OSError, ValueError):
            raw = {}

    effective_mode = mode or str(raw.get("mode") or "auto").strip().lower()
    available = raw.get("available") is True
    backend = str(raw.get("backend") or "software")
    active = raw.get("active") is True
    reason = raw.get("reason")

    if effective_mode in ("software", "off", "0", "false"):
        active = False
        backend = "software"
        reason = f"disabled by HI0_GPU={effective_mode}"
    elif not available:
        active = False
        backend = "software"

    out: dict = {
        "mode": effective_mode,
        "available": available,
        "active": active,
        "backend": backend,
        "device": raw.get("device"),
        "wslLibDir": raw.get("wslLibDir"),
        "cudaAvailable": bool(raw.get("cudaAvailable", False)),
        "adapter": raw.get("adapter"),
    }
    if reason:
        out["reason"] = str(reason)
    return out


def _apply_gpu_env(env: dict[str, str], gpu: dict | None = None) -> dict[str, str]:
    """Upgrade OpenGL/EGL apps to Mesa D3D12 when WSL2 /dev/dxg is active; preserve software fallback otherwise."""
    info = gpu if gpu is not None else read_gpu_status()
    if info.get("active") and info.get("backend") == "d3d12":
        env.pop("LIBGL_ALWAYS_SOFTWARE", None)
        env["GALLIUM_DRIVER"] = "d3d12"
        wsl_lib = str(info.get("wslLibDir") or "/usr/lib/wsl/lib").strip()
        if wsl_lib:
            cur_ld = env.get("LD_LIBRARY_PATH", "")
            ld_parts = [p for p in cur_ld.split(":") if p]
            if wsl_lib not in ld_parts:
                env["LD_LIBRARY_PATH"] = f"{wsl_lib}:{cur_ld}" if cur_ld else wsl_lib
            cur_path = env.get("PATH", "")
            path_parts = [p for p in cur_path.split(":") if p]
            if wsl_lib not in path_parts:
                env["PATH"] = f"{cur_path}:{wsl_lib}" if cur_path else wsl_lib
    return env


_LIVE_PROXY_ENV_KEYS = frozenset(
    {
        "HI0_EGRESS_PROXY_URL",
        "HTTP_PROXY",
        "HTTPS_PROXY",
        "ALL_PROXY",
        "NO_PROXY",
        "http_proxy",
        "https_proxy",
        "all_proxy",
        "no_proxy",
    }
)


PROXY_ENV_PATH = "/run/hi0-proxy.env"
_GUI_ENV_CACHE_LOCK = threading.Lock()
_GUI_ENV_CACHE_KEY: tuple | None = None
_GUI_ENV_CACHE_VALUE: dict[str, str] | None = None


def _stat_cache_key(
    path: str, *, follow_symlinks: bool = True
) -> tuple[str, int, int, int, int] | tuple[str, None]:
    try:
        st = os.stat(path) if follow_symlinks else os.lstat(path)
    except OSError:
        return (path, None)
    return (path, st.st_mode, st.st_ino, st.st_mtime_ns, st.st_size)


def _overlay_live_proxy_env(
    env: dict[str, str], proxy_env_path: str | None = None
) -> dict[str, str]:
    """Refresh proxy env vars from /run/hi0-proxy.env so GUI apps and terminals follow Hub restarts."""
    target_path = PROXY_ENV_PATH if proxy_env_path is None else proxy_env_path
    for key in _LIVE_PROXY_ENV_KEYS:
        env.pop(key, None)
    try:
        if not os.path.isfile(target_path) or os.path.islink(target_path):
            return env
        with open(target_path, encoding="utf-8", errors="ignore") as f:
            for raw_line in f:
                line = raw_line.strip()
                if not line or line.startswith("#"):
                    continue
                if line.startswith("export "):
                    line = line[len("export ") :].strip()
                if "=" not in line:
                    continue
                key, val = line.split("=", 1)
                key = key.strip()
                if key not in _LIVE_PROXY_ENV_KEYS:
                    continue
                val = val.strip()
                if len(val) >= 2 and val[0] == val[-1] and val[0] in ("'", '"'):
                    val = val[1:-1]
                if val:
                    env[key] = val
    except OSError:
        pass
    return env


def _gui_env(wayland_display: str = "wayland-0") -> dict[str, str]:
    """Build consistent Wayland, XDG theme, locale, and AT-SPI2 environment for GUI apps."""
    global _GUI_ENV_CACHE_KEY, _GUI_ENV_CACHE_VALUE
    base_env = os.environ.copy()
    # Never leak the Hub<->launcher auth token or token-loader metadata into child GUI applications
    for _tok_key in _LAUNCHER_TOKEN_ENV_KEYS:
        base_env.pop(_tok_key, None)

    cache_key = (
        wayland_display,
        CURRENT_THEME,
        RUNTIME_DIR,
        base_env.get("HI0_GPU", ""),
        _stat_cache_key(PROXY_ENV_PATH, follow_symlinks=False),
        _stat_cache_key(GPU_STATUS_PATH, follow_symlinks=True),
        tuple(sorted(base_env.items())),
    )
    with _GUI_ENV_CACHE_LOCK:
        if _GUI_ENV_CACHE_KEY == cache_key and _GUI_ENV_CACHE_VALUE is not None:
            cached_copy = dict(_GUI_ENV_CACHE_VALUE)
            for _tok_key in _LAUNCHER_TOKEN_ENV_KEYS:
                cached_copy.pop(_tok_key, None)
            return cached_copy

    env = _overlay_live_proxy_env(base_env, PROXY_ENV_PATH)
    user_paths = "/opt/hi0-apps/user/bin:/opt/hi0-apps/user/python/bin:/opt/hi0-apps/user/npm-global/bin:/opt/hi0-apps/user/bun/bin:/home/guiuser/.local/bin:/usr/games"
    base_path = env.get("PATH", "/usr/local/bin:/usr/bin:/bin")
    env.update(
        {
            "HOME": "/home/guiuser",
            "PATH": f"{user_paths}:{base_path}"
            if "/opt/hi0-apps/user/bin" not in base_path
            else base_path,
            "PYTHONUSERBASE": "/opt/hi0-apps/user/python",
            "NPM_CONFIG_PREFIX": "/opt/hi0-apps/user/npm-global",
            "UV_TOOL_DIR": "/opt/hi0-apps/user/uv/tools",
            "UV_TOOL_BIN_DIR": "/opt/hi0-apps/user/bin",
            "UV_CACHE_DIR": "/opt/hi0-apps/user/uv/cache",
            "XDG_CONFIG_HOME": "/home/guiuser/.config",
            "XDG_RUNTIME_DIR": RUNTIME_DIR,
            "PIPEWIRE_RUNTIME_DIR": RUNTIME_DIR,
            "PULSE_RUNTIME_PATH": f"{RUNTIME_DIR}/pulse",
            "PULSE_SERVER": f"unix:{RUNTIME_DIR}/pulse/native",
            "XDG_SESSION_TYPE": "wayland",
            "XDG_CURRENT_DESKTOP": "GNOME",
            "XDG_SESSION_DESKTOP": "gnome",
            "DESKTOP_SESSION": "gnome",
            "WAYLAND_DISPLAY": wayland_display,
            "LANG": "C.UTF-8",
            "LC_ALL": "C.UTF-8",
            "GTK_A11Y": "atspi",
            "GTK_MODULES": "gail:atk-bridge",
            "NO_AT_BRIDGE": "0",
            "QT_ACCESSIBILITY": "1",
            "QT_LINUX_ACCESSIBILITY_ALWAYS_ON": "1",
            "ACCESSIBILITY_ENABLED": "1",
            "MOZ_ENABLE_WAYLAND": "1",
            "GDK_BACKEND": "wayland",
            "GTK_THEME": "Adwaita:light"
            if CURRENT_THEME == "light"
            else "Adwaita:dark",
            "ADW_DISABLE_PORTAL": "1",
            "ELECTRON_OZONE_PLATFORM_HINT": "wayland",
            "APPIMAGE_EXTRACT_AND_RUN": "1",
            "QT_QPA_PLATFORM": "wayland",
            "SDL_VIDEODRIVER": "wayland",
            "SAL_USE_VCLPLUGIN": "gtk3",
        }
    )
    gpu = read_gpu_status()
    if gpu.get("active") is not True:
        env["GSK_RENDERER"] = "cairo"
    env = _apply_gpu_env(env, gpu)
    for _tok_key in _LAUNCHER_TOKEN_ENV_KEYS:
        env.pop(_tok_key, None)

    with _GUI_ENV_CACHE_LOCK:
        _GUI_ENV_CACHE_KEY = cache_key
        _GUI_ENV_CACHE_VALUE = dict(env)
    return dict(env)


INSTALL_LOCK = threading.Lock()
PROC_LOCK = threading.Lock()
PROCESSES: dict = {}
RETIRED_PROCS: list = []
LAUNCHER_PORT = int(os.environ.get("HI0_GUEST_LAUNCHER_PORT", "48081"))


def _parse_proc_stat_state(stat_text: str) -> str | None:
    rparen = stat_text.rfind(")")
    if rparen == -1:
        return None
    rest = stat_text[rparen + 2 :].split()
    return rest[0] if rest else None


def _is_pid_alive_non_zombie(pid: int) -> bool:
    """Return True only if pid exists and is NOT a Linux zombie (Z) or dead (X) process."""
    if pid <= 0:
        return False
    if os.path.exists("/proc"):
        stat_path = f"/proc/{pid}/stat"
        try:
            with open(stat_path, encoding="utf-8", errors="ignore") as f:
                state_char = _parse_proc_stat_state(f.read())
            if not state_char:
                return False
            return state_char not in ("Z", "X", "x")
        except OSError:
            return False
    # Non-Linux host unit test fallback
    return True


def read_firewall_status() -> dict:
    """Read /run/hi0-firewall.json written by hi0-firewall.sh or live egress policy applier."""
    if not os.path.isfile(FIREWALL_STATUS_PATH):
        return {
            "firewallActive": False,
            "egressMode": "all",
            "allowedDomains": [],
            "blockedCidrs": [],
        }
    try:
        with open(FIREWALL_STATUS_PATH, encoding="utf-8") as f:
            raw = json.load(f)
        if not isinstance(raw, dict):
            return {
                "firewallActive": False,
                "egressMode": "all",
                "allowedDomains": [],
                "blockedCidrs": [],
            }
        cidrs = [
            str(c) for c in (raw.get("blockedCidrs") or []) if isinstance(c, str) and c
        ]
        mode = str(raw.get("mode") or raw.get("egressMode") or "all").strip().lower()
        if mode not in ("all", "allowlist", "none"):
            mode = "all"
        allowed = [
            str(d)
            for d in (raw.get("allowedDomains") or [])
            if isinstance(d, str) and d
        ]
        out: dict = {
            "firewallActive": bool(raw.get("firewallActive")),
            "mode": mode,
            "egressMode": mode,
            "allowedDomains": allowed,
            "blockedCidrs": cidrs,
        }
        if isinstance(raw.get("egressProxyPort"), int):
            out["egressProxyPort"] = raw["egressProxyPort"]
        if isinstance(raw.get("wslConfinement"), str) and raw["wslConfinement"]:
            out["wslConfinement"] = raw["wslConfinement"]
        if isinstance(raw.get("error"), str) and raw["error"]:
            out["firewallError"] = raw["error"]
        return out
    except (OSError, ValueError, TypeError) as err:
        return {
            "firewallActive": False,
            "egressMode": "all",
            "allowedDomains": [],
            "blockedCidrs": [],
            "firewallError": str(err),
        }


def _is_truthy(val: str | None) -> bool:
    return (val or "").strip().lower() in ("true", "1", "yes")


def _clean_exec_command(exec_raw: str) -> list[str]:
    import shlex

    text = exec_raw.replace("%%", "\x00PCT\x00")
    try:
        tokens = shlex.split(text)
    except ValueError:
        tokens = text.split()
    cleaned: list[str] = []
    for tok in tokens:
        if DESKTOP_FIELD_CODE_RE.match(tok):
            continue
        cleaned.append(tok.replace("\x00PCT\x00", "%"))
    return cleaned


BINARY_AVAILABILITY_CACHE_TTL_SEC = 10.0
_BINARY_AVAILABILITY_CACHE_LOCK = threading.Lock()
_BINARY_AVAILABILITY_CACHE: dict[tuple[str, str], tuple[float, bool]] = {}


def _binary_search_path() -> str:
    return (
        f"{USER_APPS_DIR}/bin:{USER_APPS_DIR}/npm-global/bin:{USER_APPS_DIR}/bun/bin:"
        f"/home/guiuser/.local/bin:{os.environ.get('PATH', '/usr/local/bin:/usr/bin:/bin')}"
    )


def _is_binary_available(bin_name: str) -> bool:
    if not bin_name:
        return False
    search_path = _binary_search_path()
    cache_key = (bin_name, search_path)
    now = time.monotonic()
    with _BINARY_AVAILABILITY_CACHE_LOCK:
        cached = _BINARY_AVAILABILITY_CACHE.get(cache_key)
        if cached is not None and (now - cached[0]) < BINARY_AVAILABILITY_CACHE_TTL_SEC:
            return cached[1]
        if os.path.isabs(bin_name):
            available = os.path.isfile(bin_name) and os.access(bin_name, os.X_OK)
        else:
            import shutil

            available = shutil.which(bin_name, path=search_path) is not None
        if len(_BINARY_AVAILABILITY_CACHE) > 256:
            expired = [
                k
                for k, (ts, _) in _BINARY_AVAILABILITY_CACHE.items()
                if (now - ts) >= BINARY_AVAILABILITY_CACHE_TTL_SEC
            ]
            for k in expired:
                _BINARY_AVAILABILITY_CACHE.pop(k, None)
        _BINARY_AVAILABILITY_CACHE[cache_key] = (now, available)
        return available


DESKTOP_CATEGORY_TO_UNIFIED: dict[str, str] = {
    # 创作 (create): design, graphics, photography, audio & video
    "create": "create",
    "creative": "create",
    "design": "create",
    "graphics": "create",
    "2dgraphics": "create",
    "3dgraphics": "create",
    "rastergraphics": "create",
    "vectorgraphics": "create",
    "photography": "create",
    "art": "create",
    "audiovideo": "create",
    "audio": "create",
    "video": "create",
    "media": "create",
    "music": "create",
    "player": "create",
    "recorder": "create",
    "audiovideoediting": "create",
    # 工作 (work): office, docs, notes, communication, education
    "work": "work",
    "productivity": "work",
    "office": "work",
    "wordprocessor": "work",
    "spreadsheet": "work",
    "presentation": "work",
    "docs": "work",
    "editor": "work",
    "texteditor": "work",
    "calendar": "work",
    "projectmanagement": "work",
    "email": "work",
    "chat": "work",
    "instantmessaging": "work",
    "education": "work",
    "finance": "work",
    # 游戏 (game)
    "game": "game",
    "games": "game",
    "arcadegame": "game",
    "boardgame": "game",
    "cardgame": "game",
    "logicgame": "game",
    "simulation": "game",
    "strategygame": "game",
    "roleplaying": "game",
    "actiongame": "game",
    "adventuregame": "game",
    # 开发 (dev): code, IDE, science, math, terminal
    "dev": "dev",
    "developer": "dev",
    "development": "dev",
    "ide": "dev",
    "science": "dev",
    "math": "dev",
    "engineering": "dev",
    "debugger": "dev",
    "revisioncontrol": "dev",
    "webdevelopment": "dev",
    "terminal": "dev",
    "terminalemulator": "dev",
    # 工具 (utility): browser, files, system, utilities, network
    "utility": "utility",
    "utilities": "utility",
    "system": "utility",
    "settings": "utility",
    "filemanager": "utility",
    "files": "utility",
    "network": "utility",
    "webbrowser": "utility",
    "browser": "utility",
    "calculator": "utility",
    "archiving": "utility",
    "security": "utility",
    "monitor": "utility",
}


def _pick_desktop_category(raw: str | None) -> str:
    if not raw:
        return "other"
    for part in raw.split(";"):
        clean = part.strip().lower()
        if not clean or clean in GENERIC_DESKTOP_CATEGORIES:
            continue
        mapped = DESKTOP_CATEGORY_TO_UNIFIED.get(clean)
        if mapped:
            return mapped
    return "other"


def parse_desktop_file(path: str) -> dict | None:
    """Parse a FreeDesktop .desktop file's [Desktop Entry] section, filtering hidden/terminal entries."""
    try:
        with open(path, encoding="utf-8", errors="replace") as f:
            lines = f.readlines()
    except OSError:
        return None

    in_entry = False
    fields: dict[str, str] = {}
    for raw_line in lines:
        line = raw_line.strip()
        if not line or line.startswith("#"):
            continue
        if line.startswith("[") and line.endswith("]"):
            section = line[1:-1].strip()
            if section == "Desktop Entry":
                in_entry = True
                continue
            if in_entry:
                break
            continue
        if not in_entry or "=" not in line:
            continue
        key, val = line.split("=", 1)
        key = key.strip()
        if "[" in key:
            # Keep base key unless base key isn't set yet
            continue
        fields[key] = val.strip()

    if not fields:
        return None
    entry_type = fields.get("Type", "Application")
    if entry_type != "Application":
        return None
    if (
        _is_truthy(fields.get("NoDisplay"))
        or _is_truthy(fields.get("Hidden"))
        or _is_truthy(fields.get("Terminal"))
    ):
        return None

    try_exec = fields.get("TryExec")
    if try_exec and not _is_binary_available(try_exec):
        return None

    cmd = _clean_exec_command(fields.get("Exec", ""))
    if not cmd:
        return None

    bin_name = cmd[0]
    if bin_name == "env":
        for tok in cmd[1:]:
            if "=" not in tok and not tok.startswith("-"):
                bin_name = tok
                break
    if not _is_binary_available(bin_name):
        return None

    stem = os.path.splitext(os.path.basename(path))[0]
    slug = re.sub(r"[^a-z0-9-]+", "-", stem.lower()).strip("-")
    if not slug:
        import hashlib

        slug = f"desktop-{hashlib.sha1(path.encode('utf-8')).hexdigest()[:8]}"

    title = fields.get("Name") or fields.get("GenericName") or stem
    description = fields.get("Comment") or fields.get("GenericName") or ""
    cwd = fields.get("Path") or None
    wm_class = (fields.get("StartupWMClass") or "").strip()
    icon_name = (fields.get("Icon") or "").strip()
    entry: dict = {
        "id": slug,
        "title": title,
        "kind": "desktop",
        "bin": os.path.basename(bin_name),
        "execCmd": cmd,
        "category": _pick_desktop_category(fields.get("Categories")),
        "description": description,
        "installed": True,
        "preinstalled": False,
        "pinnedInDock": False,
        "desktopPath": path,
        "cwd": cwd if (cwd and os.path.isdir(cwd)) else None,
    }
    if wm_class:
        entry["wmAppIds"] = [wm_class]
    if icon_name:
        entry["icon"] = icon_name
    return entry


DESKTOP_APPS_CACHE_TTL_SEC = 10.0
_DESKTOP_APPS_CACHE_LOCK = threading.Lock()
_DESKTOP_APPS_CACHE_KEY: (
    tuple[tuple[str, ...], tuple[tuple[bool, int, int, int], ...], str] | None
) = None
_DESKTOP_APPS_CACHE_TS: float = 0.0
_DESKTOP_APPS_CACHE_ENTRIES: tuple[dict, ...] = ()

_DEFAULT_EXCLUDED_DESKTOP_IDS: frozenset[str] = frozenset(
    {
        "footclient",
        "foot-server",
        "hi0-app-installer",
        "libreoffice-xsltfilter",
        "texdoctk",
        "xdvi",
        "xdvik",
        "xfig",
        "python3-13",
        "python3.13",
        "org-gnome-papers-previewer",
    }
)
_DEFAULT_EXCLUDED_DESKTOP_BINS: frozenset[str] = frozenset(
    {
        "footclient",
        "texdoctk",
        "xdvi",
        "xdvik",
        "xfig",
        "papers-previewer",
    }
)


def invalidate_app_discovery_caches() -> None:
    """Clear cached binary availability lookups and parsed .desktop entries."""
    global _DESKTOP_APPS_CACHE_KEY, _DESKTOP_APPS_CACHE_TS, _DESKTOP_APPS_CACHE_ENTRIES
    with _BINARY_AVAILABILITY_CACHE_LOCK:
        _BINARY_AVAILABILITY_CACHE.clear()
    with _DESKTOP_APPS_CACHE_LOCK:
        _DESKTOP_APPS_CACHE_KEY = None
        _DESKTOP_APPS_CACHE_TS = 0.0
        _DESKTOP_APPS_CACHE_ENTRIES = ()


def _clone_desktop_entry(entry: dict) -> dict:
    cloned = dict(entry)
    if isinstance(entry.get("execCmd"), list):
        cloned["execCmd"] = list(entry["execCmd"])
    if isinstance(entry.get("wmAppIds"), list):
        cloned["wmAppIds"] = list(entry["wmAppIds"])
    return cloned


def _snapshot_desktop_dirs(
    dirs: tuple[str, ...],
) -> tuple[tuple[tuple[bool, int, int, int], ...], list[tuple[str, list[str]]]]:
    sig: list[tuple[bool, int, int, int]] = []
    dir_entries: list[tuple[str, list[str]]] = []
    for directory in dirs:
        try:
            st = os.stat(directory)
        except OSError:
            sig.append((False, 0, 0, 0))
            continue
        if not stat.S_ISDIR(st.st_mode):
            sig.append((False, 0, 0, 0))
            continue
        try:
            names = os.listdir(directory)
        except OSError:
            sig.append((True, st.st_mtime_ns, st.st_ctime_ns, -1))
            continue
        sig.append((True, st.st_mtime_ns, st.st_ctime_ns, len(names)))
        dir_entries.append((directory, names))
    return tuple(sig), dir_entries


def discover_desktop_apps(
    exclude_ids: set[str] | None = None,
    exclude_bins: set[str] | None = None,
) -> list[dict]:
    """Scan DESKTOP_APP_DIRS for GUI .desktop apps, deduplicating against builtins."""
    global _DESKTOP_APPS_CACHE_KEY, _DESKTOP_APPS_CACHE_TS, _DESKTOP_APPS_CACHE_ENTRIES
    seen_ids = set(exclude_ids or ()) | _DEFAULT_EXCLUDED_DESKTOP_IDS
    seen_bins = set(exclude_bins or ()) | _DEFAULT_EXCLUDED_DESKTOP_BINS

    dirs_tuple = tuple(DESKTOP_APP_DIRS)
    dir_stat_signature, dir_entries = _snapshot_desktop_dirs(dirs_tuple)
    search_path = _binary_search_path()
    cache_key = (dirs_tuple, dir_stat_signature, search_path)
    now = time.monotonic()

    with _DESKTOP_APPS_CACHE_LOCK:
        if (
            _DESKTOP_APPS_CACHE_KEY == cache_key
            and (now - _DESKTOP_APPS_CACHE_TS) < DESKTOP_APPS_CACHE_TTL_SEC
        ):
            cached_entries = _DESKTOP_APPS_CACHE_ENTRIES
        else:
            parsed: list[dict] = []
            for directory, names in dir_entries:
                for fname in sorted(names):
                    if not fname.endswith(".desktop"):
                        continue
                    fpath = os.path.join(directory, fname)
                    if not os.path.isfile(fpath):
                        continue
                    entry = parse_desktop_file(fpath)
                    if not entry:
                        continue
                    parsed.append(entry)
            cached_entries = tuple(parsed)
            _DESKTOP_APPS_CACHE_KEY = cache_key
            _DESKTOP_APPS_CACHE_TS = now
            _DESKTOP_APPS_CACHE_ENTRIES = cached_entries

    discovered: dict[str, dict] = {}
    for entry in cached_entries:
        app_id = entry["id"]
        app_bin = entry["bin"]
        if app_id in seen_ids or app_bin in seen_bins:
            continue
        discovered[app_id] = _clone_desktop_entry(entry)
    return list(discovered.values())


def _is_under_roots(path: str, roots: tuple[str, ...]) -> bool:
    real = os.path.realpath(path)
    for root in roots:
        real_root = os.path.realpath(root)
        if real == real_root or real.startswith(real_root + os.sep):
            return True
    return False


def is_valid_app_icon_id(app_id: str) -> bool:
    return bool(APP_ICON_ID_RE.match(app_id)) and ".." not in app_id


def _normalize_icon_ext(ext: str) -> str | None:
    clean = ext.lower().lstrip(".")
    if clean == "jpeg":
        return "jpg"
    if clean in APP_ICON_MIME_TYPES:
        return clean
    return None


def _read_confined_icon_file(
    candidate_path: str,
    ext: str,
    allowed_roots: tuple[str, ...],
) -> tuple[bytes, str] | None:
    mime = APP_ICON_MIME_TYPES.get(ext)
    if not mime:
        return None
    real_path = os.path.realpath(candidate_path)
    if not _is_under_roots(real_path, allowed_roots):
        return None
    flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0)
    try:
        fd = os.open(real_path, flags)
    except OSError:
        return None
    try:
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode):
            return None
        if st.st_size <= 0 or st.st_size > APP_ICON_MAX_BYTES:
            return None
        with os.fdopen(fd, "rb") as f:
            fd = -1
            data = f.read(APP_ICON_MAX_BYTES + 1)
    except OSError:
        return None
    finally:
        if fd >= 0:
            with contextlib.suppress(OSError):
                os.close(fd)
    if not data or len(data) > APP_ICON_MAX_BYTES:
        return None
    return data, mime


def resolve_app_icon(app_id: str) -> tuple[bytes, str] | None:
    """Resolve an app icon from cached .desktop metadata and approved icon directories."""
    if not is_valid_app_icon_id(app_id):
        return None

    app_id_lower = app_id.lower()
    names: list[str] = []

    for entry in discover_desktop_apps():
        icon_val = str(entry.get("icon") or "").strip()
        if not icon_val:
            continue
        entry_id = str(entry.get("id") or "").lower()
        desktop_path = str(entry.get("desktopPath") or "")
        stem = (
            os.path.splitext(os.path.basename(desktop_path))[0].lower()
            if desktop_path
            else ""
        )
        if (
            entry_id == app_id_lower
            or stem == app_id_lower
            or stem.endswith("." + app_id_lower)
        ) and icon_val not in names:
            names.append(icon_val)

    for extra in (app_id, *APP_ICON_ALIASES.get(app_id, ())):
        if extra and extra not in names:
            names.append(extra)

    allowed_roots = tuple(APP_ICON_ALLOWED_ROOTS)
    search_dirs = tuple(APP_ICON_SEARCH_DIRS)

    for name in names:
        if name.startswith("/"):
            norm_ext = _normalize_icon_ext(os.path.splitext(name)[1])
            if norm_ext is not None:
                found = _read_confined_icon_file(name, norm_ext, allowed_roots)
                if found is not None:
                    return found
            continue

        if "/" in name or "\\" in name or ".." in name:
            continue

        direct_ext = _normalize_icon_ext(os.path.splitext(name)[1])
        for directory in search_dirs:
            if not os.path.isdir(directory):
                continue
            if direct_ext is not None:
                cand = os.path.join(directory, name)
                found = _read_confined_icon_file(cand, direct_ext, allowed_roots)
                if found is not None:
                    return found
            for ext in APP_ICON_EXT_ORDER:
                cand = os.path.join(directory, f"{name}.{ext}")
                found = _read_confined_icon_file(cand, ext, allowed_roots)
                if found is not None:
                    return found
    return None


def _reject_self_console_loopback(url: str) -> None:
    """Block navigating Chromium inside Hi0 to Hi0's own web console (prevents infinite mirror)."""
    hub_port_raw = (os.environ.get("HI0_HUB_PORT") or "").strip()
    if not hub_port_raw:
        return
    try:
        hub_port = int(hub_port_raw)
    except ValueError:
        return
    import urllib.parse

    parsed = urllib.parse.urlparse((url or "").strip())
    if parsed.scheme.lower() not in ("http", "https"):
        return
    host = (parsed.hostname or "").lower()
    if host not in ("127.0.0.1", "localhost", "0.0.0.0", "::1"):
        return
    port = parsed.port or (443 if parsed.scheme.lower() == "https" else 80)
    path = parsed.path or "/"
    if port == hub_port and not path.startswith(("/api/", "/sdk/")):
        raise ValueError(
            f"Port {hub_port} is reserved by Hi0's own desktop console (opening it in Chromium causes an infinite mirror). "
            "Open file:///workspace/... directly or bind your preview server to a free port such as 4173 or 5173."
        )


def validate_browser_url(url: str) -> str:
    """Validate that a URL opened in Chromium uses http://, https://, or a safe file:///workspace/... path."""
    import urllib.parse

    clean = (url or "").strip()
    if not clean or any(ch in clean for ch in ("\r", "\n", "\x00")):
        raise ValueError("Invalid URL")
    parsed = urllib.parse.urlparse(clean)
    scheme = parsed.scheme.lower()
    if scheme in ("http", "https") and parsed.netloc:
        _reject_self_console_loopback(clean)
        return clean
    if scheme == "file":
        decoded = urllib.parse.unquote(parsed.path)
        norm = os.path.normpath(decoded)
        if norm == WORKSPACE_DIR or norm.startswith(WORKSPACE_DIR + "/"):
            return f"file://{urllib.parse.quote(norm, safe='/')}"
        raise ValueError("file:// URL must reside inside /workspace")
    raise ValueError("URL must start with http://, https://, or file:///workspace/...")


def _resolve_all_apps() -> tuple[list[dict], dict[str, dict]]:
    """Combine minimal builtins (foot) with dynamically discovered installed .desktop apps."""
    items: list[dict] = []
    by_id: dict[str, dict] = {}
    exclude_ids: set[str] = set()
    exclude_bins: set[str] = set()

    for entry in BUILTIN_APPS:
        app_id = str(entry["id"])
        rec = {
            **entry,
            "kind": "builtin",
            "preinstalled": True,
            "pinnedInDock": bool(entry.get("pinnedInDock", True)),
        }
        items.append(rec)
        by_id[app_id] = rec
        exclude_ids.add(app_id)
        if rec.get("bin"):
            exclude_bins.add(str(rec["bin"]))

    for desktop_app in discover_desktop_apps(
        exclude_ids=exclude_ids, exclude_bins=exclude_bins
    ):
        app_id = desktop_app["id"]
        if app_id in by_id:
            continue
        items.append(desktop_app)
        by_id[app_id] = desktop_app
        exclude_ids.add(app_id)
        exclude_bins.add(desktop_app["bin"])

    return items, by_id


_ORPHAN_ZOMBIE_CANDIDATES: set[int] = set()
_ORPHAN_ZOMBIE_LOCK = threading.Lock()


def _enable_child_subreaper() -> bool:
    """Ask the Linux kernel to reparent orphaned grandchildren (e.g. chrome_crashpad) to guest_launcher so we can reap them."""
    try:
        import ctypes

        libc = ctypes.CDLL("libc.so.6")
        PR_SET_CHILD_SUBREAPER = 36
        return libc.prctl(PR_SET_CHILD_SUBREAPER, 1, 0, 0, 0) == 0
    except (OSError, AttributeError, ImportError):
        return False


def _reap_confirmed_orphan_zombies() -> int:
    """Reap orphaned grandchild zombies (State=Z, PPid=self) seen across two sweeps so subprocess.run() is never raced."""
    with _ORPHAN_ZOMBIE_LOCK:
        my_pid = os.getpid()
        tracked_pids: set[int] = set()
        with PROC_LOCK:
            for p in PROCESSES.values():
                tracked_pids.add(p.pid)
            for p in RETIRED_PROCS:
                tracked_pids.add(p.pid)

        current_zombies: set[int] = set()
        try:
            for entry in os.listdir("/proc"):
                if not entry.isdigit():
                    continue
                pid = int(entry)
                if pid == my_pid or pid in tracked_pids:
                    continue
                try:
                    with open(
                        f"/proc/{pid}/stat", encoding="utf-8", errors="replace"
                    ) as f:
                        stat_text = f.read()
                    rparen = stat_text.rfind(")")
                    if rparen == -1:
                        continue
                    fields = stat_text[rparen + 2 :].split()
                    if (
                        len(fields) >= 2
                        and fields[0] == "Z"
                        and int(fields[1]) == my_pid
                    ):
                        current_zombies.add(pid)
                except (OSError, ValueError):
                    continue
        except OSError:
            return 0

        reaped = 0
        to_reap = current_zombies & _ORPHAN_ZOMBIE_CANDIDATES
        for pid in to_reap:
            try:
                got_pid, _ = os.waitpid(pid, os.WNOHANG)
                if got_pid == pid:
                    reaped += 1
            except ChildProcessError:
                pass
            except OSError:
                pass
        _ORPHAN_ZOMBIE_CANDIDATES.clear()
        _ORPHAN_ZOMBIE_CANDIDATES.update(current_zombies - to_reap)
        return reaped


def reap_retired_procs(scan_orphans: bool = True) -> None:
    """Poll retired child processes so exited Popen objects are reaped without affecting subprocess.run."""
    with PROC_LOCK:
        for app_id in list(PROCESSES.keys()):
            proc = PROCESSES[app_id]
            if proc.poll() is not None:
                PROCESSES.pop(app_id, None)
        still_running: list = []
        for proc in RETIRED_PROCS:
            try:
                if proc.poll() is None:
                    still_running.append(proc)
            except OSError:
                pass
        RETIRED_PROCS[:] = still_running
    if scan_orphans:
        _reap_confirmed_orphan_zombies()


# Zero-custody password policy: browser password capture and /vault/* endpoints have been permanently removed.


_DPKG_CACHE_LOCK = threading.Lock()
_DPKG_CACHE_KEY: tuple[str, int, int] | None = None
_DPKG_INSTALLED_SET: frozenset[str] = frozenset()


def _parse_dpkg_status_installed(status_path: str) -> frozenset[str]:
    installed: set[str] = set()
    cur_pkg = ""
    cur_ok = False
    with open(status_path, encoding="utf-8", errors="replace") as f:
        for raw_line in f:
            if not raw_line.strip():
                if cur_pkg and cur_ok:
                    installed.add(cur_pkg)
                cur_pkg = ""
                cur_ok = False
                continue
            if raw_line[0] in (" ", "\t"):
                continue
            if raw_line.startswith("Package:"):
                cur_pkg = raw_line[8:].strip().split(":", 1)[0]
            elif raw_line.startswith("Status:"):
                cur_ok = "install ok installed" in raw_line[7:]
    if cur_pkg and cur_ok:
        installed.add(cur_pkg)
    return frozenset(installed)


def _get_dpkg_installed_set() -> frozenset[str]:
    global _DPKG_CACHE_KEY, _DPKG_INSTALLED_SET
    status_path = DPKG_STATUS_PATH
    try:
        st = os.stat(status_path)
    except OSError:
        return frozenset()
    cache_key = (status_path, st.st_mtime_ns, st.st_size)
    with _DPKG_CACHE_LOCK:
        if _DPKG_CACHE_KEY != cache_key:
            try:
                _DPKG_INSTALLED_SET = _parse_dpkg_status_installed(status_path)
                _DPKG_CACHE_KEY = cache_key
            except OSError:
                return frozenset()
        return _DPKG_INSTALLED_SET


def _is_dpkg_installed(pkg: str) -> bool:
    if not pkg or not PKG_NAME_RE.match(pkg):
        return False
    if os.path.isfile(f"/opt/hi0-apps/.installed-{pkg}"):
        return True
    return pkg in _get_dpkg_installed_set()


def is_entry_installed(meta: dict) -> bool:
    if meta.get("kind") == "desktop":
        if meta.get("execCmd"):
            return _is_binary_available(str(meta["execCmd"][0]))
        return True
    bin_name = str(meta.get("bin") or "")
    if bin_name and _is_binary_available(bin_name):
        return True
    pkg_name = str(meta.get("pkg") or "")
    return bool(pkg_name and _is_dpkg_installed(pkg_name))


def merge_launch_args(args: list[str]) -> list[str]:
    """Merge duplicate --enable-features flags into a single comma-separated flag."""
    features: list[str] = []
    seen_features: set[str] = set()
    merged: list[str] = []

    for raw in args:
        tok = str(raw)
        if tok.startswith("--enable-features="):
            for feat in tok.split("=", 1)[1].split(","):
                clean = feat.strip()
                if clean and clean not in seen_features:
                    seen_features.add(clean)
                    features.append(clean)
            continue
        merged.append(tok)

    if features:
        merged.append(f"--enable-features={','.join(features)}")
    return merged


def _validate_foot_cwd(extra: list[str]) -> str:
    """Validate optional working directory arg for `foot`, strictly forbidding command-exec args."""
    if not extra:
        return WORKSPACE_DIR
    candidate: str | None = None
    if len(extra) == 1:
        tok = extra[0]
        if tok.startswith("--working-directory="):
            candidate = tok[len("--working-directory=") :]
        elif tok.startswith("/"):
            candidate = tok
    elif len(extra) == 2 and extra[0] in ("--working-directory", "-D"):
        candidate = extra[1]
    if not candidate:
        raise ValueError(
            "foot does not accept arbitrary command-exec arguments; only a /workspace working directory is permitted"
        )
    if any(ch in candidate for ch in ("\x00", "\r", "\n")) or not candidate.startswith(
        "/"
    ):
        raise ValueError(f"Invalid foot working directory: {candidate!r}")
    if not _is_under_roots(candidate, (WORKSPACE_DIR,)):
        raise ValueError(
            f"foot working directory must stay inside {WORKSPACE_DIR}: {candidate}"
        )
    return os.path.realpath(candidate)


def _is_electron_exec_cmd(exec_cmd: list[str], cwd: str | None = None) -> bool:
    """Detect Electron apps from their executable directory (or parent of bin/) or working directory."""
    if not exec_cmd:
        return False
    exe = exec_cmd[0]
    if exe == "env":
        exe = ""
        for tok in exec_cmd[1:]:
            if "=" not in tok and not tok.startswith("-"):
                exe = tok
                break
    candidate_dirs: list[str] = []
    if exe:
        import shutil

        resolved = exe if os.path.isabs(exe) else shutil.which(exe)
        if resolved and os.path.exists(resolved):
            real = os.path.realpath(resolved)
            parent = os.path.dirname(real)
            candidate_dirs.append(parent)
            if os.path.basename(parent) == "bin":
                candidate_dirs.append(os.path.dirname(parent))
    if cwd and os.path.isdir(cwd):
        candidate_dirs.append(os.path.realpath(cwd))
    for d in candidate_dirs:
        if any(os.path.exists(os.path.join(d, m)) for m in ELECTRON_MARKERS):
            return True
    return False


def build_app_cmd(
    app: str, args: list[str] | None = None, entry: dict | None = None
) -> list[str]:
    extra = [str(a) for a in (args or []) if isinstance(a, str)]
    if app == "foot":
        safe_cwd = _validate_foot_cwd(extra)
        return ["foot", f"--working-directory={safe_cwd}"]

    if entry is None:
        _, by_id = _resolve_all_apps()
        entry = by_id.get(app)
    if not entry:
        raise ValueError(f"Unsupported app: {app}")

    kind = entry.get("kind")
    if kind == "desktop":
        exec_cmd = [
            str(tok) for tok in (entry.get("execCmd") or []) if isinstance(tok, str)
        ]
        if not exec_cmd:
            raise ValueError(f"Desktop app {app} has empty Exec command")
        if _is_electron_exec_cmd(exec_cmd, cwd=entry.get("cwd")):
            prefix_len = 1
            if exec_cmd[0] == "env":
                for idx, tok in enumerate(exec_cmd[1:], start=1):
                    if "=" not in tok and not tok.startswith("-"):
                        prefix_len = idx + 1
                        break
            prefix = exec_cmd[:prefix_len]
            existing_args = list(exec_cmd[prefix_len:])
            present = set(existing_args) | set(extra)
            injected: list[str] = list(existing_args)
            for flag in ELECTRON_AUTO_FLAGS:
                if flag.startswith("--enable-features=") or flag not in present:
                    injected.append(flag)
            has_extra_features = any(
                tok.startswith("--enable-features=") for tok in extra
            )
            if has_extra_features:
                merged = merge_launch_args([*injected, *extra])
                return [*prefix, *merged]
            merged = merge_launch_args(injected)
            return [*prefix, *merged, *extra]
        return [*exec_cmd, *extra]
    raise ValueError(f"Unsupported app: {app}")


def _build_direct_launch_cmd(abs_path: str, clean_args: list[str]) -> list[str]:
    lower = abs_path.lower()
    if lower.endswith(".py"):
        return ["python3", abs_path, *clean_args]
    if lower.endswith(".sh"):
        return ["bash", abs_path, *clean_args]
    if lower.endswith(".appimage"):
        return [abs_path, "--no-sandbox", *clean_args]
    parent = os.path.dirname(abs_path)
    if any(os.path.exists(os.path.join(parent, m)) for m in ELECTRON_MARKERS):
        return [
            abs_path,
            "--no-sandbox",
            "--ozone-platform=wayland",
            "--enable-features=UseOzonePlatform",
            "--disable-gpu-sandbox",
            "--disable-dev-shm-usage",
            *clean_args,
        ]
    return [abs_path, *clean_args]


def _launch_direct_target(target: str, clean_args: list[str]) -> dict | None:
    """Allow users and Agents to directly open a Web URL, local HTML app, or custom GUI script/binary."""
    raw = (target or "").strip()
    if not raw:
        return None

    # 1. Direct http(s):// or file:///workspace/... URL -> container Chromium is removed; Host Browser handles URLs
    if raw.startswith(("http://", "https://", "file://")):
        try:
            valid_url = validate_browser_url(raw)
        except ValueError as err:
            return {"ok": False, "error": str(err)}
        return {
            "ok": False,
            "code": "HOST_BROWSER_REQUIRED",
            "error": "Container Chromium has been removed; open URLs via Hi0 Host Browser",
            "url": valid_url,
        }

    # 2. Direct local path: forbid executing arbitrary /workspace/* or unprivileged-writable scripts/binaries as guiuser.
    if raw.startswith("/"):
        if not os.path.isfile(raw):
            return {"ok": False, "error": f"App target not found: {raw}"}
        real_path = os.path.realpath(raw)
        if real_path.lower().endswith((".html", ".htm")) and _is_under_roots(
            real_path, (WORKSPACE_DIR, USER_APPS_DIR)
        ):
            import urllib.parse

            file_url = f"file://{urllib.parse.quote(real_path, safe='/')}"
            return {
                "ok": False,
                "code": "HOST_BROWSER_REQUIRED",
                "error": "Container Chromium has been removed; open HTML files via Hi0 Host Browser preview",
                "url": file_url,
            }
        if not _is_under_roots(real_path, ALLOWED_DIRECT_LAUNCH_ROOTS):
            return {
                "ok": False,
                "error": (
                    f"Direct execution of scripts/binaries outside {USER_APPS_DIR}/{{apps,bin}} "
                    f"(including {WORKSPACE_DIR}) as guiuser is forbidden by Hi0 direct-launch isolation policy"
                ),
            }
        try:
            st = os.stat(real_path)
        except OSError as err:
            return {"ok": False, "error": str(err)}
        if (st.st_mode & 0o022) != 0:
            return {
                "ok": False,
                "error": f"Refusing to execute group/world-writable file as guiuser: {real_path}",
            }

        ensure_workspace_subdirs()
        cmd = _build_direct_launch_cmd(real_path, clean_args)
        env = _gui_env()
        import hashlib

        proc_key = f"direct-{hashlib.sha1(real_path.encode('utf-8')).hexdigest()[:8]}"
        log_path = os.path.join(LOG_DIR, f"hi0-{proc_key}.log")
        log_offset = os.path.getsize(log_path) if os.path.exists(log_path) else 0
        _clear_launch_issue(proc_key)
        import subprocess

        with open(log_path, "ab") as log_file:
            proc = subprocess.Popen(
                cmd,
                cwd=os.path.dirname(real_path),
                env=env,
                stdout=log_file,
                stderr=subprocess.STDOUT,
                start_new_session=True,
            )
        with PROC_LOCK:
            RETIRED_PROCS.append(proc)
        early_err = _probe_or_watch_launch(
            proc_key,
            proc,
            log_path,
            log_offset,
            title=os.path.basename(real_path),
        )
        if early_err is not None:
            early_err["directTarget"] = real_path
            return early_err
        return {
            "ok": True,
            "app": proc_key,
            "directTarget": real_path,
            "pid": proc.pid,
            "alreadyRunning": False,
        }

    return None


KNOWN_X11_INCOMPATIBLE_APPS: dict[str, str] = {
    "onlyoffice": "ONLYOFFICE 原生桌面端硬依赖 X11；推荐使用 sudo apt-get install -y libreoffice libreoffice-gtk3，或在浏览器使用 Google Workspace / Microsoft 365 / 腾讯文档网页版。",
    "onlyoffice-desktopeditors": "ONLYOFFICE 原生桌面端硬依赖 X11；推荐使用 sudo apt-get install -y libreoffice libreoffice-gtk3，或在浏览器使用 Google Workspace / Microsoft 365 / 腾讯文档网页版。",
    "vlc": "VLC 3 的 Qt 界面硬依赖 X11；推荐安装 mpv（sudo apt-get install -y mpv）或使用命令行 ffmpeg。",
    "krita": "Debian ARM64 下 Krita 5 硬依赖 X11；推荐安装 GIMP / Inkscape（sudo apt-get install -y gimp inkscape）或使用 Canva / Figma 网页版。",
    "wechat": "微信 Linux 原生客户端硬依赖 X11，无法在纯 Wayland 下运行。",
    "weixin": "微信 Linux 原生客户端硬依赖 X11，无法在纯 Wayland 下运行。",
    "com.tencent.wechat": "微信 Linux 原生客户端硬依赖 X11，无法在纯 Wayland 下运行。",
    "dingtalk": "钉钉 Linux 原生客户端依赖 X11；建议使用钉钉网页版，或飞书 / Slack 网页版。",
    "com.alibabainc.dingtalk": "钉钉 Linux 原生客户端依赖 X11；建议使用钉钉网页版，或飞书 / Slack 网页版。",
    "idea": "IntelliJ IDEA 默认基于 Java Swing X11；推荐安装 Wayland 原生编辑器（如 VS Code .deb）或终端开发工具。",
    "intellij-idea": "IntelliJ IDEA 默认基于 Java Swing X11；推荐安装 Wayland 原生编辑器（如 VS Code .deb）或终端开发工具。",
    "pycharm": "PyCharm 默认基于 Java Swing X11；推荐安装 VS Code .deb，或通过 uv 安装 marimo / JupyterLab。",
    "webstorm": "WebStorm 默认基于 Java Swing X11；推荐安装 Wayland 原生编辑器（如 VS Code .deb）。",
    "goland": "GoLand 默认基于 Java Swing X11；推荐安装 Wayland 原生编辑器（如 VS Code .deb）。",
    "clion": "CLion 默认基于 Java Swing X11；推荐安装 Wayland 原生编辑器（如 VS Code .deb）。",
    "android-studio": "Android Studio 默认基于 Java Swing X11；推荐安装 Wayland 原生编辑器（如 VS Code .deb）。",
    "bruno": "Bruno 桌面窗口在纯 Wayland 下无法正常映射；推荐使用 Hoppscotch 网页版或 curl/httpie。",
    "rstudio": "RStudio 默认 Qt/X11 配置不兼容纯 Wayland；推荐通过 uv 安装 marimo 或 JupyterLab。",
    "wps-office": "WPS Linux 仅提供 X11/x86_64 构建；推荐使用 sudo apt-get install -y libreoffice libreoffice-gtk3，或腾讯文档 / Google Workspace / Microsoft 365 网页版。",
    "xmind": "Xmind 原生桌面端依赖 X11；推荐使用 Miro、Excalidraw 或 Notion 网页版。",
}

QT_WAYLAND_MISSING_PATTERNS: tuple[re.Pattern[str], ...] = (
    re.compile(
        r'Could not find the Qt platform plugin ["\']wayland["\']', re.IGNORECASE
    ),
    re.compile(
        r'Could not load the Qt platform plugin ["\']wayland["\']', re.IGNORECASE
    ),
    re.compile(r'qt\.qpa\.plugin:.*["\']wayland["\']', re.IGNORECASE),
)

X11_FAILURE_PATTERNS: tuple[re.Pattern[str], ...] = (
    re.compile(r"GHOST:.*failed to initialize display.*X11", re.IGNORECASE),
    re.compile(r"QXcbConnection:\s*Could not connect to display", re.IGNORECASE),
    re.compile(r"qt\.qpa\.xcb:\s*could not connect to display", re.IGNORECASE),
    re.compile(
        r'Could not find the Qt platform plugin ["\']wayland["\']', re.IGNORECASE
    ),
    re.compile(
        r'Could not load the Qt platform plugin ["\']wayland["\']', re.IGNORECASE
    ),
    re.compile(r"Available platform plugins are:\s*(?!.*wayland).*xcb", re.IGNORECASE),
    re.compile(r"no suitable interface module", re.IGNORECASE),
    re.compile(
        r"cannot open display|Unable to open X display|Failed to connect to X server|Missing X server or \$DISPLAY",
        re.IGNORECASE,
    ),
    re.compile(r"Error:\s*no DISPLAY environment variable", re.IGNORECASE),
    re.compile(r"java\.awt\.HeadlessException.*No X11 DISPLAY", re.IGNORECASE),
    re.compile(r"Gtk-WARNING\s*\*\*:\s*.*cannot open display", re.IGNORECASE),
    re.compile(r"Unable to initialize gtk:\s*Could not open display", re.IGNORECASE),
    re.compile(
        r"XOpenDisplay\(\) failed|Can't open display|The X11 connection broke|Failed to open X11 display",
        re.IGNORECASE,
    ),
    re.compile(r"ozone_platform_x11|Missing X server", re.IGNORECASE),
)

LAUNCH_ISSUES_LOCK = threading.Lock()
RECENT_LAUNCH_ISSUES: dict[str, dict] = {}
LAUNCH_ISSUE_TTL_SEC = 120.0


def _normalize_compat_key(raw: str) -> str:
    text = os.path.basename((raw or "").strip()).lower()
    for suf in (
        ".deb",
        ".appimage",
        ".tar.gz",
        ".tgz",
        ".tar.xz",
        ".tar.bz2",
        ".zip",
        ".desktop",
    ):
        if text.endswith(suf):
            text = text[: -len(suf)]
            break
    text = re.sub(
        r"[_-](?:linux|arm64|aarch64|amd64|x86_64|v?\d+(?:\.\d+)*).*$", "", text
    )
    return text.strip("._- ")


def check_known_x11_warning(pkg_or_id: str, title: str | None = None) -> dict | None:
    """Return a structured Pure-Wayland incompatibility warning if pkg_or_id is a known X11-only app."""
    raw = (pkg_or_id or "").strip().lower()
    norm = _normalize_compat_key(raw)
    suggestion = KNOWN_X11_INCOMPATIBLE_APPS.get(
        raw
    ) or KNOWN_X11_INCOMPATIBLE_APPS.get(norm)
    if not suggestion:
        for key, hint in KNOWN_X11_INCOMPATIBLE_APPS.items():
            if norm == key or norm.startswith((f"{key}-", f"{key}_")):
                suggestion = hint
                break
    if not suggestion:
        return None
    display_title = (title or norm or pkg_or_id or "该应用").strip()
    reason = "Hi0 采用纯 Wayland 桌面环境，未启用 XWayland 兼容层，仅支持传统 X11 图形界面的应用无法打开窗口。"
    return {
        "code": "WAYLAND_INCOMPATIBLE",
        "app": norm or raw,
        "title": display_title,
        "reason": reason,
        "suggestion": suggestion,
        "message": f"「{display_title}」可能不兼容 Hi0 纯 Wayland 环境：{suggestion}",
    }


def diagnose_wayland_incompatibility(
    app_id: str,
    log_text: str,
    *,
    exit_code: int | None = None,
    title: str | None = None,
) -> dict | None:
    """Inspect startup stderr/stdout for missing Qt Wayland plugin or X11-only signatures."""
    text = (log_text or "").strip()
    qt_missing_lines: list[str] = []
    matched_lines: list[str] = []
    if text:
        for line in text.splitlines():
            if any(pat.search(line) for pat in QT_WAYLAND_MISSING_PATTERNS):
                qt_missing_lines.append(line.strip())
            for pat in X11_FAILURE_PATTERNS:
                if pat.search(line):
                    matched_lines.append(line.strip())
                    break

    known = check_known_x11_warning(app_id, title=title)
    if qt_missing_lines:
        display_title = (
            title or (known["title"] if known else app_id) or app_id
        ).strip()
        reason = "缺少 Qt Wayland 平台插件（qt6-wayland / qtwayland5）；Hi0 采用纯 Wayland 桌面环境，未启用 XWayland。"
        suggestion = (
            "请先安装 Qt Wayland 插件：sudo apt-get update && sudo apt-get install -y qt6-wayland"
            "（Qt5 应用请安装 sudo apt-get install -y qtwayland5），然后重新启动应用。"
        )
        snippet = "\n".join(qt_missing_lines[-6:])
        return {
            "incompatible": True,
            "code": "WAYLAND_INCOMPATIBLE",
            "missingDependency": "qt6-wayland",
            "app": app_id,
            "title": display_title,
            "reason": reason,
            "suggestion": suggestion,
            "error": f"「{display_title}」缺少 Qt Wayland 平台插件。请运行 `sudo apt-get install -y qt6-wayland`（Qt5 应用运行 `sudo apt-get install -y qtwayland5`）后重试。",
            "logSnippet": snippet[-360:],
            "exitCode": exit_code,
            "detectedAt": round(time.time(), 3),
        }

    if not matched_lines and not (known and exit_code is not None and exit_code != 0):
        return None

    display_title = (title or (known["title"] if known else app_id) or app_id).strip()
    reason = "Hi0 采用纯 Wayland 桌面环境，未启用 XWayland 兼容层；该应用仅支持传统 X11 图形界面，因此无法打开窗口。"
    suggestion = (
        known["suggestion"]
        if known
        else "建议优先使用该服务的网页版（通过浏览器直接打开）、安装支持纯 Wayland 的原生 Linux 替代品（sudo apt-get install），或通过终端以无头命令行方式运行。"
    )
    snippet = "\n".join(matched_lines[-6:]) if matched_lines else text[-320:]
    return {
        "incompatible": True,
        "code": "WAYLAND_INCOMPATIBLE",
        "app": app_id,
        "title": display_title,
        "reason": reason,
        "suggestion": suggestion,
        "error": f"「{display_title}」不兼容 Hi0 纯 Wayland 环境：该应用仅支持传统 X11 图形界面，而 Hi0 未启用 XWayland 兼容层。{suggestion}",
        "logSnippet": snippet[-360:],
        "exitCode": exit_code,
        "detectedAt": round(time.time(), 3),
    }


def _read_log_tail_since(log_path: str, offset: int, max_bytes: int = 16384) -> str:
    try:
        with open(log_path, "rb") as f:
            f.seek(max(0, offset))
            raw = f.read(max_bytes)
        return raw.decode("utf-8", errors="replace")
    except OSError:
        return ""


def _record_launch_issue(issue: dict) -> None:
    app_key = str(issue.get("app") or "").strip()
    if not app_key:
        return
    now = time.time()
    with LAUNCH_ISSUES_LOCK:
        for k in list(RECENT_LAUNCH_ISSUES.keys()):
            if (
                now - float(RECENT_LAUNCH_ISSUES[k].get("detectedAt") or 0)
                > LAUNCH_ISSUE_TTL_SEC
            ):
                RECENT_LAUNCH_ISSUES.pop(k, None)
        RECENT_LAUNCH_ISSUES[app_key] = issue


def _clear_launch_issue(app_id: str) -> None:
    with LAUNCH_ISSUES_LOCK:
        RECENT_LAUNCH_ISSUES.pop(app_id, None)


def get_recent_launch_issues(app_id: str | None = None) -> list[dict]:
    now = time.time()
    with LAUNCH_ISSUES_LOCK:
        stale = [
            k
            for k, v in RECENT_LAUNCH_ISSUES.items()
            if now - float(v.get("detectedAt") or 0) > LAUNCH_ISSUE_TTL_SEC
        ]
        for k in stale:
            RECENT_LAUNCH_ISSUES.pop(k, None)
        if app_id:
            rec = RECENT_LAUNCH_ISSUES.get(app_id)
            return [dict(rec)] if rec else []
        return [
            dict(v)
            for v in sorted(
                RECENT_LAUNCH_ISSUES.values(),
                key=lambda x: float(x.get("detectedAt") or 0),
                reverse=True,
            )[:10]
        ]


def _watch_startup_crash(
    app_id: str,
    proc,
    log_path: str,
    log_offset: int,
    title: str | None,
    watch_sec: float = 6.0,
) -> None:
    import subprocess

    try:
        exit_code = proc.wait(timeout=watch_sec)
    except (OSError, subprocess.SubprocessError):
        return
    if exit_code == 0:
        return
    new_log = _read_log_tail_since(log_path, log_offset)
    diag = diagnose_wayland_incompatibility(
        app_id, new_log, exit_code=exit_code, title=title
    )
    if diag:
        _record_launch_issue(diag)
        with PROC_LOCK:
            if PROCESSES.get(app_id) is proc:
                PROCESSES.pop(app_id, None)


def _probe_or_watch_launch(
    app_id: str,
    proc,
    log_path: str,
    log_offset: int,
    *,
    title: str | None = None,
    quick_probe_sec: float = 0.0,
) -> dict | None:
    """Optionally probe fast X11/Wayland startup crashes synchronously and always watch asynchronously."""
    if quick_probe_sec > 0:
        deadline = time.monotonic() + quick_probe_sec
        while time.monotonic() < deadline:
            rc = proc.poll()
            if rc is not None:
                if rc != 0:
                    new_log = _read_log_tail_since(log_path, log_offset)
                    diag = diagnose_wayland_incompatibility(
                        app_id, new_log, exit_code=rc, title=title
                    )
                    if diag:
                        _record_launch_issue(diag)
                        with PROC_LOCK:
                            if PROCESSES.get(app_id) is proc:
                                PROCESSES.pop(app_id, None)
                        return {"ok": False, **diag}
                return None
            time.sleep(0.05)

    # Watch asynchronously up to 6s for X11/Wayland startup failures.
    t = threading.Thread(
        target=_watch_startup_crash,
        args=(app_id, proc, log_path, log_offset, title, 6.0),
        daemon=True,
    )
    t.start()
    return None


def launch_app(app: str, args: list[str] | None = None) -> dict:
    _, by_id = _resolve_all_apps()
    clean_args = [
        str(a).strip() for a in (args or []) if isinstance(a, str) and str(a).strip()
    ]
    entry = by_id.get(app)
    if not entry:
        direct = _launch_direct_target(app, clean_args)
        if direct is not None:
            return direct
        return {"ok": False, "error": f"Unknown app: {app}"}

    reap_retired_procs(scan_orphans=False)

    if not is_entry_installed(entry):
        return {"ok": False, "error": f"App {app} is not installed yet"}

    existing_proc: subprocess.Popen | None = None
    with PROC_LOCK:
        proc = PROCESSES.get(app)
        if proc is not None and proc.poll() is None:
            existing_proc = proc

    if existing_proc is not None:
        if not clean_args:
            return {
                "ok": True,
                "app": app,
                "pid": existing_proc.pid,
                "alreadyRunning": True,
            }

        ensure_workspace_subdirs()
        cmd = build_app_cmd(app, clean_args, entry=entry)
        env = _gui_env()
        import subprocess

        with open(os.path.join(LOG_DIR, f"hi0-{app}.log"), "ab") as log_file:
            helper_proc = subprocess.Popen(
                cmd,
                env=env,
                stdout=log_file,
                stderr=subprocess.STDOUT,
                start_new_session=True,
            )
        with PROC_LOCK:
            RETIRED_PROCS.append(helper_proc)
        return {
            "ok": True,
            "app": app,
            "pid": helper_proc.pid,
            "alreadyRunning": True,
            "forwardedArgs": clean_args,
        }

    ensure_workspace_subdirs()

    cmd = build_app_cmd(app, clean_args or None, entry=entry)
    env = _gui_env()
    launch_cwd = (
        entry.get("cwd")
        if isinstance(entry.get("cwd"), str) and os.path.isdir(entry["cwd"])
        else None
    )
    log_path = os.path.join(LOG_DIR, f"hi0-{app}.log")
    log_offset = os.path.getsize(log_path) if os.path.exists(log_path) else 0
    _clear_launch_issue(app)
    import subprocess

    with open(log_path, "ab") as log_file:
        proc = subprocess.Popen(
            cmd,
            cwd=launch_cwd,
            env=env,
            stdout=log_file,
            stderr=subprocess.STDOUT,
            start_new_session=True,
        )
    with PROC_LOCK:
        old = PROCESSES.get(app)
        if old is not None and old is not proc:
            RETIRED_PROCS.append(old)
        PROCESSES[app] = proc
    early_err = _probe_or_watch_launch(
        app,
        proc,
        log_path,
        log_offset,
        title=str(entry.get("title") or app),
    )
    if early_err is not None:
        return early_err
    return {"ok": True, "app": app, "pid": proc.pid, "alreadyRunning": False}


_UNINSTALL_STOP_GRACE_SEC = 3.0


def _process_group_alive(pgid: int) -> bool:
    """Return True if any process remains in the given POSIX process group."""
    try:
        os.killpg(pgid, 0)
        return True
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    except OSError:
        return False


def _terminate_process_group(
    proc, grace_sec: float = _UNINSTALL_STOP_GRACE_SEC
) -> None:
    """Stop an app process group with SIGTERM, escalating to SIGKILL on timeout."""
    if proc is None or proc.poll() is not None:
        return

    import subprocess

    pgid: int | None = None
    pid = getattr(proc, "pid", None)
    if isinstance(pid, int) and pid > 0 and hasattr(os, "killpg"):
        with contextlib.suppress(OSError):
            resolved = os.getpgid(pid)
            if resolved > 0 and resolved != os.getpgrp():
                pgid = resolved

    if pgid is not None:
        try:
            os.killpg(pgid, signal.SIGTERM)
        except ProcessLookupError:
            pass
        except OSError:
            with contextlib.suppress(OSError):
                proc.terminate()
    else:
        with contextlib.suppress(OSError):
            proc.terminate()

    grace = max(0.0, grace_sec)
    deadline = time.monotonic() + grace
    with contextlib.suppress(OSError, subprocess.SubprocessError):
        proc.wait(timeout=grace)

    if pgid is not None and proc.poll() is not None:
        while _process_group_alive(pgid):
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                break
            time.sleep(min(0.05, remaining))

    leader_alive = proc.poll() is None
    group_alive = pgid is not None and _process_group_alive(pgid)
    if leader_alive or group_alive:
        if pgid is not None:
            try:
                os.killpg(pgid, signal.SIGKILL)
            except ProcessLookupError:
                pass
            except OSError:
                if proc.poll() is None:
                    with contextlib.suppress(OSError):
                        proc.kill()
        elif leader_alive:
            with contextlib.suppress(OSError):
                proc.kill()

        if proc.poll() is None:
            with contextlib.suppress(OSError, subprocess.SubprocessError):
                proc.wait(timeout=1.0)


def uninstall_app(app_id: str) -> dict:
    """Safely remove a user-installed app under /opt/hi0-apps/user via hi0_app.remove_user_app."""
    clean_id = (app_id or "").strip()
    if not clean_id or not SAFE_SLUG_RE.match(clean_id):
        return {"ok": False, "error": f"Invalid app id: {app_id}", "status": 400}
    if any(str(b.get("id")) == clean_id for b in BUILTIN_APPS):
        return {
            "ok": False,
            "error": f"Built-in app {clean_id} cannot be uninstalled",
            "status": 400,
        }

    import hi0_app

    with INSTALL_LOCK:
        with PROC_LOCK:
            proc = PROCESSES.pop(clean_id, None)
        if proc is not None and proc.poll() is None:
            _terminate_process_group(proc, grace_sec=_UNINSTALL_STOP_GRACE_SEC)
            if proc.poll() is None:
                with PROC_LOCK:
                    RETIRED_PROCS.append(proc)

        res = hi0_app.remove_user_app(clean_id, root=USER_APPS_DIR)
        if not res.get("ok"):
            return {
                "ok": False,
                "error": str(res.get("error") or f"Unable to remove app: {clean_id}"),
                "status": 404,
            }

        # Clear ONLY app-specific cache under ~/.cache/<clean_id>, NEVER /workspace or user data
        cache_dir = os.path.join("/home/guiuser/.cache", clean_id)
        if os.path.isdir(cache_dir):
            import shutil

            shutil.rmtree(cache_dir, ignore_errors=True)

        invalidate_app_discovery_caches()
        invalidate_env_cache()

    payload = status_payload()
    return {
        "ok": True,
        "uninstalled": clean_id,
        "removed": res.get("removed", []),
        "apps": payload["apps"],
    }


def _resolve_guiuser_uid() -> int:
    if pwd is not None:
        try:
            return int(pwd.getpwnam("guiuser").pw_uid)
        except KeyError:
            pass
    return os.getuid()


def _scan_running_gui_comms(target_uid: int | None = None) -> dict[str, int]:
    """Scan `/proc/<pid>/{status,comm}` in-process for live `guiuser` processes (0 subprocess forks)."""
    proc_root = PROC_ROOT
    if not os.path.isdir(proc_root):
        return {}
    want_uid = _resolve_guiuser_uid() if target_uid is None else target_uid
    try:
        pid_names = sorted((n for n in os.listdir(proc_root) if n.isdigit()), key=int)
    except OSError:
        return {}

    found: dict[str, int] = {}
    for pid_str in pid_names:
        status_path = os.path.join(proc_root, pid_str, "status")
        proc_uid: int | None = None
        state_char = ""
        name_from_status = ""
        try:
            with open(status_path, encoding="utf-8", errors="ignore") as sf:
                for line in sf:
                    if line.startswith("Name:"):
                        name_from_status = line[5:].strip()
                    elif line.startswith("State:"):
                        rest = line[6:].lstrip()
                        state_char = rest[0] if rest else ""
                    elif line.startswith("Uid:"):
                        parts = line[4:].split()
                        if parts and parts[0].isdigit():
                            proc_uid = int(parts[0])
                        break
        except OSError:
            continue
        if proc_uid != want_uid or state_char in ("Z", "X", "x"):
            continue
        comm_val = ""
        try:
            with open(
                os.path.join(proc_root, pid_str, "comm"),
                encoding="utf-8",
                errors="ignore",
            ) as cf:
                comm_val = cf.read().rstrip("\r\n")
        except OSError:
            comm_val = name_from_status
        if not comm_val:
            comm_val = name_from_status
        if comm_val:
            found.setdefault(comm_val[:15], int(pid_str))
    return found


def _read_system_processes(
    uptime_sec: float, mem_total_kb: int, limit: int = 20
) -> list[dict]:
    """Read top processes from `/proc/<pid>/{stat,status}` in-process without spawning `ps`."""
    proc_root = PROC_ROOT
    if not os.path.isdir(proc_root) or limit <= 0:
        return []
    try:
        pid_names = [n for n in os.listdir(proc_root) if n.isdigit()]
    except OSError:
        return []

    try:
        clk_tck = float(os.sysconf("SC_CLK_TCK"))
        if clk_tck <= 0:
            clk_tck = 100.0
    except (OSError, ValueError, AttributeError):
        clk_tck = 100.0

    try:
        page_size_kb = os.sysconf("SC_PAGE_SIZE") / 1024.0
        if page_size_kb <= 0:
            page_size_kb = 4.0
    except (OSError, ValueError, AttributeError):
        page_size_kb = 4.0

    uid_cache: dict[int, str] = {}
    rows: list[tuple[float, float, int, dict]] = []
    for pid_str in pid_names:
        pid_dir = os.path.join(proc_root, pid_str)
        try:
            with open(
                os.path.join(pid_dir, "stat"), encoding="utf-8", errors="replace"
            ) as sf:
                stat_text = sf.read()
        except OSError:
            continue
        lparen = stat_text.find("(")
        rparen = stat_text.rfind(")")
        if lparen == -1 or rparen <= lparen:
            continue
        comm = stat_text[lparen + 1 : rparen]
        fields = stat_text[rparen + 2 :].split()
        if len(fields) < 22:
            continue
        try:
            utime = int(fields[11])
            stime = int(fields[12])
            starttime = int(fields[19])
            rss_pages = int(fields[21])
        except ValueError:
            continue

        proc_uid: int | None = None
        rss_kb: float | None = None
        try:
            with open(
                os.path.join(pid_dir, "status"), encoding="utf-8", errors="ignore"
            ) as stf:
                for line in stf:
                    if line.startswith("Uid:"):
                        parts = line.split()
                        if len(parts) >= 3:
                            with contextlib.suppress(ValueError):
                                proc_uid = int(parts[2])
                        elif len(parts) >= 2:
                            with contextlib.suppress(ValueError):
                                proc_uid = int(parts[1])
                    elif line.startswith("VmRSS:"):
                        parts = line.split()
                        if len(parts) >= 2:
                            with contextlib.suppress(ValueError):
                                rss_kb = float(parts[1])
                    if proc_uid is not None and rss_kb is not None:
                        break
        except OSError:
            continue

        if proc_uid is None:
            user_str = ""
        elif proc_uid in uid_cache:
            user_str = uid_cache[proc_uid]
        else:
            if pwd is not None:
                try:
                    user_str = pwd.getpwuid(proc_uid).pw_name
                except KeyError:
                    user_str = str(proc_uid)
            else:
                user_str = str(proc_uid)
            uid_cache[proc_uid] = user_str

        elapsed_sec = uptime_sec - (starttime / clk_tck)
        if elapsed_sec > 0.0:
            cpu_pct = max(0.0, ((utime + stime) / clk_tck / elapsed_sec) * 100.0)
        else:
            cpu_pct = 0.0

        eff_rss_kb = rss_kb if rss_kb is not None else max(0, rss_pages) * page_size_kb
        mem_pct = (
            max(0.0, (eff_rss_kb / mem_total_kb) * 100.0) if mem_total_kb > 0 else 0.0
        )
        pid_int = int(pid_str)
        rows.append(
            (
                cpu_pct,
                mem_pct,
                pid_int,
                {
                    "pid": pid_int,
                    "user": user_str,
                    "cpu": f"{cpu_pct:.1f}",
                    "mem": f"{mem_pct:.1f}",
                    "command": comm,
                },
            )
        )

    rows.sort(key=lambda item: (-item[0], -item[1], item[2]))
    return [item[3] for item in rows[:limit]]


def is_running(
    app: str,
    meta: dict | None = None,
    *,
    running_comms: dict[str, int] | None = None,
) -> tuple[bool, int | None]:
    with PROC_LOCK:
        proc = PROCESSES.get(app)
        if proc is not None:
            if proc.poll() is None and _is_pid_alive_non_zombie(proc.pid):
                return True, proc.pid
            PROCESSES.pop(app, None)
    if meta is None:
        _, by_id = _resolve_all_apps()
        meta = by_id.get(app)
    if not meta:
        return False, None
    bin_name = str(meta.get("bin") or "")
    comm = os.path.basename(bin_name)[:15]
    if not comm:
        return False, None
    comms_map = (
        running_comms if running_comms is not None else _scan_running_gui_comms()
    )
    pid = comms_map.get(comm)
    if pid is not None:
        return True, pid
    return False, None


_DEFAULT_IS_RUNNING_FN = is_running


def read_resource_profile() -> dict:
    """Read live container CPU, RAM, and /workspace disk capacity so Agents can plan memory-safe workloads."""
    cpu_cores = os.cpu_count() or 1
    mem_total_mb = 0
    mem_avail_mb = 0
    if os.path.isfile("/proc/meminfo"):
        try:
            with open("/proc/meminfo", encoding="utf-8", errors="ignore") as f:
                for line in f:
                    if line.startswith("MemTotal:"):
                        parts = line.split()
                        if len(parts) >= 2 and parts[1].isdigit():
                            mem_total_mb = round(int(parts[1]) / 1024)
                    elif line.startswith("MemAvailable:"):
                        parts = line.split()
                        if len(parts) >= 2 and parts[1].isdigit():
                            mem_avail_mb = round(int(parts[1]) / 1024)
        except OSError:
            pass
    disk_total_gb = 0.0
    disk_free_gb = 0.0
    try:
        import shutil

        target = WORKSPACE_DIR if os.path.exists(WORKSPACE_DIR) else "/"
        usage = shutil.disk_usage(target)
        disk_total_gb = round(usage.total / (1024**3), 1)
        disk_free_gb = round(usage.free / (1024**3), 1)
    except OSError:
        pass
    return {
        "cpuCores": cpu_cores,
        "memoryTotalMb": mem_total_mb,
        "memoryAvailableMb": mem_avail_mb,
        "diskTotalGb": disk_total_gb,
        "diskFreeGb": disk_free_gb,
    }


CURRENT_THEME = "dark"
CURATED_CLI_TOOLS = [
    ("python3", ["--version"]),
    ("pip3", ["--version"]),
    ("uv", ["--version"]),
    ("node", ["--version"]),
    ("npm", ["--version"]),
    ("git", ["--version"]),
    ("R", ["--version"]),
    ("ffmpeg", ["-version"]),
    ("rg", ["--version"]),
    ("jq", ["--version"]),
    ("curl", ["--version"]),
    ("sqlite3", ["--version"]),
    ("pandoc", ["--version"]),
    ("gcc", ["--version"]),
    ("gh", ["--version"]),
]


MAX_VENV_METADATA_BYTES = 64 * 1024
MAX_VENV_PACKAGES = 2000


def _find_venv_site_packages_dirs(venv_path: str) -> list[str]:
    """Return real, non-symlinked site-packages directories strictly confined inside venv_path."""
    if not venv_path or os.path.islink(venv_path) or not os.path.isdir(venv_path):
        return []
    real_venv = os.path.realpath(venv_path)
    found: list[str] = []
    for lib_name in ("lib", "lib64"):
        lib_dir = os.path.join(venv_path, lib_name)
        if os.path.islink(lib_dir) or not os.path.isdir(lib_dir):
            continue
        try:
            entries = sorted(os.listdir(lib_dir))
        except OSError:
            continue
        for entry in entries:
            if not entry.startswith("python"):
                continue
            py_dir = os.path.join(lib_dir, entry)
            if os.path.islink(py_dir) or not os.path.isdir(py_dir):
                continue
            sp_dir = os.path.join(py_dir, "site-packages")
            if os.path.islink(sp_dir) or not os.path.isdir(sp_dir):
                continue
            real_sp = os.path.realpath(sp_dir)
            if real_sp == real_venv or real_sp.startswith(real_venv + os.sep):
                found.append(sp_dir)
    return found


def _discover_python_venvs() -> list[dict]:
    candidates = [
        ("workspace (.venv)", os.path.join(WORKSPACE_DIR, ".venv")),
        ("workspace (venv)", os.path.join(WORKSPACE_DIR, "venv")),
        ("hi0-venv", "/home/guiuser/.local/share/hi0-venv"),
        ("opt-hi0-venv", "/opt/hi0-venv"),
    ]
    found: list[dict] = []
    for name, path in candidates:
        if os.path.islink(path) or not os.path.isdir(path):
            continue
        py_bin = os.path.join(path, "bin", "python3")
        if not os.path.lexists(py_bin):
            py_bin = os.path.join(path, "bin", "python")
        cfg_path = os.path.join(path, "pyvenv.cfg")
        has_cfg = os.path.isfile(cfg_path) and not os.path.islink(cfg_path)
        has_sp = bool(_find_venv_site_packages_dirs(path))
        if has_cfg or has_sp or os.path.lexists(py_bin):
            found.append(
                {
                    "name": name,
                    "path": path,
                    "python": py_bin if os.path.lexists(py_bin) else "",
                }
            )
    return found


def _read_metadata_file_safely(path: str, allowed_root: str) -> dict | None:
    """Read a dist-info/METADATA or egg-info/PKG-INFO file read-only without following symlinks."""
    if os.path.islink(path):
        return None
    try:
        real_root = os.path.realpath(allowed_root)
        real_path = os.path.realpath(path)
        if not real_path.startswith(real_root + os.sep):
            return None
        flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0)
        fd = os.open(path, flags)
        try:
            st = os.fstat(fd)
            if not stat.S_ISREG(st.st_mode):
                return None
            with os.fdopen(fd, "rb") as f:
                fd = -1
                raw = f.read(MAX_VENV_METADATA_BYTES)
        finally:
            if fd >= 0:
                try:
                    os.close(fd)
                except OSError:
                    pass
    except OSError:
        return None
    from email.parser import HeaderParser

    try:
        msg = HeaderParser().parsestr(raw.decode("utf-8", errors="replace"))
    except (UnicodeError, ValueError):
        return None
    name = (msg.get("Name") or "").strip()
    if not name:
        return None
    version = (msg.get("Version") or "").strip()
    summary = (msg.get("Summary") or "").strip()[:120]
    return {"name": name, "version": version, "summary": summary}


def _collect_venv_packages(venv_path: str, source_label: str) -> list[dict]:
    """Read installed venv packages strictly in-process from dist-info/METADATA (ZERO subprocess execution)."""
    site_dirs = _find_venv_site_packages_dirs(venv_path)
    if not site_dirs:
        return []
    by_name: dict[str, dict] = {}
    for sp_dir in site_dirs:
        try:
            entries = sorted(os.listdir(sp_dir))
        except OSError:
            continue
        for entry in entries:
            if len(by_name) >= MAX_VENV_PACKAGES:
                break
            full = os.path.join(sp_dir, entry)
            if os.path.islink(full):
                continue
            meta_path: str | None = None
            if entry.endswith(".dist-info") and os.path.isdir(full):
                cand = os.path.join(full, "METADATA")
                if os.path.isfile(cand) and not os.path.islink(cand):
                    meta_path = cand
            elif entry.endswith(".egg-info"):
                if os.path.isdir(full):
                    cand = os.path.join(full, "PKG-INFO")
                    if os.path.isfile(cand) and not os.path.islink(cand):
                        meta_path = cand
                elif os.path.isfile(full):
                    meta_path = full
            if not meta_path:
                continue
            parsed = _read_metadata_file_safely(meta_path, sp_dir)
            if parsed:
                key = parsed["name"].lower()
                by_name[key] = {**parsed, "source": source_label}
    return list(by_name.values())


CLI_TOOLS_CACHE_TTL_SEC = 30.0
_CLI_TOOLS_CACHE_LOCK = threading.Lock()
_CLI_TOOLS_CACHE_KEY: tuple[str, tuple[tuple[str, tuple[str, ...]], ...]] | None = None
_CLI_TOOLS_CACHE_TS: float = 0.0
_CLI_TOOLS_CACHE_VALUE: list[dict] = []


def _probe_cli_tool(tool_name: str, version_args: list[str]) -> dict:
    import shutil

    resolved = shutil.which(tool_name)
    ver = ""
    if resolved:
        import subprocess

        try:
            proc = subprocess.run(
                [resolved, *version_args],
                check=False,
                capture_output=True,
                text=True,
                timeout=1.5,
            )
            first_line = (proc.stdout or proc.stderr or "").strip().splitlines()
            if first_line:
                ver = first_line[0].strip()[:80]
        except (OSError, subprocess.SubprocessError):
            ver = ""
    return {
        "name": tool_name,
        "installed": bool(resolved),
        "path": resolved or "",
        "version": ver,
    }


def _collect_cli_tools() -> list[dict]:
    global _CLI_TOOLS_CACHE_KEY, _CLI_TOOLS_CACHE_TS, _CLI_TOOLS_CACHE_VALUE
    tools = list(CURATED_CLI_TOOLS)
    cache_key = (
        os.environ.get("PATH", ""),
        tuple((name, tuple(args)) for name, args in tools),
    )
    now = time.monotonic()
    with _CLI_TOOLS_CACHE_LOCK:
        if (
            _CLI_TOOLS_CACHE_KEY == cache_key
            and _CLI_TOOLS_CACHE_VALUE
            and (now - _CLI_TOOLS_CACHE_TS) < CLI_TOOLS_CACHE_TTL_SEC
        ):
            return [dict(item) for item in _CLI_TOOLS_CACHE_VALUE]

    if not tools:
        cli_tools: list[dict] = []
    else:
        import concurrent.futures

        max_workers = min(8, len(tools))
        with concurrent.futures.ThreadPoolExecutor(max_workers=max_workers) as executor:
            cli_tools = list(
                executor.map(lambda entry: _probe_cli_tool(entry[0], entry[1]), tools)
            )

    with _CLI_TOOLS_CACHE_LOCK:
        _CLI_TOOLS_CACHE_KEY = cache_key
        _CLI_TOOLS_CACHE_TS = time.monotonic()
        _CLI_TOOLS_CACHE_VALUE = [dict(item) for item in cli_tools]
    return cli_tools


ENV_CACHE_TTL_SEC = CLI_TOOLS_CACHE_TTL_SEC
_ENV_PY_CACHE_LOCK = threading.Lock()
_ENV_PY_CACHE_KEY: tuple | None = None
_ENV_PY_CACHE_TS: float = 0.0
_ENV_PY_CACHE_VALUE: list[dict] | None = None


def invalidate_env_cache() -> None:
    """Clear cached Python package and CLI tool inventories used by inspect_environment()."""
    global _ENV_PY_CACHE_KEY, _ENV_PY_CACHE_TS, _ENV_PY_CACHE_VALUE
    global _CLI_TOOLS_CACHE_KEY, _CLI_TOOLS_CACHE_TS, _CLI_TOOLS_CACHE_VALUE
    with _ENV_PY_CACHE_LOCK:
        _ENV_PY_CACHE_KEY = None
        _ENV_PY_CACHE_TS = 0.0
        _ENV_PY_CACHE_VALUE = None
    with _CLI_TOOLS_CACHE_LOCK:
        _CLI_TOOLS_CACHE_KEY = None
        _CLI_TOOLS_CACHE_TS = 0.0
        _CLI_TOOLS_CACHE_VALUE = []


def _collect_python_packages(venvs: list[dict]) -> list[dict]:
    global _ENV_PY_CACHE_KEY, _ENV_PY_CACHE_TS, _ENV_PY_CACHE_VALUE
    venv_sig: list[tuple[str, str, tuple[tuple, ...]]] = []
    for v in venvs:
        sp_sig = tuple(
            _stat_cache_key(sp_dir, follow_symlinks=True)
            for sp_dir in _find_venv_site_packages_dirs(v["path"])
        )
        venv_sig.append((str(v["name"]), str(v["path"]), sp_sig))
    cache_key = (
        WORKSPACE_DIR,
        _stat_cache_key(DPKG_STATUS_PATH, follow_symlinks=True),
        tuple(venv_sig),
    )
    now = time.monotonic()
    with _ENV_PY_CACHE_LOCK:
        if (
            _ENV_PY_CACHE_KEY == cache_key
            and _ENV_PY_CACHE_VALUE is not None
            and (now - _ENV_PY_CACHE_TS) < ENV_CACHE_TTL_SEC
        ):
            return [dict(item) for item in _ENV_PY_CACHE_VALUE]

    by_pkg: dict[str, dict] = {}
    with contextlib.suppress(OSError, ValueError, KeyError, AttributeError):
        import importlib.metadata

        for dist in importlib.metadata.distributions():
            name = dist.metadata.get("Name") or getattr(dist, "name", None)
            if not name:
                continue
            key = name.lower()
            by_pkg[key] = {
                "name": name,
                "version": dist.version or "",
                "summary": (dist.metadata.get("Summary") or "").strip()[:120],
                "source": "system",
            }

    for v in venvs:
        for item in _collect_venv_packages(v["path"], v["name"]):
            key = str(item.get("name", "")).lower()
            if key:
                by_pkg[key] = item

    python_packages = sorted(
        by_pkg.values(), key=lambda x: str(x.get("name", "")).lower()
    )
    with _ENV_PY_CACHE_LOCK:
        _ENV_PY_CACHE_KEY = cache_key
        _ENV_PY_CACHE_TS = time.monotonic()
        _ENV_PY_CACHE_VALUE = [dict(item) for item in python_packages]
    return [dict(item) for item in python_packages]


def inspect_environment() -> dict:
    """Return a rich live inventory of Python libraries, CLI tools, listening services, and system packages."""
    venvs = _discover_python_venvs()
    python_packages = _collect_python_packages(venvs)

    cli_tools = _collect_cli_tools()

    services: list[dict] = []
    with contextlib.suppress(OSError, ValueError, KeyError, TypeError):
        entries = _load_hi0_guest_symbol("_parse_proc_net_listen_inodes")(
            include_all=True
        )[:24]
        all_inodes: set[int] = set()
        for entry in entries:
            all_inodes.update(entry.get("inodes") or ())
        proc_map = (
            _load_hi0_guest_symbol("_map_inodes_to_processes")(all_inodes)
            if all_inodes
            else {}
        )
        for entry in entries:
            proc_info = None
            for ino in entry.get("inodes") or ():
                if ino in proc_map:
                    proc_info = proc_map[ino]
                    break
            bind = str(entry.get("bind") or "")
            port_str = str(entry["port"])
            local_addr = f"[{bind}]:{port_str}" if ":" in bind else f"{bind}:{port_str}"
            services.append(
                {
                    "address": local_addr,
                    "port": port_str,
                    "process": str((proc_info or {}).get("process") or "")[:40],
                }
            )

    apt_count = len(_get_dpkg_installed_set())
    import shutil

    return {
        "ok": True,
        "theme": CURRENT_THEME,
        "resources": read_resource_profile(),
        "python": {
            "executable": sys.executable,
            "version": sys.version.split()[0],
            "pipAvailable": bool(
                shutil.which("pip3") or shutil.which("pip") or shutil.which("uv")
            ),
            "uvAvailable": bool(shutil.which("uv")),
            "venvs": venvs,
            "packages": python_packages,
        },
        "cliTools": cli_tools,
        "services": services,
        "systemPackageCount": apt_count,
    }


def _read_mount_ids() -> dict[str, str]:
    """Read host-generated `.hi0-mount-id` tokens for warm-start verification without extra `exec` calls."""
    out: dict[str, str] = {}
    for key, path in (
        ("apps", "/opt/hi0-apps/.hi0-mount-id"),
        ("workspace", "/workspace/.hi0/.hi0-mount-id"),
    ):
        try:
            if os.path.isfile(path) and not os.path.islink(path):
                with open(path, encoding="utf-8", errors="ignore") as f:
                    val = f.read(128).strip()
                if val:
                    out[key] = val
        except OSError:
            pass
    return out


def status_payload() -> dict:
    reap_retired_procs(scan_orphans=False)
    entries, _ = _resolve_all_apps()
    use_shared_scan = is_running is _DEFAULT_IS_RUNNING_FN
    shared_comms = _scan_running_gui_comms() if use_shared_scan else None
    apps = []
    for meta in entries:
        app_id = str(meta["id"])
        if use_shared_scan:
            running, pid = is_running(app_id, meta=meta, running_comms=shared_comms)
        else:
            running, pid = is_running(app_id, meta=meta)
        item: dict = {
            "id": app_id,
            "title": str(meta.get("title") or app_id),
            "kind": str(meta.get("kind") or "desktop"),
            "category": str(meta.get("category") or "other"),
            "description": str(meta.get("description") or ""),
            "installed": is_entry_installed(meta),
            "preinstalled": bool(meta.get("preinstalled", False)),
            "running": running,
            "pid": pid,
            "pinnedInDock": bool(meta.get("pinnedInDock", False)),
        }
        if isinstance(meta.get("wmAppIds"), list) and meta["wmAppIds"]:
            item["wmAppIds"] = [
                str(w) for w in meta["wmAppIds"] if isinstance(w, str) and w
            ]
        apps.append(item)

    fw = read_firewall_status()
    recent_issues = get_recent_launch_issues()
    mount_ids = _read_mount_ids()
    out: dict = {
        "ok": True,
        "waylandReady": is_wayland_socket_ready(),
        "firewallActive": fw["firewallActive"],
        "blockedCidrs": fw["blockedCidrs"],
        "theme": CURRENT_THEME,
        "resources": read_resource_profile(),
        "gpu": read_gpu_status(),
        "apps": apps,
    }
    if mount_ids:
        out["mountIds"] = mount_ids
    if recent_issues:
        out["recentLaunchIssues"] = recent_issues
    if fw.get("firewallError"):
        out["firewallError"] = fw["firewallError"]
    return out


def health_payload(view: str | None = None) -> dict:
    """Return a scoped /health response payload.

    Supported views:
      - "live": liveness only (zero filesystem, /proc, app, or Wayland socket probes)
      - "ready": liveness + Wayland socket readiness (zero /proc or app scans)
      - "mounts": liveness + host mount IDs (calls only _read_mount_ids)
      - "full", None, "", or unknown: full status_payload()
    """
    if view == "live":
        return {"ok": True}
    if view == "ready":
        return {"ok": True, "waylandReady": is_wayland_socket_ready()}
    if view == "mounts":
        mount_ids = _read_mount_ids()
        out: dict = {"ok": True}
        if mount_ids:
            out["mountIds"] = mount_ids
        return out
    return status_payload()


def is_wayland_socket_ready(
    socket_path: str | None = None, timeout: float = WAYLAND_PROBE_TIMEOUT_SEC
) -> bool:
    """Return True iff the Wayland AF_UNIX socket actively accepts a connection."""
    path = WAYLAND_SOCKET if socket_path is None else socket_path
    if not path:
        return False
    try:
        with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as sock:
            sock.settimeout(timeout)
            sock.connect(path)
            return True
    except OSError:
        return False


def _parse_content_type(raw: str | None) -> str:
    return (raw or "").split(";", 1)[0].strip().lower()


def _accepts_png(accept_header: str | None) -> bool:
    if not accept_header:
        return False
    for raw_part in accept_header.split(","):
        part = raw_part.strip()
        if not part:
            continue
        segments = [seg.strip() for seg in part.split(";")]
        media_type = segments[0].lower()
        if media_type != "image/png":
            continue
        q_val = 1.0
        for param in segments[1:]:
            if param.lower().startswith("q="):
                try:
                    q_val = float(param[2:].strip())
                except ValueError:
                    q_val = 0.0
        if q_val > 0.0:
            return True
    return False


def _write_pipe_with_timeout(stdin, payload: bytes, timeout: float) -> None:
    """Write payload to a subprocess stdin pipe within timeout seconds."""
    if not payload:
        return
    try:
        fd = stdin.fileno()
    except (AttributeError, OSError, ValueError):
        fd = None
    if not isinstance(fd, int) or isinstance(fd, bool) or fd < 0:
        stdin.write(payload)
        return

    import selectors

    deadline = time.monotonic() + max(0.0, timeout)
    view = memoryview(payload)
    offset = 0
    total = len(payload)
    os.set_blocking(fd, False)
    with selectors.DefaultSelector() as sel:
        sel.register(fd, selectors.EVENT_WRITE)
        while offset < total:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise TimeoutError(
                    f"wl-copy stdin write timed out after {timeout:.2f}s"
                )
            events = sel.select(timeout=remaining)
            if not events:
                raise TimeoutError(
                    f"wl-copy stdin write timed out after {timeout:.2f}s"
                )
            try:
                written = os.write(fd, view[offset:])
            except BlockingIOError:
                continue
            if written <= 0:
                raise BrokenPipeError("wl-copy stdin closed before write completed")
            offset += written


def _is_valid_png(data: bytes) -> bool:
    return len(data) >= len(PNG_SIGNATURE) and data.startswith(PNG_SIGNATURE)


def _run_bounded_stdout(
    cmd: list[str],
    env: dict[str, str],
    max_bytes: int,
    timeout: float,
) -> tuple[int, bytes, bool]:
    """Run a subprocess and read stdout up to max_bytes without unbounded buffering.

    Returns (returncode, stdout_bytes, exceeded_limit).
    If stdout exceeds max_bytes, the child process is terminated immediately.
    """
    import selectors
    import subprocess

    proc = subprocess.Popen(
        cmd,
        env=env,
        stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE,
        stderr=subprocess.DEVNULL,
    )
    assert proc.stdout is not None
    limit = max(0, max_bytes)
    buf = bytearray()
    exceeded = False
    completed = False
    deadline = time.monotonic() + max(0.0, timeout)

    try:
        try:
            fd = proc.stdout.fileno()
        except (AttributeError, OSError, ValueError):
            fd = None

        if isinstance(fd, int) and not isinstance(fd, bool) and fd >= 0:
            os.set_blocking(fd, False)
            with selectors.DefaultSelector() as sel:
                sel.register(fd, selectors.EVENT_READ)
                while True:
                    remaining = deadline - time.monotonic()
                    if remaining <= 0:
                        raise subprocess.TimeoutExpired(cmd, timeout)
                    events = sel.select(timeout=remaining)
                    if not events:
                        raise subprocess.TimeoutExpired(cmd, timeout)
                    try:
                        chunk = os.read(fd, min(65536, limit + 1 - len(buf)))
                    except BlockingIOError:
                        continue
                    if not chunk:
                        break
                    buf.extend(chunk)
                    if len(buf) > limit:
                        exceeded = True
                        break
        else:
            while True:
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    raise subprocess.TimeoutExpired(cmd, timeout)
                chunk = proc.stdout.read(min(65536, limit + 1 - len(buf)))
                if not chunk:
                    break
                buf.extend(chunk)
                if len(buf) > limit:
                    exceeded = True
                    break
        completed = True
    finally:
        with contextlib.suppress(OSError):
            proc.stdout.close()
        if exceeded or not completed:
            _cleanup_failed_clipboard_proc(proc)
        else:
            remaining = max(0.05, deadline - time.monotonic())
            try:
                proc.wait(timeout=remaining)
            except subprocess.TimeoutExpired:
                _cleanup_failed_clipboard_proc(proc)
                raise

    if exceeded:
        return -1, bytes(buf[: limit + 1]), True
    rc = proc.returncode if isinstance(proc.returncode, int) else -1
    return rc, bytes(buf), False


def _cleanup_failed_clipboard_proc(proc) -> None:
    """Terminate a failed/stalled wl-copy child and track it for reaping."""
    import subprocess

    if proc.poll() is None:
        terminated = False
        try:
            proc.terminate()
            terminated = True
        except OSError:
            with contextlib.suppress(OSError):
                proc.kill()
        if terminated:
            try:
                proc.wait(timeout=0.2)
            except (OSError, subprocess.SubprocessError):
                with contextlib.suppress(OSError):
                    proc.kill()
    with PROC_LOCK:
        RETIRED_PROCS.append(proc)


def set_clipboard(
    data: str | bytes,
    mime_type: str | None = None,
    timeout: float = CLIPBOARD_WRITE_TIMEOUT_SEC,
) -> dict:
    import subprocess

    env = _gui_env()
    reap_retired_procs(scan_orphans=False)
    raw_bytes = data.encode("utf-8") if isinstance(data, str) else bytes(data)
    if len(raw_bytes) == 0:
        try:
            clear_proc = subprocess.run(
                ["wl-copy", "--clear"],
                check=False,
                env=env,
                stdin=subprocess.DEVNULL,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                timeout=timeout,
            )
            if clear_proc.returncode == 0:
                _invalidate_clipboard_cache()
                return {"ok": True, "bytes": 0, "cleared": True}
            return {
                "ok": False,
                "error": f"wl-copy --clear exited with {clear_proc.returncode}",
            }
        except (OSError, subprocess.SubprocessError) as err:
            return {"ok": False, "error": str(err)}

    cmd = ["wl-copy", "--type", mime_type] if mime_type else ["wl-copy"]
    proc = None
    try:
        proc = subprocess.Popen(
            cmd,
            stdin=subprocess.PIPE,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            env=env,
            start_new_session=True,
        )
        assert proc.stdin is not None
        try:
            _write_pipe_with_timeout(proc.stdin, raw_bytes, timeout)
        finally:
            with contextlib.suppress(OSError):
                proc.stdin.close()
        with PROC_LOCK:
            RETIRED_PROCS.append(proc)
        _invalidate_clipboard_cache()
        res: dict[str, object] = {"ok": True, "bytes": len(raw_bytes)}
        if mime_type:
            res["mimeType"] = mime_type
        return res
    except TimeoutError as err:
        if proc is not None:
            _cleanup_failed_clipboard_proc(proc)
        return {"ok": False, "error": str(err)}
    except (OSError, subprocess.SubprocessError) as err:
        if proc is not None:
            _cleanup_failed_clipboard_proc(proc)
        return {"ok": False, "error": str(err)}


_LAZY_HI0_GUEST_EXPORTS: dict[str, tuple[str, str]] = {
    "AtspiBridge": ("hi0_guest.atspi_bridge", "AtspiBridge"),
    "AtspiBridgeError": ("hi0_guest.atspi_bridge", "AtspiBridgeError"),
    "AuthProxyHandler": ("hi0_guest.auth_proxy", "AuthProxyHandler"),
    "AuthProxyHTTPServer": ("hi0_guest.auth_proxy", "AuthProxyHTTPServer"),
    "_UnixConnectionPool": ("hi0_guest.auth_proxy", "_UnixConnectionPool"),
    "_UnixHTTPConnection": ("hi0_guest.auth_proxy", "_UnixHTTPConnection"),
    "_is_allowed_dev_port": ("hi0_guest.dev_ports", "_is_allowed_dev_port"),
    "_map_inodes_to_processes": ("hi0_guest.dev_ports", "_map_inodes_to_processes"),
    "_parse_proc_net_listen_inodes": (
        "hi0_guest.dev_ports",
        "_parse_proc_net_listen_inodes",
    ),
    "_relay_bidirectional_sockets": (
        "hi0_guest.dev_ports",
        "_relay_bidirectional_sockets",
    ),
    "apply_theme": ("hi0_guest.theme_sync", "apply_theme"),
    "discover_dev_ports": ("hi0_guest.dev_ports", "discover_dev_ports"),
}
_LAZY_LOAD_LOCK = threading.RLock()


def _load_hi0_guest_symbol(name: str):
    cached = globals().get(name)
    if cached is not None:
        return cached
    target = _LAZY_HI0_GUEST_EXPORTS.get(name)
    if target is None:
        raise AttributeError(f"module {__name__!r} has no attribute {name!r}")
    with _LAZY_LOAD_LOCK:
        cached = globals().get(name)
        if cached is not None:
            return cached
        import importlib

        mod_name, attr_name = target
        mod = importlib.import_module(mod_name)
        value = getattr(mod, attr_name)
        globals()[name] = value
        return value


def _atspi_http_errors() -> tuple[type[BaseException], ...]:
    base: tuple[type[BaseException], ...] = (
        ImportError,
        OSError,
        RuntimeError,
        ValueError,
        TypeError,
        AttributeError,
    )
    mod = sys.modules.get("hi0_guest.atspi_bridge")
    if mod is not None:
        bridge_errors = getattr(mod, "_ATSPI_ERRORS", ())
        if isinstance(bridge_errors, tuple):
            return (*base, *bridge_errors)
    return base


def _get_atspi_bridge():
    cached = globals().get("ATSPI_BRIDGE")
    if cached is not None:
        return cached
    with _LAZY_LOAD_LOCK:
        cached = globals().get("ATSPI_BRIDGE")
        if cached is not None:
            return cached
        bridge_cls = _load_hi0_guest_symbol("AtspiBridge")
        bridge = bridge_cls()
        globals()["ATSPI_BRIDGE"] = bridge
        return bridge


def __getattr__(name: str):
    if name == "ATSPI_BRIDGE":
        return _get_atspi_bridge()
    if name == "shutil":
        import shutil as _shutil

        globals()["shutil"] = _shutil
        return _shutil
    if name == "subprocess":
        import subprocess as _subprocess

        globals()["subprocess"] = _subprocess
        return _subprocess
    if name in _LAZY_HI0_GUEST_EXPORTS:
        return _load_hi0_guest_symbol(name)
    raise AttributeError(f"module {__name__!r} has no attribute {name!r}")


def __dir__() -> list[str]:
    return sorted(set(globals()) | set(__all__) | {"ATSPI_BRIDGE"})


__all__ = [
    "AtspiBridge",  # noqa: F822
    "AtspiBridgeError",  # noqa: F822
    "AuthProxyHTTPServer",  # noqa: F822
    "AuthProxyHandler",  # noqa: F822
    "_UnixConnectionPool",  # noqa: F822
    "_UnixHTTPConnection",  # noqa: F822
    "_is_allowed_dev_port",  # noqa: F822
    "_map_inodes_to_processes",  # noqa: F822
    "_parse_proc_net_listen_inodes",  # noqa: F822
    "_relay_bidirectional_sockets",  # noqa: F822
    "apply_theme",  # noqa: F822
    "discover_dev_ports",  # noqa: F822
]

_DEV_PORTS_CACHE_TTL_SEC = 0.75
_DEV_PORTS_CACHE_LOCK = threading.Lock()
_DEV_PORTS_CACHE_COND = threading.Condition(_DEV_PORTS_CACHE_LOCK)
_DEV_PORTS_CACHE: tuple[float, list[dict]] | None = None


class _DevPortsFlight:
    __slots__ = ("done", "error", "ports")

    def __init__(self) -> None:
        self.done = False
        self.ports: list[dict] | None = None
        self.error: BaseException | None = None


_DEV_PORTS_INFLIGHT: _DevPortsFlight | None = None


def _copy_dev_ports(entries: list[dict]) -> list[dict]:
    return [dict(entry) if isinstance(entry, dict) else entry for entry in entries]


def _reset_dev_ports_cache() -> None:
    """Clear the cached guest dev-port list (primarily for tests)."""
    global _DEV_PORTS_CACHE
    with _DEV_PORTS_CACHE_COND:
        _DEV_PORTS_CACHE = None


def _get_cached_dev_ports() -> list[dict]:
    """Coalesce concurrent dev-port scans and cache successful results briefly."""
    global _DEV_PORTS_CACHE, _DEV_PORTS_INFLIGHT
    with _DEV_PORTS_CACHE_COND:
        now = time.monotonic()
        if (
            _DEV_PORTS_CACHE is not None
            and now - _DEV_PORTS_CACHE[0] < _DEV_PORTS_CACHE_TTL_SEC
        ):
            return _copy_dev_ports(_DEV_PORTS_CACHE[1])
        flight = _DEV_PORTS_INFLIGHT
        if flight is not None:
            while not flight.done:
                _DEV_PORTS_CACHE_COND.wait()
            if flight.error is not None:
                raise flight.error
            return _copy_dev_ports(flight.ports or [])
        flight = _DevPortsFlight()
        _DEV_PORTS_INFLIGHT = flight

    # Release lock while discover_dev_ports() scans /proc so other endpoints stay responsive.
    try:
        discovered = list(_load_hi0_guest_symbol("discover_dev_ports")())
        snapshot = _copy_dev_ports(discovered)
    except BaseException as err:
        with _DEV_PORTS_CACHE_COND:
            flight.error = err
            flight.done = True
            if _DEV_PORTS_INFLIGHT is flight:
                _DEV_PORTS_INFLIGHT = None
            _DEV_PORTS_CACHE_COND.notify_all()
        raise

    completed_at = time.monotonic()
    with _DEV_PORTS_CACHE_COND:
        flight.ports = snapshot
        flight.done = True
        _DEV_PORTS_CACHE = (completed_at, snapshot)
        if _DEV_PORTS_INFLIGHT is flight:
            _DEV_PORTS_INFLIGHT = None
        _DEV_PORTS_CACHE_COND.notify_all()
    return _copy_dev_ports(snapshot)


_CLIPBOARD_CACHE_TTL_SEC = 0.2
_CLIPBOARD_CACHE_LOCK = threading.Lock()
_CLIPBOARD_CACHE_COND = threading.Condition(_CLIPBOARD_CACHE_LOCK)
_CLIPBOARD_CACHE_GENERATION = 0


class _ClipboardSnapshot:
    __slots__ = (
        "accept_image",
        "body",
        "content_type",
        "error",
        "etag",
        "kind",
        "sha256",
    )

    def __init__(
        self,
        *,
        kind: str,
        accept_image: bool,
        content_type: str,
        body: bytes,
        sha256: str | None = None,
        etag: str | None = None,
        error: str | None = None,
    ) -> None:
        self.kind = kind
        self.accept_image = accept_image
        self.content_type = content_type
        self.body = body
        self.sha256 = sha256
        self.etag = etag
        self.error = error


class _ClipboardFlight:
    __slots__ = ("accept_image", "done", "error", "generation", "snapshot")

    def __init__(self, accept_image: bool, generation: int) -> None:
        self.accept_image = accept_image
        self.generation = generation
        self.done = False
        self.snapshot: _ClipboardSnapshot | None = None
        self.error: BaseException | None = None


_CLIPBOARD_CACHE: tuple[float, _ClipboardSnapshot] | None = None
_CLIPBOARD_INFLIGHT: _ClipboardFlight | None = None


def _invalidate_clipboard_cache() -> None:
    """Immediately invalidate the short-TTL clipboard snapshot cache."""
    global _CLIPBOARD_CACHE, _CLIPBOARD_CACHE_GENERATION
    with _CLIPBOARD_CACHE_COND:
        _CLIPBOARD_CACHE = None
        _CLIPBOARD_CACHE_GENERATION += 1


def _if_none_match_matches(header_value: str | None, etag: str | None) -> bool:
    if not header_value or not etag:
        return False
    for raw_tag in header_value.split(","):
        tag = raw_tag.strip()
        if not tag:
            continue
        if tag == "*":
            return True
        if tag.startswith("W/"):
            tag = tag[2:].strip()
        if tag == etag:
            return True
    return False


def _read_clipboard_snapshot_uncached(accept_image: bool) -> _ClipboardSnapshot:
    import hashlib

    env = _gui_env()
    if accept_image:
        types_rc, types_raw, types_exceeded = _run_bounded_stdout(
            ["wl-paste", "--list-types"],
            env=env,
            max_bytes=MAX_CLIPBOARD_TYPES_BYTES,
            timeout=2.5,
        )
        if types_rc == 0 and not types_exceeded:
            offered_types = {
                line.strip().lower()
                for line in types_raw.decode("utf-8", errors="replace").splitlines()
                if line.strip()
            }
            if "image/png" in offered_types:
                img_rc, png_bytes, img_exceeded = _run_bounded_stdout(
                    ["wl-paste", "--no-newline", "--type", "image/png"],
                    env=env,
                    max_bytes=MAX_CLIPBOARD_IMAGE_BYTES,
                    timeout=4.0,
                )
                if img_exceeded or len(png_bytes) > MAX_CLIPBOARD_IMAGE_BYTES:
                    return _ClipboardSnapshot(
                        kind="too_large",
                        accept_image=accept_image,
                        content_type="application/json",
                        body=b"",
                        error="Guest clipboard image exceeds 16 MiB limit",
                    )
                if img_rc == 0 and png_bytes and _is_valid_png(png_bytes):
                    digest = hashlib.sha256(png_bytes).hexdigest()
                    return _ClipboardSnapshot(
                        kind="image",
                        accept_image=accept_image,
                        content_type="image/png",
                        body=png_bytes,
                        sha256=digest,
                        etag=f'"image/png:{digest}"',
                    )

    text_rc, text_raw, text_exceeded = _run_bounded_stdout(
        ["wl-paste", "--no-newline"],
        env=env,
        max_bytes=MAX_CLIPBOARD_TEXT_BYTES,
        timeout=2.5,
    )
    if text_exceeded or len(text_raw) > MAX_CLIPBOARD_TEXT_BYTES:
        return _ClipboardSnapshot(
            kind="too_large",
            accept_image=accept_image,
            content_type="application/json",
            body=b"",
            error="Guest clipboard payload exceeds 1 MiB limit",
        )
    text = text_raw.decode("utf-8", errors="replace") if text_rc == 0 else ""
    text_bytes = text.encode("utf-8")
    if len(text_bytes) > MAX_CLIPBOARD_TEXT_BYTES:
        return _ClipboardSnapshot(
            kind="too_large",
            accept_image=accept_image,
            content_type="application/json",
            body=b"",
            error="Guest clipboard payload exceeds 1 MiB limit",
        )
    text_digest: str | None = (
        hashlib.sha256(text_bytes).hexdigest() if text_bytes else None
    )
    etag = f'"text/plain:{text_digest}"' if text_digest else None
    json_bytes = json.dumps({"ok": True, "text": text}).encode("utf-8")
    return _ClipboardSnapshot(
        kind="text",
        accept_image=accept_image,
        content_type="application/json",
        body=json_bytes,
        sha256=text_digest,
        etag=etag,
    )


def _snapshot_satisfies_accept(
    snapshot: _ClipboardSnapshot, accept_image: bool
) -> bool:
    if snapshot.accept_image == accept_image:
        return True
    return snapshot.accept_image and snapshot.kind != "image"


def _get_cached_clipboard_snapshot(accept_image: bool) -> _ClipboardSnapshot:
    """Coalesce concurrent clipboard reads and cache a single snapshot briefly."""
    global _CLIPBOARD_CACHE, _CLIPBOARD_INFLIGHT
    while True:
        with _CLIPBOARD_CACHE_COND:
            now = time.monotonic()
            if (
                _CLIPBOARD_CACHE is not None
                and now - _CLIPBOARD_CACHE[0] < _CLIPBOARD_CACHE_TTL_SEC
                and _snapshot_satisfies_accept(_CLIPBOARD_CACHE[1], accept_image)
            ):
                return _CLIPBOARD_CACHE[1]
            flight = _CLIPBOARD_INFLIGHT
            if flight is not None:
                while not flight.done:
                    _CLIPBOARD_CACHE_COND.wait()
                if flight.error is not None:
                    raise flight.error
                if flight.snapshot is not None and _snapshot_satisfies_accept(
                    flight.snapshot, accept_image
                ):
                    return flight.snapshot
                continue
            flight = _ClipboardFlight(accept_image, _CLIPBOARD_CACHE_GENERATION)
            _CLIPBOARD_INFLIGHT = flight
            break

    try:
        snapshot = _read_clipboard_snapshot_uncached(accept_image)
    except BaseException as err:
        with _CLIPBOARD_CACHE_COND:
            flight.error = err
            flight.done = True
            if _CLIPBOARD_INFLIGHT is flight:
                _CLIPBOARD_INFLIGHT = None
            _CLIPBOARD_CACHE_COND.notify_all()
        raise

    completed_at = time.monotonic()
    with _CLIPBOARD_CACHE_COND:
        flight.snapshot = snapshot
        flight.done = True
        if _CLIPBOARD_CACHE_GENERATION == flight.generation:
            _CLIPBOARD_CACHE = (completed_at, snapshot)
        if _CLIPBOARD_INFLIGHT is flight:
            _CLIPBOARD_INFLIGHT = None
        _CLIPBOARD_CACHE_COND.notify_all()
    return snapshot


class Handler(LiteHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    timeout = CLIENT_SOCKET_TIMEOUT_SEC

    def _read_raw_body(self, max_bytes: int) -> tuple[bytes | None, str | None, int]:
        if (self.headers.get("Transfer-Encoding") or "").strip():
            self.close_connection = True
            return None, "Transfer-Encoding is not supported", 501
        raw_len = (self.headers.get("Content-Length") or "").strip()
        if not raw_len:
            return b"", None, 200
        try:
            length = int(raw_len)
        except ValueError:
            self.close_connection = True
            return None, "Invalid Content-Length header", 400
        if length < 0:
            self.close_connection = True
            return None, "Invalid Content-Length header", 400
        if length > max_bytes:
            self.close_connection = True
            return (
                None,
                f"Request body too large (max {max_bytes} bytes)",
                413,
            )
        if length == 0:
            return b"", None, 200
        try:
            raw = self.rfile.read(length)
        except TimeoutError:
            self.close_connection = True
            return None, "Request body read timed out", 408
        if len(raw) < length:
            self.close_connection = True
            return None, "Incomplete request body", 400
        return raw, None, 200

    def _read_json_body(self) -> tuple[dict | None, str | None, int]:
        if (self.headers.get("Transfer-Encoding") or "").strip():
            self.close_connection = True
            return None, "Transfer-Encoding is not supported", 501
        raw_len = (self.headers.get("Content-Length") or "").strip()
        if not raw_len:
            return {}, None, 200
        try:
            length = int(raw_len)
        except ValueError:
            self.close_connection = True
            return None, "Invalid Content-Length header", 400
        if length < 0:
            self.close_connection = True
            return None, "Invalid Content-Length header", 400
        if length > MAX_JSON_BODY_BYTES:
            self.close_connection = True
            return (
                None,
                f"Request body too large (max {MAX_JSON_BODY_BYTES} bytes)",
                413,
            )
        if length == 0:
            return {}, None, 200
        try:
            raw = self.rfile.read(length)
        except TimeoutError:
            self.close_connection = True
            return None, "Request body read timed out", 408
        if len(raw) < length:
            self.close_connection = True
            return None, "Incomplete request body", 400
        try:
            body = json.loads(raw.decode("utf-8"))
        except (UnicodeDecodeError, ValueError):
            return None, "Invalid JSON", 400
        if not isinstance(body, dict):
            return None, "JSON body must be an object", 400
        return body, None, 200

    def _send_no_content(self) -> None:
        self.send_response(204)
        if self.close_connection:
            self.send_header("Connection", "close")
        try:
            self.end_headers()
        except OSError:
            self.close_connection = True

    def _send_not_modified(
        self,
        *,
        extra_headers: dict[str, str] | None = None,
    ) -> None:
        self.send_response(304)
        if extra_headers:
            for k, v in extra_headers.items():
                self.send_header(k, v)
        if self.close_connection:
            self.send_header("Connection", "close")
        try:
            self.end_headers()
        except OSError:
            self.close_connection = True

    def _handle_clipboard_read(self) -> None:
        import subprocess

        clipboard_base_headers = {
            "Cache-Control": "no-store",
            "X-Content-Type-Options": "nosniff",
        }
        try:
            accept_image = _accepts_png(self.headers.get("Accept"))
            snapshot = _get_cached_clipboard_snapshot(accept_image)
            if snapshot.kind == "too_large":
                self._send_json(
                    413,
                    {
                        "ok": False,
                        "error": snapshot.error
                        or "Guest clipboard payload exceeds size limit",
                    },
                    extra_headers=clipboard_base_headers,
                )
                return
            extra_headers = dict(clipboard_base_headers)
            if snapshot.sha256:
                extra_headers["X-Hi0-Clipboard-Sha256"] = snapshot.sha256
            if snapshot.etag:
                extra_headers["ETag"] = snapshot.etag
            if _if_none_match_matches(self.headers.get("If-None-Match"), snapshot.etag):
                self._send_not_modified(extra_headers=extra_headers)
                return
            self._send_bytes(
                200,
                snapshot.content_type,
                snapshot.body,
                extra_headers=extra_headers,
            )
        except (OSError, subprocess.SubprocessError) as err:
            self._send_json(
                200,
                {"ok": True, "text": "", "note": str(err)},
                extra_headers=clipboard_base_headers,
            )

    def do_HEAD(self) -> None:
        if not self._authorize_request():
            return
        path = self.path.partition("?")[0]
        if path == "/clipboard":
            self._handle_clipboard_read()
            return
        self._send_json(404, {"ok": False, "error": "Not found"})

    def do_GET(self) -> None:
        if not self._authorize_request():
            return
        path, _, query_str = self.path.partition("?")
        if path.startswith("/apps/") and path.endswith("/icon"):
            raw_id = path[len("/apps/") : -len("/icon")]
            if "/" in raw_id:
                self._send_json(400, {"ok": False, "error": "Invalid app ID"})
                return
            import urllib.parse

            app_id = urllib.parse.unquote(raw_id)
            if not is_valid_app_icon_id(app_id):
                self._send_json(400, {"ok": False, "error": "Invalid app ID"})
                return
            try:
                resolved = resolve_app_icon(app_id)
            except (OSError, ValueError, RuntimeError) as err:
                self._send_json(500, {"ok": False, "error": str(err)})
                return
            if resolved is None:
                self._send_no_content()
                return
            data, content_type = resolved
            self._send_bytes(200, content_type, data)
            return
        if path == "/dev/ports":
            try:
                self._send_json(
                    200,
                    {
                        "ok": True,
                        "ports": _get_cached_dev_ports(),
                    },
                )
            except (OSError, ValueError, RuntimeError) as err:
                self._send_json(500, {"ok": False, "error": str(err), "ports": []})
            return
        if path == "/health":
            try:
                view: str | None = None
                if query_str:
                    import urllib.parse

                    qs = urllib.parse.parse_qs(query_str)
                    raw_view = (qs.get("view") or [""])[0].strip().lower()
                    if raw_view:
                        view = raw_view
                self._send_json(200, health_payload(view))
            except (OSError, ValueError, RuntimeError) as err:
                self._send_json(500, {"ok": False, "error": str(err)})
            return
        if path == "/launch/issues":
            import urllib.parse

            try:
                qs = urllib.parse.parse_qs(query_str)
                req_app = (qs.get("app") or [""])[0].strip() or None
                self._send_json(
                    200, {"ok": True, "issues": get_recent_launch_issues(req_app)}
                )
            except (OSError, ValueError, RuntimeError) as err:
                self._send_json(500, {"ok": False, "error": str(err), "issues": []})
            return
        if path == "/env":
            try:
                self._send_json(200, inspect_environment())
            except (OSError, ValueError, RuntimeError) as err:
                self._send_json(500, {"ok": False, "error": str(err)})
            return
        if path == "/atspi/apps":
            try:
                apps = _get_atspi_bridge().list_apps()
                self._send_json(200, {"ok": True, "apps": apps})
            except TimeoutError as err:
                self._send_json(504, {"ok": False, "error": str(err), "apps": []})
            except _atspi_http_errors() as err:
                self._send_json(502, {"ok": False, "error": str(err), "apps": []})
            return
        if path == "/clipboard":
            self._handle_clipboard_read()
            return
        if path == "/system/status":
            try:
                uptime_sec = 0.0
                with (
                    contextlib.suppress(OSError, ValueError, IndexError),
                    open(os.path.join(PROC_ROOT, "uptime"), encoding="utf-8") as f,
                ):
                    uptime_sec = float(f.read().split()[0])
                mem_total_kb = 0
                mem_avail_kb = 0
                with (
                    contextlib.suppress(OSError, ValueError, IndexError),
                    open(os.path.join(PROC_ROOT, "meminfo"), encoding="utf-8") as f,
                ):
                    for line in f:
                        if line.startswith("MemTotal:"):
                            mem_total_kb = int(line.split()[1])
                        elif line.startswith("MemAvailable:"):
                            mem_avail_kb = int(line.split()[1])
                mem_total_mb = mem_total_kb // 1024
                mem_avail_mb = mem_avail_kb // 1024
                load_avg = list(os.getloadavg()) if hasattr(os, "getloadavg") else []
                import shutil

                ws_usage = (
                    shutil.disk_usage(WORKSPACE_DIR)
                    if os.path.isdir(WORKSPACE_DIR)
                    else None
                )
                processes = _read_system_processes(
                    uptime_sec=uptime_sec,
                    mem_total_kb=mem_total_kb,
                    limit=20,
                )
                self._send_json(
                    200,
                    {
                        "ok": True,
                        "uptimeSec": round(uptime_sec, 1),
                        "loadAvg": [round(v, 2) for v in load_avg],
                        "memory": {
                            "totalMb": mem_total_mb,
                            "availableMb": mem_avail_mb,
                            "usedMb": max(0, mem_total_mb - mem_avail_mb),
                        },
                        "workspaceDisk": (
                            {
                                "totalGb": round(ws_usage.total / (1024**3), 2),
                                "freeGb": round(ws_usage.free / (1024**3), 2),
                            }
                            if ws_usage
                            else None
                        ),
                        "processes": processes,
                    },
                )
            except (
                OSError,
                ValueError,
                RuntimeError,
            ) as err:
                self._send_json(500, {"ok": False, "error": str(err)})
            return
        self._send_json(404, {"ok": False, "error": "Not found"})

    def do_POST(self) -> None:
        if not self._authorize_request():
            return
        path = self.path.partition("?")[0]
        if (
            path == "/clipboard"
            and _parse_content_type(self.headers.get("Content-Type")) == "image/png"
        ):
            raw_body, raw_err, raw_status = self._read_raw_body(
                MAX_CLIPBOARD_IMAGE_BYTES
            )
            if raw_err is not None or raw_body is None:
                self._send_json(
                    raw_status,
                    {"ok": False, "error": raw_err or "Invalid image payload"},
                )
                return
            if len(raw_body) == 0:
                self._send_json(400, {"ok": False, "error": "Empty image/png payload"})
                return
            if not _is_valid_png(raw_body):
                self._send_json(
                    400, {"ok": False, "error": "Invalid image/png signature"}
                )
                return
            try:
                res = set_clipboard(raw_body, mime_type="image/png")
                _invalidate_clipboard_cache()
                self._send_json(200 if res.get("ok") else 500, res)
            except (OSError, ValueError, RuntimeError) as exc:
                self._send_json(500, {"ok": False, "error": str(exc)})
            return
        body, err, err_status = self._read_json_body()
        if err is not None or body is None:
            self._send_json(err_status, {"ok": False, "error": err or "Invalid JSON"})
            return

        if path == "/launch":
            import subprocess

            app = str(body.get("app", ""))
            try:
                res = launch_app(app, body.get("args"))
                self._send_json(200 if res.get("ok") else 400, res)
            except ValueError as exc:
                self._send_json(400, {"ok": False, "error": str(exc)})
            except (
                OSError,
                RuntimeError,
                subprocess.SubprocessError,
                KeyError,
                TypeError,
            ) as exc:
                self._send_json(500, {"ok": False, "error": str(exc)})
            return
        if path == "/atspi/observe":
            try:
                app_name = body.get("app")
                win_title = body.get("windowTitle")
                max_nodes = int(body.get("maxNodes") or 80)
                raw_pid = body.get("pid")
                pid_val = (
                    raw_pid
                    if isinstance(raw_pid, int)
                    and not isinstance(raw_pid, bool)
                    and raw_pid > 0
                    else None
                )
                raw_query = body.get("query")
                query_val = (
                    str(raw_query)
                    if isinstance(raw_query, str) and raw_query.strip()
                    else None
                )
                include_offscreen = bool(body.get("includeOffscreen", False))
                out = _get_atspi_bridge().observe(
                    str(app_name) if isinstance(app_name, str) and app_name else None,
                    str(win_title)
                    if isinstance(win_title, str) and win_title
                    else None,
                    max_nodes,
                    pid=pid_val,
                    query=query_val,
                    include_offscreen=include_offscreen,
                )
                self._send_json(200, {"ok": True, **out})
            except TimeoutError as err:
                self._send_json(504, {"ok": False, "error": str(err)})
            except _atspi_http_errors() as err:
                self._send_json(502, {"ok": False, "error": str(err)})
            return
        if path == "/atspi/act":
            node_path = body.get("path")
            action = str(body.get("action") or "click")
            text = body.get("text")
            raw_expected_role = body.get("expectedRole")
            raw_expected_name = body.get("expectedName")
            expected_role = (
                str(raw_expected_role)
                if isinstance(raw_expected_role, str) and raw_expected_role.strip()
                else None
            )
            expected_name = (
                str(raw_expected_name)
                if isinstance(raw_expected_name, str) and raw_expected_name.strip()
                else None
            )
            if not isinstance(node_path, list) or not all(
                isinstance(x, int) for x in node_path
            ):
                self._send_json(
                    400, {"ok": False, "error": "Missing integer path array"}
                )
                return
            try:
                out = _get_atspi_bridge().act(
                    node_path,
                    action,
                    str(text) if text is not None else None,
                    expected_role=expected_role,
                    expected_name=expected_name,
                )
                self._send_json(200, out)
            except TimeoutError as err:
                self._send_json(504, {"ok": False, "error": str(err)})
            except _atspi_http_errors() as err:
                self._send_json(502, {"ok": False, "error": str(err)})
            return
        if path == "/clipboard":
            text = body.get("text")
            if not isinstance(text, str):
                self._send_json(400, {"ok": False, "error": "Missing text string"})
                return
            if len(text.encode("utf-8")) > MAX_CLIPBOARD_TEXT_BYTES:
                self._send_json(
                    413,
                    {
                        "ok": False,
                        "error": "Guest clipboard payload exceeds 1 MiB limit",
                    },
                )
                return
            try:
                res = set_clipboard(text)
                _invalidate_clipboard_cache()
                self._send_json(200 if res.get("ok") else 500, res)
            except (OSError, ValueError, RuntimeError) as err:
                self._send_json(500, {"ok": False, "error": str(err)})
            return
        if path == "/theme":
            mode = str(body.get("theme") or "dark")
            try:
                res = _load_hi0_guest_symbol("apply_theme")(mode)
                self._send_json(200 if res.get("ok") else 500, res)
            except (OSError, ValueError, RuntimeError) as err:
                self._send_json(500, {"ok": False, "error": str(err)})
            return
        self._send_json(404, {"ok": False, "error": "Not found"})

    def do_CONNECT(self) -> None:
        """Loopback-only TCP tunnel (`CONNECT /dev/tunnel/<port>` or `CONNECT 127.0.0.1:<port>`)
        allowing host wland-hub to proxy any guest dev server (HTTP, WebSocket HMR, DB)
        over the existing launcherPort without container restarts."""
        if not self._authorize_request(is_connect=True):
            return
        raw_target = (self.path or "").strip()
        port_num: int | None = None
        if raw_target.startswith("/dev/tunnel/"):
            raw_port = (
                raw_target[len("/dev/tunnel/") :]
                .split("/", 1)[0]
                .split("?", 1)[0]
                .strip()
            )
            if raw_port.isdigit():
                port_num = int(raw_port)
        elif ":" in raw_target:
            host_part, _, port_part = raw_target.rpartition(":")
            if host_part in ("127.0.0.1", "localhost", "[::1]") and port_part.isdigit():
                port_num = int(port_part)

        if port_num is None or not _load_hi0_guest_symbol("_is_allowed_dev_port")(
            port_num
        ):
            self.close_connection = True
            self.send_error(403, "Forbidden tunnel target")
            return

        upstream: socket.socket | None = None
        try:
            upstream = _connect_guest_loopback(port_num)
        except OSError as err:
            self.close_connection = True
            self.send_error(502, f"Cannot reach guest port {port_num}: {err}")
            return

        client_sock = self.connection
        try:
            with contextlib.suppress(OSError):
                client_sock.sendall(b"HTTP/1.1 200 Connection Established\r\n\r\n")
                client_sock.settimeout(None)
                _load_hi0_guest_symbol("_relay_bidirectional_sockets")(
                    client_sock, upstream
                )
        finally:
            with contextlib.suppress(OSError):
                upstream.close()
            self.close_connection = True

    def do_DELETE(self) -> None:
        if not self._authorize_request():
            return
        req_path, _, query_str = self.path.partition("?")
        if req_path != "/apps/uninstall":
            self._send_json(404, {"ok": False, "error": "Not found"})
            return
        import urllib.parse

        query = urllib.parse.parse_qs(query_str)
        app_id = (query.get("id") or [""])[0]
        if not app_id:
            body, err, err_status = self._read_json_body()
            if err is not None or body is None:
                self._send_json(
                    err_status, {"ok": False, "error": err or "Invalid JSON"}
                )
                return
            app_id = str(body.get("id") or "")
        import subprocess

        try:
            res = uninstall_app(app_id)
            err_status = int(res.pop("status", 400)) if not res.get("ok") else 200
            self._send_json(200 if res.get("ok") else err_status, res)
        except (OSError, ValueError, RuntimeError, subprocess.SubprocessError) as exc:
            self._send_json(500, {"ok": False, "error": str(exc)})


_LAUNCHER_SHUTDOWN_EVENT = threading.Event()


def _signal_child_group(proc, sig: int) -> bool:
    """Signal a child process group when isolated from the launcher, else the child.

    Returns True if a signal was dispatched to a running process or process group,
    or False if the process had already exited.
    """
    if proc.poll() is not None:
        return False
    pid = getattr(proc, "pid", None)
    if isinstance(pid, int) and not isinstance(pid, bool) and pid > 0:
        try:
            pgid = os.getpgid(pid)
        except OSError:
            pgid = None
        if pgid is not None and pgid != os.getpgrp():
            try:
                os.killpg(pgid, sig)
                return True
            except PermissionError:
                pass
    if sig == signal.SIGKILL:
        proc.kill()
    else:
        proc.terminate()
    return True


def shutdown_launcher_children(grace_sec: float = 0.25) -> int:
    """Stop background helper loops and terminate tracked child processes on exit.

    Prevents orphaned helper processes or background threads from continuing to write
    to workspace/host files after session termination.
    """
    import subprocess

    _LAUNCHER_SHUTDOWN_EVENT.set()
    procs_to_stop: list = []
    with PROC_LOCK:
        procs_to_stop.extend(PROCESSES.values())
        PROCESSES.clear()
        procs_to_stop.extend(RETIRED_PROCS)
        RETIRED_PROCS.clear()

    terminated = 0
    for proc in procs_to_stop:
        with contextlib.suppress(OSError):
            if _signal_child_group(proc, signal.SIGTERM):
                terminated += 1

    if terminated > 0 and grace_sec > 0:
        deadline = time.monotonic() + grace_sec
        for proc in procs_to_stop:
            remaining = max(0.0, deadline - time.monotonic())
            with contextlib.suppress(OSError, subprocess.SubprocessError):
                if proc.poll() is None:
                    proc.wait(timeout=remaining)
    for proc in procs_to_stop:
        with contextlib.suppress(OSError):
            if _signal_child_group(proc, signal.SIGKILL):
                with contextlib.suppress(OSError, subprocess.SubprocessError):
                    proc.wait(timeout=0.1)
    return terminated


def _start_orphan_reaper_thread() -> None:
    def _loop() -> None:
        while not _LAUNCHER_SHUTDOWN_EVENT.wait(10.0):
            with contextlib.suppress(OSError, RuntimeError):
                reap_retired_procs()

    t = threading.Thread(target=_loop, name="hi0-orphan-reaper", daemon=True)
    t.start()


def _parse_cli_args(argv: list[str]) -> dict[str, object]:
    auth_proxy = False
    backend_socket = os.environ.get(
        "HI0_LAUNCHER_BACKEND_SOCKET", DEFAULT_LAUNCHER_BACKEND_SOCKET
    )
    unix_socket = ""
    allowed_peer_uid: int | None = None
    shutdown_fd: int | None = None

    i = 0
    n = len(argv)
    while i < n:
        arg = argv[i]
        if arg == "--auth-proxy":
            auth_proxy = True
            i += 1
            continue
        if arg == "--backend-socket" and i + 1 < n:
            backend_socket = argv[i + 1]
            i += 2
            continue
        if arg.startswith("--backend-socket="):
            backend_socket = arg.split("=", 1)[1]
            i += 1
            continue
        if arg == "--unix-socket" and i + 1 < n:
            unix_socket = argv[i + 1]
            i += 2
            continue
        if arg.startswith("--unix-socket="):
            unix_socket = arg.split("=", 1)[1]
            i += 1
            continue
        if arg == "--allowed-peer-uid" and i + 1 < n:
            allowed_peer_uid = int(argv[i + 1])
            i += 2
            continue
        if arg.startswith("--allowed-peer-uid="):
            allowed_peer_uid = int(arg.split("=", 1)[1])
            i += 1
            continue
        if arg == "--shutdown-fd" and i + 1 < n:
            shutdown_fd = int(argv[i + 1])
            i += 2
            continue
        if arg.startswith("--shutdown-fd="):
            shutdown_fd = int(arg.split("=", 1)[1])
            i += 1
            continue
        if arg in ("-h", "--help"):
            print(
                "usage: guest_launcher.py [--auth-proxy] [--backend-socket PATH] "
                "[--unix-socket PATH] [--allowed-peer-uid UID] [--shutdown-fd FD]"
            )
            raise SystemExit(0)
        raise SystemExit(f"guest_launcher.py: unrecognized argument: {arg}")

    return {
        "auth_proxy": auth_proxy,
        "backend_socket": backend_socket,
        "unix_socket": unix_socket,
        "allowed_peer_uid": allowed_peer_uid,
        "shutdown_fd": shutdown_fd,
    }


def main(argv: list[str] | None = None) -> None:
    parsed = _parse_cli_args(sys.argv[1:] if argv is None else argv)

    if parsed["auth_proxy"]:
        from hi0_guest.auth_proxy import run_auth_proxy

        backend_socket = str(parsed["backend_socket"])
        shutdown_fd_raw = parsed["shutdown_fd"]
        shutdown_fd = shutdown_fd_raw if isinstance(shutdown_fd_raw, int) else None
        run_auth_proxy(
            backend_socket=backend_socket,
            shutdown_fd=shutdown_fd,
            port=LAUNCHER_PORT,
        )
        return

    _enable_child_subreaper()
    _LAUNCHER_SHUTDOWN_EVENT.clear()
    atexit.register(shutdown_launcher_children)
    _start_orphan_reaper_thread()
    ensure_workspace_subdirs()

    unix_socket = str(parsed["unix_socket"])
    if unix_socket:
        sock_path = unix_socket
        os.makedirs(os.path.dirname(sock_path) or "/run/hi0-launcher", exist_ok=True)
        if os.path.exists(sock_path) or os.path.islink(sock_path):
            try:
                os.unlink(sock_path)
            except OSError:
                pass
        unix_server = ThreadingUnixStreamHTTPServer(sock_path, Handler)
        allowed_uid = parsed["allowed_peer_uid"]
        unix_server.allowed_peer_uid = (
            allowed_uid if isinstance(allowed_uid, int) else None
        )
        try:
            os.chmod(sock_path, 0o660)
        except OSError:
            pass

        def _handle_unix_signal(_signum: int, _frame: object) -> None:
            _LAUNCHER_SHUTDOWN_EVENT.set()
            threading.Thread(target=unix_server.shutdown, daemon=True).start()

        for sig in (signal.SIGTERM, signal.SIGINT):
            with contextlib.suppress(OSError, ValueError):
                signal.signal(sig, _handle_unix_signal)
        try:
            unix_server.serve_forever()
        finally:
            unix_server.server_close()
            shutdown_launcher_children()
        return

    init_launcher_token()
    server = ThreadingHTTPServer(("0.0.0.0", LAUNCHER_PORT), Handler)
    server.daemon_threads = True

    def _handle_tcp_signal(_signum: int, _frame: object) -> None:
        _LAUNCHER_SHUTDOWN_EVENT.set()
        threading.Thread(target=server.shutdown, daemon=True).start()

    for sig in (signal.SIGTERM, signal.SIGINT):
        with contextlib.suppress(OSError, ValueError):
            signal.signal(sig, _handle_tcp_signal)
    try:
        server.serve_forever()
    finally:
        server.server_close()
        shutdown_launcher_children()


if __name__ == "__main__":
    main()
