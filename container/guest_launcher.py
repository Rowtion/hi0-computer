#!/usr/bin/env python3
"""Minimal guest app launcher, private CDP pipe bridge & on-demand installer for Hi0 App Runtime."""

import base64
try:
    import fcntl
except ImportError:  # Windows host running cross-platform unit tests
    fcntl = None  # type: ignore[assignment]
import hashlib
import hmac
import html
import http.client
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import importlib.metadata
import json
import math
import os
import posixpath
try:
    import pwd
except ImportError:
    pwd = None  # type: ignore[assignment]
import re
import secrets
import shlex
import stat
import shutil
import socket
import struct
import subprocess
import sys
import tarfile
import threading
import time
import urllib.parse
import urllib.request

_SELF_DIR = os.path.dirname(os.path.abspath(__file__))
if _SELF_DIR not in sys.path:
    sys.path.insert(0, _SELF_DIR)

PROC_ROOT = "/proc"
DPKG_STATUS_PATH = "/var/lib/dpkg/status"
RUNTIME_DIR = "/run/hi0-gui"
WAYLAND_SOCKET = os.path.join(RUNTIME_DIR, "wayland-0")
WAYLAND_LODPI_DISPLAY = "wayland-0-lodpi"
WAYLAND_LODPI_SOCKET = os.path.join(RUNTIME_DIR, WAYLAND_LODPI_DISPLAY)
GPU_STATUS_PATH = os.path.join(RUNTIME_DIR, "gpu.json")
CHROMIUM_GPU_FALLBACK = False
CHROMIUM_GPU_FALLBACK_REASON: str | None = None
PROFILE_DIR = "/var/lib/hi0-browser-profile"
CHROMIUM_CACHE_DIR = "/dev/shm/hi0-chromium-cache"
CHROMIUM_DIRECT_BIN = "/usr/lib/chromium/chromium"
WORKSPACE_DIR = "/workspace"
INPUT_DIR = os.path.join(WORKSPACE_DIR, "input")
DOWNLOADS_DIR = os.path.join(WORKSPACE_DIR, "downloads")
OUT_DIR = os.path.join(WORKSPACE_DIR, "out")
LOG_DIR = "/tmp"

DEFAULT_CATALOG_PATH = "/usr/local/lib/hi0/app-catalog.json"
LOCAL_CATALOG_PATH = os.path.join(os.path.dirname(os.path.abspath(__file__)), "app-catalog.json")
DEFAULT_CANVAS_PATH = "/usr/local/lib/hi0/canvas.html"
LOCAL_CANVAS_PATH = os.path.join(os.path.dirname(os.path.abspath(__file__)), "canvas.html")
LEGACY_DRAW_GUESS_PATH = "/usr/local/lib/hi0/draw_guess.html"
DEFAULT_THEMES_DIR = "/usr/local/lib/hi0/themes"
LOCAL_THEMES_DIR = os.path.join(os.path.dirname(os.path.abspath(__file__)), "configs")
CANVAS_ICON_SVG = """<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" fill="none">
  <defs>
    <linearGradient id="canvasWave" x1="8" y1="50" x2="56" y2="38" gradientUnits="userSpaceOnUse">
      <stop offset="0%" stop-color="#14B8A6"/>
      <stop offset="52%" stop-color="#3B82F6"/>
      <stop offset="100%" stop-color="#8B5CF6"/>
    </linearGradient>
    <linearGradient id="canvasBrush" x1="20" y1="45" x2="54" y2="11" gradientUnits="userSpaceOnUse">
      <stop offset="0%" stop-color="#F97316"/>
      <stop offset="100%" stop-color="#FB923C"/>
    </linearGradient>
  </defs>
  <path d="M 8,50.5 C 15.5,43 24.5,43 32,49.5 C 39.5,56 48.5,54.5 56,47" stroke="url(#canvasWave)" stroke-width="6.2" stroke-linecap="round"/>
  <circle cx="15.5" cy="18.5" r="6" fill="#FBBF24"/>
  <circle cx="29" cy="13" r="4.2" fill="#F43F5E"/>
  <path d="M 23.5,38 L 44.5,17 C 46.8,14.7 50.5,14.7 52.8,17 C 55.1,19.3 55.1,23 52.8,25.3 L 31.8,46.3 L 20,49.8 L 23.5,38 Z" fill="url(#canvasBrush)"/>
  <path d="M 38.5,23 L 46.8,31.3" stroke="#FFFFFF" stroke-opacity="0.55" stroke-width="2.8" stroke-linecap="round"/>
  <path d="M 23.5,38 L 31.8,46.3 L 20,49.8 Z" fill="#1F2430"/>
</svg>"""


def _resolve_canvas_html_path() -> str | None:
    for candidate in (DEFAULT_CANVAS_PATH, LOCAL_CANVAS_PATH, LEGACY_DRAW_GUESS_PATH):
        if os.path.isfile(candidate):
            return candidate
    return None
FIREWALL_STATUS_PATH = "/run/hi0-firewall.json"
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
ALLOWED_LOCAL_DEB_ROOTS = (WORKSPACE_DIR, "/opt/hi0-apps", "/home/guiuser", "/tmp")
ELECTRON_MARKERS = ("resources.pak", "chrome-sandbox", "libffmpeg.so", "snapshot_blob.bin")

PKG_NAME_RE = re.compile(r"^[a-z0-9][a-z0-9+.-]{1,63}$")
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


def apps_manifest_path() -> str:
    return os.path.join(WORKSPACE_DIR, ".hi0", "apps.json")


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
    if os.path.isfile(gpu_path):
        try:
            with open(gpu_path, "r", encoding="utf-8") as f:
                loaded = json.load(f)
            if isinstance(loaded, dict):
                raw = loaded
        except Exception:
            raw = {}

    effective_mode = mode or str(raw.get("mode") or "auto").strip().lower()
    available = bool(raw.get("available", False))
    backend = str(raw.get("backend") or "software")
    active = bool(raw.get("active", False))
    reason = raw.get("reason")

    if effective_mode in ("software", "off", "0", "false"):
        active = False
        backend = "software"
        reason = f"disabled by HI0_GPU={effective_mode}"
    elif not available:
        active = False
        backend = "software"

    chromium_env = (os.environ.get("HI0_CHROMIUM_GPU", "1") or "1").strip().lower()
    chromium_gpu = bool(
        active
        and backend == "d3d12"
        and not CHROMIUM_GPU_FALLBACK
        and chromium_env not in ("0", "false", "off")
    )

    out: dict = {
        "mode": effective_mode,
        "available": available,
        "active": active,
        "backend": backend,
        "device": raw.get("device"),
        "wslLibDir": raw.get("wslLibDir"),
        "cudaAvailable": bool(raw.get("cudaAvailable", False)),
        "adapter": raw.get("adapter"),
        "chromiumGpu": chromium_gpu,
        "fallbackActive": bool(CHROMIUM_GPU_FALLBACK),
    }
    if CHROMIUM_GPU_FALLBACK_REASON:
        out["fallbackReason"] = CHROMIUM_GPU_FALLBACK_REASON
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


def _gui_env(wayland_display: str = "wayland-0") -> dict[str, str]:
    """Build consistent Wayland, XDG theme, locale, and AT-SPI2 environment for GUI apps."""
    env = os.environ.copy()
    # Never leak the Hub<->launcher auth token into child GUI applications
    env.pop("HI0_LAUNCHER_TOKEN", None)
    user_paths = "/opt/hi0-apps/user/bin:/opt/hi0-apps/user/py-tools/bin:/opt/hi0-apps/user/npm-global/bin:/opt/hi0-apps/user/bun/bin:/home/guiuser/.local/bin:/usr/games"
    base_path = env.get("PATH", "/usr/local/bin:/usr/bin:/bin")
    env.update(
        {
            "HOME": "/home/guiuser",
            "PATH": f"{user_paths}:{base_path}" if "/opt/hi0-apps/user/bin" not in base_path else base_path,
            "PYTHONUSERBASE": "/opt/hi0-apps/user/py-tools",
            "NPM_CONFIG_PREFIX": "/opt/hi0-apps/user/npm-global",
            "UV_TOOL_DIR": "/opt/hi0-apps/user/uv/tools",
            "UV_TOOL_BIN_DIR": "/opt/hi0-apps/user/bin",
            "XDG_CONFIG_HOME": "/home/guiuser/.config",
            "XDG_RUNTIME_DIR": RUNTIME_DIR,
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
            "GSK_RENDERER": "cairo",
            "GTK_THEME": "Adwaita:light" if CURRENT_THEME == "light" else "Adwaita:dark",
            "ADW_DISABLE_PORTAL": "1",
            "ELECTRON_OZONE_PLATFORM_HINT": "auto",
            "APPIMAGE_EXTRACT_AND_RUN": "1",
            "QT_QPA_PLATFORM": "wayland",
            "SDL_VIDEODRIVER": "wayland",
        }
    )
    cap_env = _active_capability_gui_env()
    if cap_env:
        env.update(cap_env)
    return _apply_gpu_env(env)


DEFAULT_CAPABILITY_REGISTRY_PATH = "/usr/local/lib/hi0/capability-packs.json"
LOCAL_CAPABILITY_REGISTRY_PATH = os.path.join(
    os.path.dirname(os.path.abspath(__file__)), "capability-packs.json"
)
CAPABILITY_STATE_PATH = "/opt/hi0-apps/capabilities.json"
CAPABILITY_PACK_ID_RE = re.compile(r"^[a-z0-9][a-z0-9-]{0,47}$")


def _resolve_capability_registry_path() -> str | None:
    for candidate in (
        os.environ.get("HI0_CAPABILITY_REGISTRY", "").strip(),
        DEFAULT_CAPABILITY_REGISTRY_PATH,
        LOCAL_CAPABILITY_REGISTRY_PATH,
    ):
        if candidate and os.path.isfile(candidate):
            return candidate
    return None


def load_capability_registry() -> list[dict]:
    path = _resolve_capability_registry_path()
    if not path:
        return []
    try:
        with open(path, "r", encoding="utf-8") as f:
            data = json.load(f)
        return [p for p in (data.get("packs") or []) if isinstance(p, dict) and p.get("id")]
    except Exception:
        return []


def load_capability_state() -> list[str]:
    state_path = os.environ.get("HI0_CAPABILITY_STATE", CAPABILITY_STATE_PATH)
    if not os.path.isfile(state_path):
        return []
    try:
        with open(state_path, "r", encoding="utf-8") as f:
            data = json.load(f)
        return [
            str(x).strip()
            for x in (data.get("enabled") or [])
            if isinstance(x, str) and CAPABILITY_PACK_ID_RE.match(x.strip())
        ]
    except Exception:
        return []


def _is_capability_pack_installed(pack: dict) -> bool:
    detect_files = [str(p) for p in (pack.get("detectFiles") or []) if str(p).strip()]
    if detect_files:
        return any(os.path.exists(p) for p in detect_files)
    detect_pkgs = [str(p).strip() for p in (pack.get("detectPackages") or pack.get("aptPackages") or []) if str(p).strip()]
    if not detect_pkgs:
        return False
    return all(_is_dpkg_installed(p) for p in detect_pkgs)


def _active_capability_gui_env() -> dict[str, str]:
    enabled = set(load_capability_state())
    if not enabled:
        return {}
    merged: dict[str, str] = {}
    for pack in load_capability_registry():
        pid = str(pack.get("id") or "")
        if pid not in enabled:
            continue
        gui_env = pack.get("guiEnv")
        if isinstance(gui_env, dict):
            for k, v in gui_env.items():
                if isinstance(k, str) and isinstance(v, str) and k:
                    merged[k] = v
    return merged


def inspect_capabilities() -> dict:
    enabled_set = set(load_capability_state())
    packs_out: list[dict] = []
    for pack in load_capability_registry():
        pid = str(pack.get("id") or "")
        files_present = _is_capability_pack_installed(pack)
        # Packs that toggle system dpkg excludes (e.g. graphics-3d) stay safely on disk
        # on uninstall to avoid disturbing running apps; treat them as active only while enabled.
        has_excludes = bool(pack.get("removeDpkgExcludes"))
        installed = (pid in enabled_set and files_present) if has_excludes else files_present
        enabled = pid in enabled_set or installed
        packs_out.append(
            {
                "id": pid,
                "installed": installed,
                "enabled": enabled,
                "verified": installed,
            }
        )
    return {
        "ok": True,
        "packs": packs_out,
        "enabledIds": [p["id"] for p in packs_out if p["installed"]],
    }


def run_capability_action(action: str, pack_id: str) -> dict:
    if action not in ("install", "uninstall"):
        return {"ok": False, "error": f"Unsupported capability action: {action}"}
    clean_id = (pack_id or "").strip()
    if not CAPABILITY_PACK_ID_RE.match(clean_id):
        return {"ok": False, "error": f"Invalid capability pack id: {clean_id}"}
    known = {str(p.get("id") or "") for p in load_capability_registry()}
    if clean_id not in known:
        return {"ok": False, "error": f"Unknown capability pack: {clean_id}"}
    helper = "/usr/local/sbin/hi0-capability"
    if not os.path.isfile(helper):
        return {"ok": False, "error": "Capability helper /usr/local/sbin/hi0-capability is unavailable"}
    cmd = ["sudo", "-n", helper, action, clean_id] if os.geteuid() != 0 else [helper, action, clean_id]
    try:
        res = subprocess.run(cmd, capture_output=True, text=True, timeout=360)
    except subprocess.TimeoutExpired:
        return {"ok": False, "error": f"Capability {action} timed out for {clean_id}"}
    except Exception as err:
        return {"ok": False, "error": str(err)}
    if res.returncode != 0:
        detail = (res.stderr or res.stdout or "").strip()[-800:]
        return {"ok": False, "error": detail or f"hi0-capability {action} exited with code {res.returncode}"}
    try:
        parsed = json.loads((res.stdout or "").strip().splitlines()[-1])
        if isinstance(parsed, dict) and parsed.get("ok") is False:
            return parsed
    except Exception:
        pass
    return {"ok": True, "id": clean_id}


def install_capabilities(ids: list[str]) -> dict:
    clean_ids: list[str] = []
    seen: set[str] = set()
    for raw in ids:
        cid = str(raw or "").strip()
        if cid and cid not in seen:
            seen.add(cid)
            clean_ids.append(cid)
    if not clean_ids:
        return {"ok": False, "error": "Missing capability pack id(s)"}
    installed_now: list[str] = []
    for cid in clean_ids:
        r = run_capability_action("install", cid)
        if not r.get("ok"):
            return {
                **inspect_capabilities(),
                "ok": False,
                "error": r.get("error") or f"Failed to install {cid}",
                "failedId": cid,
                "installed": installed_now,
            }
        installed_now.append(cid)
    return {
        **inspect_capabilities(),
        "ok": True,
        "installed": installed_now,
    }


def uninstall_capability(pack_id: str) -> dict:
    r = run_capability_action("uninstall", pack_id)
    if not r.get("ok"):
        return {
            **inspect_capabilities(),
            "ok": False,
            "error": r.get("error") or f"Failed to uninstall {pack_id}",
        }
    return {
        **inspect_capabilities(),
        "ok": True,
        "removed": pack_id,
    }


def _resolve_catalog_path() -> str | None:
    candidates = [
        os.environ.get("HI0_APP_CATALOG_PATH", "").strip(),
        DEFAULT_CATALOG_PATH,
        LOCAL_CATALOG_PATH,
    ]
    for path in candidates:
        if path and os.path.isfile(path):
            return path
    return None


def load_app_catalog() -> dict[str, list[dict]]:
    """Load curated app catalog with local fallback for unit tests."""
    empty: dict[str, list[dict]] = {
        "builtins": [],
        "catalog": [],
        "cli": [],
    }
    path = _resolve_catalog_path()
    if not path:
        return empty
    try:
        with open(path, "r", encoding="utf-8") as f:
            raw = json.load(f)
    except Exception:
        return empty
    if not isinstance(raw, dict):
        return empty
    out = dict(empty)
    for key in empty:
        val = raw.get(key)
        if isinstance(val, list):
            out[key] = [dict(item) for item in val if isinstance(item, dict) and item.get("id")]
    return out


def _build_legacy_catalog_map(catalog: dict[str, list[dict]]) -> dict[str, dict]:
    mapping: dict[str, dict] = {}
    for entry in catalog.get("builtins", []):
        mapping[str(entry["id"])] = {**entry, "preinstalled": True}
    for entry in catalog.get("catalog", []):
        mapping[str(entry["id"])] = {**entry, "preinstalled": False}
    for entry in catalog.get("cli", []):
        mapping[str(entry["id"])] = {**entry, "preinstalled": False}
    return mapping


APP_CATALOG = _build_legacy_catalog_map(load_app_catalog())

INSTALL_LOCK = threading.Lock()
MANIFEST_LOCK = threading.Lock()
PROC_LOCK = threading.Lock()
BROWSER_TABS_LOCK = threading.Lock()
CHROMIUM_LAUNCH_LOCK = threading.Lock()
PROCESSES: dict[str, subprocess.Popen] = {}
RETIRED_PROCS: list[subprocess.Popen] = []
BROWSER_TABS: list[dict] = []
BROWSER_TAB_SEQ = 0
BROWSER_ACTIVE_TAB_ID: str | None = None
LAUNCHER_PORT = int(os.environ.get("HI0_GUEST_LAUNCHER_PORT", "48081"))
BROWSER_TAB_PREFIX_URL = f"http://127.0.0.1:{LAUNCHER_PORT}/browser/t/"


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
            with open(stat_path, "r", encoding="utf-8", errors="ignore") as f:
                state_char = _parse_proc_stat_state(f.read())
            if not state_char:
                return False
            return state_char not in ("Z", "X", "x")
        except OSError:
            return False
    # Non-Linux host unit test fallback
    return True


def load_apps_manifest() -> dict:
    """Load /workspace/.hi0/apps.json safely without following symlinks, returning normalized structure."""
    path = apps_manifest_path()
    hi0_dir = os.path.dirname(path)
    default = {"installedPackages": [], "installedDebs": []}
    if os.path.islink(WORKSPACE_DIR) or os.path.islink(hi0_dir) or os.path.islink(path) or not os.path.isfile(path):
        return default
    try:
        with open(path, "r", encoding="utf-8") as f:
            raw = json.load(f)
    except Exception:
        return default
    if not isinstance(raw, dict):
        return default
    installed_pkgs: list[str] = []
    seen_pkgs: set[str] = set()
    for pkg in raw.get("installedPackages") or []:
        if isinstance(pkg, str):
            clean = pkg.strip()
            if PKG_NAME_RE.match(clean) and clean not in seen_pkgs:
                seen_pkgs.add(clean)
                installed_pkgs.append(clean)
    installed_debs: list[str] = []
    seen_debs: set[str] = set()
    for deb in raw.get("installedDebs") or []:
        if isinstance(deb, str):
            clean = deb.strip()
            if clean.endswith(".deb") and "/" not in clean and clean not in seen_debs:
                seen_debs.add(clean)
                installed_debs.append(clean)
    return {
        "installedPackages": installed_pkgs,
        "installedDebs": installed_debs,
    }


def save_apps_manifest(manifest: dict) -> None:
    """Persist /workspace/.hi0/apps.json atomically while refusing symlinked .hi0 or apps.json targets."""
    path = apps_manifest_path()
    hi0_dir = os.path.dirname(path)
    with MANIFEST_LOCK:
        if os.path.islink(WORKSPACE_DIR):
            raise PermissionError("Refusing symlinked WORKSPACE_DIR")
        if not os.path.lexists(hi0_dir):
            os.makedirs(hi0_dir, exist_ok=True)
        if not stat.S_ISDIR(os.lstat(hi0_dir).st_mode):
            raise PermissionError("Refusing non-directory or symlinked .hi0")
        if os.path.lexists(path) and not stat.S_ISREG(os.lstat(path).st_mode):
            raise PermissionError("Refusing non-regular or symlinked apps.json")
        payload = {
            "installedPackages": list(manifest.get("installedPackages") or []),
            "installedDebs": list(manifest.get("installedDebs") or []),
        }
        tmp = f"{path}.tmp.{os.getpid()}.{secrets.token_hex(8)}"
        flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_NOFOLLOW", 0)
        fd = os.open(tmp, flags, 0o644)
        try:
            with os.fdopen(fd, "w", encoding="utf-8") as f:
                json.dump(payload, f, indent=2)
                f.write("\n")
            if os.path.lexists(path) and not stat.S_ISREG(os.lstat(path).st_mode):
                os.unlink(tmp)
                raise PermissionError("Refusing symlinked apps.json on replace")
            os.replace(tmp, path)
        except Exception:
            if os.path.lexists(tmp):
                try:
                    os.unlink(tmp)
                except OSError:
                    pass
            raise


def read_firewall_status() -> dict:
    """Read /run/hi0-firewall.json written by hi0-firewall.sh or live egress policy applier."""
    if not os.path.isfile(FIREWALL_STATUS_PATH):
        return {"firewallActive": False, "egressMode": "all", "allowedDomains": [], "blockedCidrs": []}
    try:
        with open(FIREWALL_STATUS_PATH, "r", encoding="utf-8") as f:
            raw = json.load(f)
        if not isinstance(raw, dict):
            return {"firewallActive": False, "egressMode": "all", "allowedDomains": [], "blockedCidrs": []}
        cidrs = [str(c) for c in (raw.get("blockedCidrs") or []) if isinstance(c, str) and c]
        mode = str(raw.get("egressMode") or "all").strip().lower()
        if mode not in ("all", "allowlist", "none"):
            mode = "all"
        allowed = [str(d) for d in (raw.get("allowedDomains") or []) if isinstance(d, str) and d]
        out: dict = {
            "firewallActive": bool(raw.get("firewallActive")),
            "egressMode": mode,
            "allowedDomains": allowed,
            "blockedCidrs": cidrs,
        }
        if isinstance(raw.get("resolvedIpCount"), int):
            out["resolvedIpCount"] = raw["resolvedIpCount"]
        if isinstance(raw.get("error"), str) and raw["error"]:
            out["firewallError"] = raw["error"]
        return out
    except Exception as err:
        return {"firewallActive": False, "egressMode": "all", "allowedDomains": [], "blockedCidrs": [], "firewallError": str(err)}


def _is_truthy(val: str | None) -> bool:
    return (val or "").strip().lower() in ("true", "1", "yes")


def _clean_exec_command(exec_raw: str) -> list[str]:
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


def _is_binary_available(bin_name: str) -> bool:
    if not bin_name:
        return False
    if os.path.isabs(bin_name):
        return os.path.isfile(bin_name) and os.access(bin_name, os.X_OK)
    search_path = (
        f"{USER_APPS_DIR}/bin:{USER_APPS_DIR}/npm-global/bin:{USER_APPS_DIR}/bun/bin:"
        f"/home/guiuser/.local/bin:{os.environ.get('PATH', '/usr/local/bin:/usr/bin:/bin')}"
    )
    return shutil.which(bin_name, path=search_path) is not None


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
        with open(path, "r", encoding="utf-8", errors="replace") as f:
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
    if _is_truthy(fields.get("NoDisplay")) or _is_truthy(fields.get("Hidden")) or _is_truthy(fields.get("Terminal")):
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
        slug = f"desktop-{hashlib.sha1(path.encode('utf-8')).hexdigest()[:8]}"

    title = fields.get("Name") or fields.get("GenericName") or stem
    description = fields.get("Comment") or fields.get("GenericName") or ""
    cwd = fields.get("Path") or None
    return {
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


def discover_desktop_apps(
    exclude_ids: set[str] | None = None,
    exclude_bins: set[str] | None = None,
) -> list[dict]:
    """Scan DESKTOP_APP_DIRS for GUI .desktop apps, deduplicating against catalog/builtins."""
    seen_ids = set(exclude_ids or ()) | {
        "footclient",
        "foot-server",
        "org-gnome-fileroller",
        "file-roller",
        "hi0-app-installer",
        "qt5ct",
        "qt6ct",
        "libreoffice-startcenter",
        "libreoffice-draw",
        "libreoffice-math",
        "libreoffice-base",
        "libreoffice-xsltfilter",
        "texdoctk",
        "xdvi",
        "xdvik",
        "xfig",
        "python3-13",
        "python3.13",
        "org-gnome-papers-previewer",
    }
    seen_bins = set(exclude_bins or ()) | {
        "footclient",
        "file-roller",
        "qt5ct",
        "qt6ct",
        "texdoctk",
        "xdvi",
        "xdvik",
        "xfig",
        "papers-previewer",
    }
    discovered: dict[str, dict] = {}
    for directory in DESKTOP_APP_DIRS:
        if not os.path.isdir(directory):
            continue
        try:
            names = sorted(os.listdir(directory))
        except OSError:
            continue
        for fname in names:
            if not fname.endswith(".desktop"):
                continue
            fpath = os.path.join(directory, fname)
            if not os.path.isfile(fpath):
                continue
            entry = parse_desktop_file(fpath)
            if not entry:
                continue
            app_id = entry["id"]
            app_bin = entry["bin"]
            if app_id in seen_ids or app_bin in seen_bins:
                continue
            discovered[app_id] = entry
    return list(discovered.values())


def _is_under_roots(path: str, roots: tuple[str, ...]) -> bool:
    real = os.path.realpath(path)
    for root in roots:
        real_root = os.path.realpath(root)
        if real == real_root or real.startswith(real_root + os.sep):
            return True
    return False


def _reject_self_console_loopback(url: str) -> None:
    """Block navigating Chromium inside Hi0 to Hi0's own web console (prevents infinite mirror)."""
    hub_port_raw = (os.environ.get("HI0_HUB_PORT") or "").strip()
    if not hub_port_raw:
        return
    try:
        hub_port = int(hub_port_raw)
    except ValueError:
        return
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
    """Combine catalog, .desktop apps, and custom installed packages."""
    catalog = load_app_catalog()
    manifest = load_apps_manifest()
    items: list[dict] = []
    by_id: dict[str, dict] = {}
    exclude_ids: set[str] = set()
    exclude_bins: set[str] = set()

    for entry in catalog["builtins"]:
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

    def _register_excludes(rec: dict) -> None:
        rid = str(rec.get("id") or "").strip()
        if rid:
            exclude_ids.add(rid)
            exclude_ids.add(re.sub(r"[^a-z0-9-]+", "-", rid.lower()).strip("-"))
        pkg_name = str(rec.get("pkg") or "").strip()
        if pkg_name:
            exclude_ids.add(re.sub(r"[^a-z0-9-]+", "-", pkg_name.lower()).strip("-"))
        for wm in rec.get("wmAppIds") or []:
            wm_slug = re.sub(r"[^a-z0-9-]+", "-", str(wm).lower()).strip("-")
            if wm_slug:
                exclude_ids.add(wm_slug)
        if rec.get("bin"):
            exclude_bins.add(os.path.basename(str(rec["bin"])))
        if rec.get("exec"):
            exclude_bins.add(os.path.basename(str(rec["exec"])))

    for entry in catalog["catalog"]:
        app_id = str(entry["id"])
        rec = {
            **entry,
            "installKind": str(entry.get("kind") or "apt"),
            "kind": "catalog",
            "preinstalled": False,
            "pinnedInDock": bool(entry.get("pinnedInDock", False)),
        }
        items.append(rec)
        by_id[app_id] = rec
        _register_excludes(rec)

    for entry in catalog["cli"]:
        app_id = str(entry["id"])
        rec = {
            **entry,
            "kind": "cli",
            "preinstalled": False,
            "pinnedInDock": False,
        }
        items.append(rec)
        by_id[app_id] = rec
        exclude_ids.add(app_id)
        if rec.get("bin"):
            exclude_bins.add(str(rec["bin"]))

    for desktop_app in discover_desktop_apps(exclude_ids=exclude_ids, exclude_bins=exclude_bins):
        app_id = desktop_app["id"]
        if app_id in by_id:
            continue
        items.append(desktop_app)
        by_id[app_id] = desktop_app
        exclude_ids.add(app_id)
        exclude_bins.add(desktop_app["bin"])

    known_pkgs = {str(item.get("pkg")) for item in items if item.get("pkg")}
    for pkg in manifest["installedPackages"]:
        if pkg in known_pkgs or pkg in by_id:
            continue
        rec = {
            "id": pkg,
            "title": pkg,
            "kind": "cli",
            "pkg": pkg,
            "bin": pkg,
            "category": "cli",
            "description": "Installed package",
            "preinstalled": False,
            "pinnedInDock": False,
        }
        items.append(rec)
        by_id[pkg] = rec

    return items, by_id


_ORPHAN_ZOMBIE_CANDIDATES: set[int] = set()


def _enable_child_subreaper() -> bool:
    """Ask the Linux kernel to reparent orphaned grandchildren (e.g. chrome_crashpad) to guest_launcher so we can reap them."""
    try:
        import ctypes

        libc = ctypes.CDLL("libc.so.6")
        PR_SET_CHILD_SUBREAPER = 36
        return libc.prctl(PR_SET_CHILD_SUBREAPER, 1, 0, 0, 0) == 0
    except Exception:
        return False


def _reap_confirmed_orphan_zombies() -> int:
    """Reap orphaned grandchild zombies (State=Z, PPid=self) seen across two sweeps so subprocess.run() is never raced."""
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
                with open(f"/proc/{pid}/stat", "r", encoding="utf-8", errors="replace") as f:
                    stat_text = f.read()
                rparen = stat_text.rfind(")")
                if rparen == -1:
                    continue
                fields = stat_text[rparen + 2 :].split()
                if len(fields) >= 2 and fields[0] == "Z" and int(fields[1]) == my_pid:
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


def reap_retired_procs() -> None:
    """Poll retired child processes so exited Popen objects are reaped without affecting subprocess.run."""
    with PROC_LOCK:
        for app_id in list(PROCESSES.keys()):
            proc = PROCESSES[app_id]
            if proc.poll() is not None:
                PROCESSES.pop(app_id, None)
        still_running: list[subprocess.Popen] = []
        for proc in RETIRED_PROCS:
            try:
                if proc.poll() is None:
                    still_running.append(proc)
            except Exception:
                pass
        RETIRED_PROCS[:] = still_running
    _reap_confirmed_orphan_zombies()


# Zero-custody password policy: browser password capture and /vault/* endpoints have been permanently removed.


from hi0_guest.cdp_bridge import (
    CDP_BUF_SHRINK_THRESHOLD,
    CdpPipeClient,
    CdpPortProxy,
    MAX_CDP_BATCH_COMMANDS,
    MAX_CDP_FRAME_BYTES,
    MAX_CDP_PORT_CONNS,
    _SimpleCdpWebSocket,
    _sanitize_loopback_ws_path,
    _validate_cdp_port,
    _validate_ws_path,
)

CDP_CLIENT: CdpPipeClient | None = None
CDP_PORT_PROXY = CdpPortProxy()

_DPKG_CACHE_LOCK = threading.Lock()
_DPKG_CACHE_KEY: tuple[str, int, int] | None = None
_DPKG_INSTALLED_SET: frozenset[str] = frozenset()


def _parse_dpkg_status_installed(status_path: str) -> frozenset[str]:
    installed: set[str] = set()
    cur_pkg = ""
    cur_ok = False
    with open(status_path, "r", encoding="utf-8", errors="replace") as f:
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


def _is_dpkg_installed(pkg: str) -> bool:
    global _DPKG_CACHE_KEY, _DPKG_INSTALLED_SET
    if not pkg or not PKG_NAME_RE.match(pkg):
        return False
    if os.path.isfile(f"/opt/hi0-apps/.installed-{pkg}"):
        return True
    status_path = DPKG_STATUS_PATH
    try:
        st = os.stat(status_path)
    except OSError:
        return False
    cache_key = (status_path, st.st_mtime_ns, st.st_size)
    with _DPKG_CACHE_LOCK:
        if _DPKG_CACHE_KEY != cache_key:
            try:
                _DPKG_INSTALLED_SET = _parse_dpkg_status_installed(status_path)
                _DPKG_CACHE_KEY = cache_key
            except OSError:
                return False
        return pkg in _DPKG_INSTALLED_SET


def is_entry_installed(meta: dict) -> bool:
    if meta.get("id") == "canvas":
        return _resolve_canvas_html_path() is not None
    if meta.get("kind") == "desktop":
        if "execCmd" in meta and meta["execCmd"]:
            return _is_binary_available(str(meta["execCmd"][0]))
        return True
    exec_bin = str(meta.get("exec") or "")
    if exec_bin and os.path.isabs(exec_bin) and _is_binary_available(exec_bin):
        # For shared executables like /usr/bin/libreoffice with a distinct apt pkg, verify the package too
        pkg_name = str(meta.get("pkg") or "")
        if pkg_name and meta.get("kind") not in ("tarball", "deb-url"):
            return _is_dpkg_installed(pkg_name)
        return True
    bin_name = str(meta.get("bin") or "")
    if bin_name and _is_binary_available(bin_name):
        # If exec is a shared wrapper like "foot" (e.g. btop), ensure pkg or bin is actually present
        pkg_name = str(meta.get("pkg") or "")
        if bin_name == "foot" and pkg_name and pkg_name != "foot":
            return _is_dpkg_installed(pkg_name)
        return True
    pkg_name = str(meta.get("pkg") or "")
    if pkg_name and _is_dpkg_installed(pkg_name):
        return True
    return False


def _sanitize_chromium_preferences() -> None:
    """Ensure Default/Preferences clears crash-restore state, disables custom frame, and defaults to vertical tabs."""
    default_dir = os.path.join(PROFILE_DIR, "Default")
    os.makedirs(default_dir, exist_ok=True)
    prefs_path = os.path.join(default_dir, "Preferences")
    default_prefs = {
        "download": {
            "default_directory": os.path.join(WORKSPACE_DIR, "downloads"),
            "prompt_for_download": False,
        },
        "profile": {
            "exit_type": "Normal",
            "exited_cleanly": True,
        },
        "browser": {
            "custom_chrome_frame": False,
        },
        "vertical_tabs": {
            "enabled": True,
            "collapsed_state": False,
            "uncollapsed_width": 220,
        },
    }
    if not os.path.exists(prefs_path):
        with open(prefs_path, "w", encoding="utf-8") as f:
            json.dump(default_prefs, f)
        return

    try:
        with open(prefs_path, "r", encoding="utf-8") as f:
            prefs = json.load(f)
    except (OSError, ValueError):
        return
    if not isinstance(prefs, dict):
        return

    profile = prefs.get("profile")
    if not isinstance(profile, dict):
        profile = {}
        prefs["profile"] = profile
    browser = prefs.get("browser")
    if not isinstance(browser, dict):
        browser = {}
        prefs["browser"] = browser
    vertical_tabs = prefs.get("vertical_tabs")
    if not isinstance(vertical_tabs, dict):
        vertical_tabs = {}
        prefs["vertical_tabs"] = vertical_tabs

    needs_write = (
        profile.get("exit_type") != "Normal"
        or profile.get("exited_cleanly") is not True
        or browser.get("custom_chrome_frame") is not False
        or "enabled" not in vertical_tabs
    )
    if not needs_write:
        return

    profile["exit_type"] = "Normal"
    profile["exited_cleanly"] = True
    browser["custom_chrome_frame"] = False
    if "enabled" not in vertical_tabs:
        vertical_tabs["enabled"] = True
    vertical_tabs.setdefault("collapsed_state", False)
    vertical_tabs.setdefault("uncollapsed_width", 220)
    tmp = f"{prefs_path}.tmp.{os.getpid()}.{threading.get_ident()}"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(prefs, f)
    os.replace(tmp, prefs_path)


def _chromium_base_cmd(
    extra: list[str] | None = None,
    *,
    with_cdp_pipe: bool = True,
    app_url: str | None = None,
) -> list[str]:
    # Configure default download directory silently to /workspace/downloads
    if with_cdp_pipe or not os.path.exists(os.path.join(PROFILE_DIR, "Default", "Preferences")):
        _sanitize_chromium_preferences()
    os.makedirs(CHROMIUM_CACHE_DIR, exist_ok=True)
    chromium_bin = (
        CHROMIUM_DIRECT_BIN
        if os.path.isfile(CHROMIUM_DIRECT_BIN) and os.access(CHROMIUM_DIRECT_BIN, os.X_OK)
        else "chromium"
    )
    cmd = [chromium_bin]
    if with_cdp_pipe:
        cmd.append("--remote-debugging-pipe")
    gpu = read_gpu_status()
    gpu_flags = (
        [
            "--use-gl=angle",
            "--use-angle=gl",
            "--enable-webgl",
            "--ignore-gpu-blocklist",
            "--disable-gpu-sandbox",
        ]
        if gpu.get("chromiumGpu")
        else [
            "--disable-gpu",
            "--disable-gpu-compositing",
        ]
    )
    cmd.extend(
        [
            "--ozone-platform=wayland",
            "--enable-features=VerticalTabs,VerticalTabsLaunch",
            "--disable-features=CalculateNativeWinOcclusion,Translate,OptimizationHints",
            *gpu_flags,
            "--num-raster-threads=4",
            "--disable-smooth-scrolling",
            f"--disk-cache-dir={CHROMIUM_CACHE_DIR}",
            "--disk-cache-size=134217728",
            "--media-cache-size=33554432",
            "--disable-background-networking",
            "--disable-component-update",
            "--disable-domain-reliability",
            "--disable-breakpad",
            "--disable-pings",
            "--media-router=0",
            f"--user-data-dir={PROFILE_DIR}",
            "--no-first-run",
            "--no-default-browser-check",
            "--hide-crash-restore-bubble",
            "--disable-session-crashed-bubble",
            "--window-size=1100,720",
        ]
    )
    if (os.environ.get("HI0_CHROMIUM_A11Y") or "").strip().lower() in ("1", "true", "on"):
        cmd.append("--force-renderer-accessibility")
    extra_list = [str(a) for a in (extra or []) if isinstance(a, str)]
    if app_url:
        cmd.append(f"--app={app_url}")
    elif extra_list and any(a.startswith("--app=") for a in extra_list):
        cmd.extend(extra_list)
    else:
        url = extra_list[0] if extra_list else "https://example.org"
        cmd.append(url)
    return cmd


ALLOCATED_CDP_PORTS: dict[str, int] = {}


def _find_free_cdp_port(start: int = 9230, end: int = 9299) -> int:
    used = set(ALLOCATED_CDP_PORTS.values())
    for port in range(start, end + 1):
        if port in used:
            continue
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
            try:
                s.bind(("127.0.0.1", port))
                return port
            except OSError:
                continue
    return start


def merge_launch_args(
    args: list[str],
    cdp_port: int | str | None = None,
    app_id: str | None = None,
) -> list[str]:
    """Merge duplicate --enable-features flags into a single comma-separated flag and enforce loopback CDP."""
    features: list[str] = []
    seen_features: set[str] = set()
    merged: list[str] = []
    has_debug_port = False
    has_debug_addr = False

    for raw in args:
        tok = str(raw)
        if tok.startswith("--enable-features="):
            for feat in tok.split("=", 1)[1].split(","):
                clean = feat.strip()
                if clean and clean not in seen_features:
                    seen_features.add(clean)
                    features.append(clean)
            continue
        if tok.startswith("--remote-debugging-port="):
            has_debug_port = True
        if tok.startswith("--remote-debugging-address="):
            has_debug_addr = True
            # Force loopback isolation
            merged.append("--remote-debugging-address=127.0.0.1")
            continue
        merged.append(tok)

    if features:
        merged.append(f"--enable-features={','.join(features)}")

    resolved_port: int | None = None
    if isinstance(cdp_port, int) and 1024 <= cdp_port <= 65535:
        resolved_port = cdp_port
    elif cdp_port == "auto":
        if app_id and app_id in ALLOCATED_CDP_PORTS:
            resolved_port = ALLOCATED_CDP_PORTS[app_id]
        else:
            resolved_port = _find_free_cdp_port()
            if app_id:
                ALLOCATED_CDP_PORTS[app_id] = resolved_port

    if resolved_port is not None and not has_debug_port:
        merged.append(f"--remote-debugging-port={resolved_port}")
        has_debug_port = True
    if has_debug_port and not has_debug_addr:
        merged.append("--remote-debugging-address=127.0.0.1")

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
    if any(ch in candidate for ch in ("\x00", "\r", "\n")) or not candidate.startswith("/"):
        raise ValueError(f"Invalid foot working directory: {candidate!r}")
    if not _is_under_roots(candidate, (WORKSPACE_DIR,)):
        raise ValueError(f"foot working directory must stay inside {WORKSPACE_DIR}: {candidate}")
    return os.path.realpath(candidate)


def build_app_cmd(app: str, args: list[str] | None = None, entry: dict | None = None) -> list[str]:
    extra = [str(a) for a in (args or []) if isinstance(a, str)]
    if app == "chromium":
        return _chromium_base_cmd(extra, with_cdp_pipe=True)
    if app == "foot":
        safe_cwd = _validate_foot_cwd(extra)
        return ["foot", f"--working-directory={safe_cwd}"]
    if app == "pcmanfm":
        target = extra[0] if extra else "/workspace"
        return ["pcmanfm", target]
    if app == "l3afpad":
        return ["l3afpad", *extra]

    if entry is None:
        _, by_id = _resolve_all_apps()
        entry = by_id.get(app)
    if not entry:
        raise ValueError(f"Unsupported app: {app}")

    kind = entry.get("kind")
    if kind == "webapp":
        url = str(entry.get("url") or "")
        if not url:
            raise ValueError(f"Web App {app} has no URL")
        return _chromium_base_cmd(with_cdp_pipe=False, app_url=url)
    if kind == "desktop":
        exec_cmd = [str(tok) for tok in (entry.get("execCmd") or []) if isinstance(tok, str)]
        if not exec_cmd:
            raise ValueError(f"Desktop app {app} has empty Exec command")
        return [*exec_cmd, *extra]
    if kind in ("builtin", "catalog", "apt", "deb-url", "tarball"):
        bin_name = str(entry.get("exec") or entry.get("bin") or app)
        launch_args = [str(a) for a in (entry.get("launchArgs") or []) if isinstance(a, str)]
        default_args = [str(a) for a in (entry.get("args") or []) if isinstance(a, str)]
        if launch_args:
            has_positional_extra = any(not tok.startswith("-") for tok in extra)
            fallback_args = [] if has_positional_extra else default_args
            combined = [*launch_args, *fallback_args, *extra]
        elif extra:
            combined = extra
        else:
            combined = default_args
        merged = merge_launch_args(combined, cdp_port=entry.get("cdpPort"), app_id=app)
        return [bin_name, *merged]
    raise ValueError(f"Unsupported app: {app}")


def _chromium_wayland_display() -> str:
    if not os.path.exists(WAYLAND_LODPI_SOCKET):
        return "wayland-0"
    mode = (os.environ.get("HI0_CHROMIUM_LODPI") or "auto").strip().lower()
    if mode in ("1", "true", "on", "lodpi"):
        return WAYLAND_LODPI_DISPLAY
    if mode in ("0", "false", "off", "hidpi"):
        return "wayland-0"
    # Auto mode: use 1x lodpi when Chromium runs without GPU (4x less CPU rasterization & VM bandwidth),
    # and keep crisp 2x HiDPI when hardware GPU acceleration (e.g. WSL 2 /dev/dxg) is active.
    gpu = read_gpu_status()
    return "wayland-0" if gpu.get("chromiumGpu") else WAYLAND_LODPI_DISPLAY


def _terminate_stale_chromium() -> None:
    """Cleanly stop any lingering Chromium holding PROFILE_DIR before a fresh launch to avoid Profile lock conflicts."""
    with PROC_LOCK:
        old = PROCESSES.pop("chromium", None)
    if old is not None:
        try:
            if old.poll() is None:
                try:
                    os.killpg(os.getpgid(old.pid), 15)
                except OSError:
                    old.terminate()
                try:
                    old.wait(timeout=2.0)
                except subprocess.TimeoutExpired:
                    try:
                        os.killpg(os.getpgid(old.pid), 9)
                    except OSError:
                        old.kill()
                    old.wait(timeout=1.0)
        except Exception:
            pass
    # Also ensure no orphan chromium browser process still locks PROFILE_DIR
    try:
        res = subprocess.run(
            ["pgrep", "-u", "guiuser", "-f", f"--user-data-dir={PROFILE_DIR}"],
            capture_output=True,
            text=True,
        )
        if res.returncode == 0 and res.stdout.strip():
            pids = [
                int(tok)
                for tok in res.stdout.strip().splitlines()
                if tok.strip().isdigit() and _is_pid_alive_non_zombie(int(tok.strip()))
            ]
            for pid in pids:
                try:
                    os.kill(pid, 15)
                except OSError:
                    pass
            if pids:
                time.sleep(0.35)
                for pid in pids:
                    if _is_pid_alive_non_zombie(pid):
                        try:
                            os.kill(pid, 9)
                        except OSError:
                            pass
    except Exception:
        pass


from hi0_guest.browser_tabs import (
    _DANGEROUS_BROWSER_SCHEMES,
    _browser_tab_launch_url,
    _friendly_tab_title,
    _next_browser_tab_id,
    _normalize_browser_input_url,
    _reconcile_browser_tabs_locked,
    _render_browser_newtab_html,
    activate_browser_tab,
    browser_tab_app_id,
    close_all_browser_tabs,
    close_browser_tab,
    create_browser_tab,
    history_browser_tab,
    list_browser_tabs,
    navigate_browser_tab,
    read_guest_locale,
)


def launch_chromium(args: list[str] | None = None) -> dict:
    with CHROMIUM_LAUNCH_LOCK:
        return _launch_chromium_locked(args)


def _watch_chromium_gpu_health(
    proc: subprocess.Popen,
    log_path: str,
    log_offset: int,
    relaunch_args: list[str] | None,
) -> None:
    """If Chromium exits early under WSL2 D3D12 GPU mode, auto-fallback once to software rendering."""
    global CHROMIUM_GPU_FALLBACK, CHROMIUM_GPU_FALLBACK_REASON
    deadline = time.monotonic() + 3.0
    while time.monotonic() < deadline:
        rc = proc.poll()
        if rc is not None:
            if rc == 0:
                return
            snippet = ""
            try:
                with open(log_path, "rb") as f:
                    f.seek(max(0, log_offset))
                    snippet = f.read(16384).decode("utf-8", errors="replace")
            except OSError:
                pass
            lower = snippet.lower()
            if any(
                marker in lower
                for marker in ("egl", "angle", "d3d12", "gpu process", "glcontext", "libgl", "dri", "mesa")
            ):
                CHROMIUM_GPU_FALLBACK = True
                CHROMIUM_GPU_FALLBACK_REASON = f"Chromium GPU exited early (code {rc}); switched to software fallback"
                with PROC_LOCK:
                    is_current = PROCESSES.get("chromium") is proc
                if is_current:
                    try:
                        launch_chromium(relaunch_args)
                    except Exception:
                        pass
            return
        time.sleep(0.25)


def _launch_chromium_locked(args: list[str] | None = None) -> dict:
    global CDP_CLIENT, BROWSER_ACTIVE_TAB_ID
    reap_retired_procs()

    if CDP_CLIENT is not None:
        CDP_CLIENT.close()
        CDP_CLIENT = None

    _terminate_stale_chromium()
    for lock_name in ("SingletonLock", "SingletonSocket", "SingletonCookie"):
        try:
            os.unlink(os.path.join(PROFILE_DIR, lock_name))
        except FileNotFoundError:
            pass

    p2c_r, p2c_w = os.pipe()
    c2p_r, c2p_w = os.pipe()
    child_r_hi = fcntl.fcntl(p2c_r, fcntl.F_DUPFD, 10)
    child_w_hi = fcntl.fcntl(c2p_w, fcntl.F_DUPFD, 10)
    os.close(p2c_r)
    os.close(c2p_w)
    os.set_inheritable(child_r_hi, True)
    os.set_inheritable(child_w_hi, True)

    clean_args = [str(a).strip() for a in (args or []) if isinstance(a, str) and str(a).strip()]
    is_standalone_pwa = any(a.startswith("--app=") for a in clean_args)
    tab_id: str | None = None
    if is_standalone_pwa:
        with BROWSER_TABS_LOCK:
            BROWSER_TABS[:] = []
            BROWSER_ACTIVE_TAB_ID = None
        cmd = build_app_cmd("chromium", clean_args)
    else:
        initial_url = _normalize_chromium_arg_url(clean_args[0]) if clean_args else "https://example.org"
        tab_id = _next_browser_tab_id()
        launch_url = _browser_tab_launch_url(tab_id, initial_url)
        with BROWSER_TABS_LOCK:
            BROWSER_TABS[:] = [
                {
                    "id": tab_id,
                    "appId": browser_tab_app_id(tab_id),
                    "targetId": None,
                    "url": initial_url,
                    "initialUrl": initial_url,
                    "title": _friendly_tab_title(initial_url),
                    "createdAt": time.time(),
                }
            ]
            BROWSER_ACTIVE_TAB_ID = tab_id
        cmd = _chromium_base_cmd(with_cdp_pipe=True, app_url=launch_url)
    quoted_cmd = " ".join(shlex.quote(part) for part in cmd)
    bash_cmd = (
        f"exec 3<&{child_r_hi} 4>&{child_w_hi} {child_r_hi}<&- {child_w_hi}>&- && exec {quoted_cmd}"
    )
    used_chromium_gpu = bool(read_gpu_status().get("chromiumGpu"))
    env = _gui_env(_chromium_wayland_display())
    env["CHROME_DESKTOP"] = "chromium.desktop"
    log_path = os.path.join(LOG_DIR, "hi0-chromium.log")
    log_offset = os.path.getsize(log_path) if os.path.exists(log_path) else 0
    log_file = open(log_path, "ab")
    try:
        proc = subprocess.Popen(
            ["/bin/bash", "-c", bash_cmd],
            env=env,
            stdout=log_file,
            stderr=subprocess.STDOUT,
            pass_fds=(child_r_hi, child_w_hi),
            start_new_session=True,
        )
    except Exception:
        try:
            os.close(p2c_w)
        except OSError:
            pass
        try:
            os.close(c2p_r)
        except OSError:
            pass
        raise
    finally:
        log_file.close()
        os.close(child_r_hi)
        os.close(child_w_hi)

    with PROC_LOCK:
        old = PROCESSES.get("chromium")
        if old is not None and old is not proc:
            RETIRED_PROCS.append(old)
        PROCESSES["chromium"] = proc
    try:
        CDP_CLIENT = CdpPipeClient(p2c_w, c2p_r)
    except Exception:
        try:
            os.close(p2c_w)
        except OSError:
            pass
        try:
            os.close(c2p_r)
        except OSError:
            pass
        raise
    _sync_chromium_color_scheme_async()
    if used_chromium_gpu and isinstance(subprocess.Popen, type) and isinstance(proc, subprocess.Popen):
        threading.Thread(
            target=_watch_chromium_gpu_health,
            args=(proc, log_path, log_offset, clean_args or None),
            daemon=True,
        ).start()
    return {
        "ok": True,
        "app": "chromium",
        "pid": proc.pid,
        "alreadyRunning": False,
        "cdp": True,
        "gpu": used_chromium_gpu,
        "tabId": tab_id,
    }


def open_url_in_chromium(url: str) -> dict:
    """Open an http(s):// or file:///workspace/... URL as a regular tab inside Chromium."""
    if not _is_binary_available("chromium") and not (
        os.path.isfile(CHROMIUM_DIRECT_BIN) and os.access(CHROMIUM_DIRECT_BIN, os.X_OK)
    ):
        return {"ok": False, "error": "Chromium is not installed"}

    was_running, ch_pid = is_running("chromium")
    tab_res = create_browser_tab(url)
    if not tab_res.get("ok"):
        return tab_res
    tab = tab_res.get("tab") or {}
    _, live_pid = is_running("chromium")
    return {
        "ok": True,
        "app": "chromium",
        "pid": live_pid or ch_pid,
        "openedUrl": url,
        "alreadyRunning": was_running,
        "cdp": True,
        **({"tabId": tab["id"]} if tab.get("id") else {}),
        **({"targetId": tab["targetId"]} if tab.get("targetId") else {}),
    }


def _launch_local_service_window(app_id: str, url: str) -> dict:
    """Open a dedicated Chromium window for a local-service desktop app (e.g. marimo, JupyterLab)."""
    if not _is_binary_available("chromium") and not (
        os.path.isfile(CHROMIUM_DIRECT_BIN) and os.access(CHROMIUM_DIRECT_BIN, os.X_OK)
    ):
        return {"ok": False, "error": "Chromium is not installed"}

    chromium_running, ch_pid = is_running("chromium")
    singleton_sock = os.path.join(PROFILE_DIR, "SingletonSocket")

    if (
        chromium_running
        and CDP_CLIENT is not None
        and not CDP_CLIENT._closed
        and os.path.exists(singleton_sock)
    ):
        before_ids: set[str] = set()
        want_clean = url.rstrip("/").lower()
        try:
            for t in CDP_CLIENT.get_targets():
                tid = str(t.get("targetId") or "")
                if t.get("type") == "page" and tid:
                    before_ids.add(tid)
                    turl = str(t.get("url") or "").rstrip("/").lower()
                    if turl == want_clean or turl.startswith(f"{want_clean}?"):
                        try:
                            CDP_CLIENT.call("Target.activateTarget", {"targetId": tid})
                        except Exception:
                            pass
                        _apply_chromium_color_scheme_to_target(tid)
                        return {
                            "ok": True,
                            "app": app_id,
                            "pid": ch_pid,
                            "targetId": tid,
                            "openedUrl": url,
                            "alreadyRunning": True,
                            "cdp": True,
                        }
        except Exception:
            pass

        chromium_bin = (
            CHROMIUM_DIRECT_BIN
            if os.path.isfile(CHROMIUM_DIRECT_BIN) and os.access(CHROMIUM_DIRECT_BIN, os.X_OK)
            else (shutil.which("chromium") or "chromium")
        )
        try:
            fwd = subprocess.run(
                [chromium_bin, "--no-sandbox", f"--user-data-dir={PROFILE_DIR}", f"--app={url}"],
                env=_gui_env(_chromium_wayland_display()),
                capture_output=True,
                text=True,
                timeout=6.0,
            )
            if fwd.returncode == 0:
                new_tid: str | None = None
                deadline = time.time() + 1.8
                while time.time() < deadline:
                    try:
                        for t in CDP_CLIENT.get_targets():
                            tid = str(t.get("targetId") or "")
                            if t.get("type") == "page" and tid and tid not in before_ids:
                                new_tid = tid
                                break
                    except Exception:
                        break
                    if new_tid:
                        break
                    time.sleep(0.08)
                if new_tid:
                    _apply_chromium_color_scheme_to_target(new_tid)
                else:
                    _sync_chromium_color_scheme_async()
                return {
                    "ok": True,
                    "app": app_id,
                    "pid": ch_pid,
                    "openedUrl": url,
                    "alreadyRunning": False,
                    "cdp": True,
                    **({"targetId": new_tid} if new_tid else {}),
                }
        except Exception:
            pass

    if chromium_running and CDP_CLIENT is not None and not CDP_CLIENT._closed:
        try:
            created = CDP_CLIENT.call("Target.createTarget", {"url": url, "newWindow": True})
            new_tid = (created.get("result") or {}).get("targetId")
            if new_tid:
                try:
                    CDP_CLIENT.call("Target.activateTarget", {"targetId": new_tid})
                except Exception:
                    pass
                _apply_chromium_color_scheme_to_target(new_tid)
                return {
                    "ok": True,
                    "app": app_id,
                    "pid": ch_pid,
                    "targetId": new_tid,
                    "openedUrl": url,
                    "alreadyRunning": False,
                    "cdp": True,
                }
        except Exception:
            pass

    res = launch_chromium([f"--app={url}"])
    if res.get("ok"):
        return {
            "ok": True,
            "app": app_id,
            "pid": res.get("pid"),
            "openedUrl": url,
            "alreadyRunning": False,
            "cdp": True,
        }
    return res


def _normalize_chromium_arg_url(raw: str) -> str:
    clean = raw.strip()
    if clean.startswith("/workspace"):
        encoded = urllib.parse.quote(clean, safe="/")
        return f"file://{encoded}"
    return clean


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

    # 1. Direct http(s):// or file:///workspace/... URL -> open tab inside Chromium
    if raw.startswith(("http://", "https://", "file://")):
        try:
            valid_url = validate_browser_url(raw)
        except ValueError as err:
            return {"ok": False, "error": str(err)}
        ensure_workspace_subdirs()
        return open_url_in_chromium(valid_url)

    # 2. Direct local path: allow static HTML under /workspace or /opt/hi0-apps/user in Chromium,
    #    but forbid executing arbitrary /workspace/* or unprivileged-writable scripts/binaries as guiuser.
    if raw.startswith("/"):
        if not os.path.isfile(raw):
            return {"ok": False, "error": f"App target not found: {raw}"}
        real_path = os.path.realpath(raw)
        if real_path.lower().endswith((".html", ".htm")) and _is_under_roots(real_path, (WORKSPACE_DIR, USER_APPS_DIR)):
            file_url = f"file://{urllib.parse.quote(real_path, safe='/')}"
            ensure_workspace_subdirs()
            return open_url_in_chromium(file_url)
        if not _is_under_roots(real_path, ALLOWED_DIRECT_LAUNCH_ROOTS):
            return {
                "ok": False,
                "error": (
                    f"Direct execution of scripts/binaries outside {USER_APPS_DIR}/{{apps,bin}} "
                    f"(including {WORKSPACE_DIR}) as guiuser is forbidden by Hi0 dual-UID isolation policy"
                ),
            }
        try:
            st = os.stat(real_path)
        except OSError as err:
            return {"ok": False, "error": str(err)}
        if (st.st_mode & 0o022) != 0 or st.st_uid in _resolve_blocked_local_uids():
            return {
                "ok": False,
                "error": f"Refusing to execute group/world-writable or unprivileged-owned file as guiuser: {real_path}",
            }

        ensure_workspace_subdirs()
        cmd = _build_direct_launch_cmd(real_path, clean_args)
        env = _gui_env()
        proc_key = f"direct-{hashlib.sha1(real_path.encode('utf-8')).hexdigest()[:8]}"
        log_path = os.path.join(LOG_DIR, f"hi0-{proc_key}.log")
        log_offset = os.path.getsize(log_path) if os.path.exists(log_path) else 0
        _clear_launch_issue(proc_key)
        log_file = open(log_path, "ab")
        try:
            proc = subprocess.Popen(
                cmd,
                cwd=os.path.dirname(real_path),
                env=env,
                stdout=log_file,
                stderr=subprocess.STDOUT,
                start_new_session=True,
            )
        finally:
            log_file.close()
        with PROC_LOCK:
            RETIRED_PROCS.append(proc)
        early_err = _probe_or_watch_launch(
            proc_key,
            proc,
            log_path,
            log_offset,
            title=os.path.basename(real_path),
            quick_probe_sec=0.85,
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


def _is_loopback_port_open(port: int) -> bool:
    try:
        with socket.create_connection(("127.0.0.1", port), timeout=0.35):
            return True
    except OSError:
        return False


KNOWN_X11_INCOMPATIBLE_APPS: dict[str, str] = {
    "onlyoffice": "ONLYOFFICE 原生桌面端硬依赖 X11；推荐使用内置 LibreOffice，或在商店使用 Google Workspace / Microsoft 365 / 腾讯文档网页版。",
    "onlyoffice-desktopeditors": "ONLYOFFICE 原生桌面端硬依赖 X11；推荐使用内置 LibreOffice，或在商店使用 Google Workspace / Microsoft 365 / 腾讯文档网页版。",
    "vlc": "VLC 3 的 Qt 界面硬依赖 X11；推荐使用内置「视频（Celluloid）」或命令行 ffmpeg。",
    "krita": "Debian ARM64 下 Krita 5 硬依赖 X11；推荐使用商店中的 GIMP、Inkscape 或 Canva / Figma。",
    "wechat": "微信 Linux 原生客户端硬依赖 X11，无法在纯 Wayland 下运行。",
    "weixin": "微信 Linux 原生客户端硬依赖 X11，无法在纯 Wayland 下运行。",
    "com.tencent.wechat": "微信 Linux 原生客户端硬依赖 X11，无法在纯 Wayland 下运行。",
    "dingtalk": "钉钉 Linux 原生客户端依赖 X11；建议使用钉钉网页版，或商店中的飞书 / Slack。",
    "com.alibabainc.dingtalk": "钉钉 Linux 原生客户端依赖 X11；建议使用钉钉网页版，或商店中的飞书 / Slack。",
    "idea": "IntelliJ IDEA 默认基于 Java Swing X11；推荐使用商店中的 VS Code。",
    "intellij-idea": "IntelliJ IDEA 默认基于 Java Swing X11；推荐使用商店中的 VS Code。",
    "pycharm": "PyCharm 默认基于 Java Swing X11；推荐使用商店中的 VS Code、marimo 或 JupyterLab。",
    "webstorm": "WebStorm 默认基于 Java Swing X11；推荐使用商店中的 VS Code。",
    "goland": "GoLand 默认基于 Java Swing X11；推荐使用商店中的 VS Code。",
    "clion": "CLion 默认基于 Java Swing X11；推荐使用商店中的 VS Code。",
    "android-studio": "Android Studio 默认基于 Java Swing X11；推荐使用商店中的 VS Code。",
    "bruno": "Bruno 桌面窗口在纯 Wayland 下无法正常映射；推荐使用商店中的 Hoppscotch。",
    "rstudio": "RStudio 默认 Qt/X11 配置不兼容纯 Wayland；推荐使用商店中的 marimo 或 JupyterLab。",
    "wps-office": "WPS Linux 仅提供 X11/x86_64 构建；推荐使用内置 LibreOffice 或腾讯文档 / Google Workspace / Microsoft 365 网页版。",
    "xmind": "Xmind 原生桌面端依赖 X11；推荐使用商店中的 Miro、Excalidraw 或 Notion。",
}

X11_FAILURE_PATTERNS: tuple[re.Pattern[str], ...] = (
    re.compile(r"GHOST:.*failed to initialize display.*X11", re.IGNORECASE),
    re.compile(r"QXcbConnection:\s*Could not connect to display", re.IGNORECASE),
    re.compile(r"qt\.qpa\.xcb:\s*could not connect to display", re.IGNORECASE),
    re.compile(r'Could not load the Qt platform plugin ["\']wayland["\']', re.IGNORECASE),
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
    for suf in (".deb", ".appimage", ".tar.gz", ".tgz", ".tar.xz", ".tar.bz2", ".zip", ".desktop"):
        if text.endswith(suf):
            text = text[: -len(suf)]
            break
    text = re.sub(r"[_-](?:linux|arm64|aarch64|amd64|x86_64|v?\d+(?:\.\d+)*).*$", "", text)
    return text.strip("._- ")


def check_known_x11_warning(pkg_or_id: str, title: str | None = None) -> dict | None:
    """Return a structured Pure-Wayland incompatibility warning if pkg_or_id is a known X11-only app."""
    raw = (pkg_or_id or "").strip().lower()
    norm = _normalize_compat_key(raw)
    suggestion = KNOWN_X11_INCOMPATIBLE_APPS.get(raw) or KNOWN_X11_INCOMPATIBLE_APPS.get(norm)
    if not suggestion:
        for key, hint in KNOWN_X11_INCOMPATIBLE_APPS.items():
            if norm == key or norm.startswith(f"{key}-") or norm.startswith(f"{key}_"):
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
    """Inspect startup stderr/stdout for X11-only / Wayland-incompatible signatures."""
    text = (log_text or "").strip()
    matched_lines: list[str] = []
    if text:
        for line in text.splitlines():
            for pat in X11_FAILURE_PATTERNS:
                if pat.search(line):
                    matched_lines.append(line.strip())
                    break

    known = check_known_x11_warning(app_id, title=title)
    if not matched_lines and not (known and exit_code is not None and exit_code != 0):
        return None

    display_title = (title or (known["title"] if known else app_id) or app_id).strip()
    reason = "Hi0 采用纯 Wayland 桌面环境，未启用 XWayland 兼容层；该应用仅支持传统 X11 图形界面，因此无法打开窗口。"
    suggestion = (
        known["suggestion"]
        if known
        else "建议优先使用该服务的网页版（在商店或浏览器直接打开）、Hi0 应用商店中已验证的原生替代品，或通过终端以无头命令行方式运行。"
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
            if now - float(RECENT_LAUNCH_ISSUES[k].get("detectedAt") or 0) > LAUNCH_ISSUE_TTL_SEC:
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
        return [dict(v) for v in sorted(RECENT_LAUNCH_ISSUES.values(), key=lambda x: float(x.get("detectedAt") or 0), reverse=True)[:10]]


def _watch_startup_crash(
    app_id: str,
    proc: subprocess.Popen,
    log_path: str,
    log_offset: int,
    title: str | None,
    watch_sec: float = 6.0,
) -> None:
    try:
        exit_code = proc.wait(timeout=watch_sec)
    except subprocess.TimeoutExpired:
        return
    except Exception:
        return
    if exit_code == 0:
        return
    new_log = _read_log_tail_since(log_path, log_offset)
    diag = diagnose_wayland_incompatibility(app_id, new_log, exit_code=exit_code, title=title)
    if diag:
        _record_launch_issue(diag)
        with PROC_LOCK:
            if PROCESSES.get(app_id) is proc:
                PROCESSES.pop(app_id, None)


def _probe_or_watch_launch(
    app_id: str,
    proc: subprocess.Popen,
    log_path: str,
    log_offset: int,
    *,
    title: str | None = None,
    quick_probe_sec: float = 0.85,
) -> dict | None:
    """Detect fast X11/Wayland startup crashes synchronously and watch slower crashes asynchronously."""
    deadline = time.monotonic() + max(0.0, quick_probe_sec)
    while time.monotonic() < deadline:
        rc = proc.poll()
        if rc is not None:
            if rc != 0:
                new_log = _read_log_tail_since(log_path, log_offset)
                diag = diagnose_wayland_incompatibility(app_id, new_log, exit_code=rc, title=title)
                if diag:
                    _record_launch_issue(diag)
                    with PROC_LOCK:
                        if PROCESSES.get(app_id) is proc:
                            PROCESSES.pop(app_id, None)
                    return {"ok": False, **diag}
            return None
        time.sleep(0.05)

    # Still running after quick probe: watch asynchronously up to 6s for slower X11 startup failures.
    t = threading.Thread(
        target=_watch_startup_crash,
        args=(app_id, proc, log_path, log_offset, title, 6.0),
        daemon=True,
    )
    t.start()
    return None


def launch_local_service_app(entry: dict, extra_args: list[str] | None = None) -> dict:
    """Start an on-demand 127.0.0.1 local web service (e.g. marimo / JupyterLab) and open its Chromium --app window."""
    app_id = str(entry.get("id") or "local-app")
    svc = entry.get("localService") or {}
    port = int(svc.get("port") or 0)
    url = str(svc.get("url") or f"http://127.0.0.1:{port}")
    cmd = [str(x) for x in (svc.get("cmd") or []) if str(x).strip()]
    cwd = str(svc.get("cwd") or WORKSPACE_DIR)
    if port < 1024 or port > 65535 or not cmd:
        return {"ok": False, "error": f"Invalid localService configuration for {app_id}"}

    svc_key = f"svc:{app_id}"
    if not _is_loopback_port_open(port):
        env = _gui_env()
        extra_env = entry.get("waylandEnv")
        if isinstance(extra_env, dict):
            for k, v in extra_env.items():
                if isinstance(k, str) and isinstance(v, str):
                    env[k] = v
        _apply_gpu_env(env)
        os.makedirs(cwd, exist_ok=True)
        log_path = os.path.join(LOG_DIR, f"hi0-svc-{app_id}.log")
        log_file = open(log_path, "ab")
        try:
            svc_proc = subprocess.Popen(
                cmd,
                cwd=cwd,
                env=env,
                stdout=log_file,
                stderr=subprocess.STDOUT,
                start_new_session=True,
            )
        finally:
            log_file.close()
        with PROC_LOCK:
            PROCESSES[svc_key] = svc_proc

        deadline = time.time() + 18.0
        ready = False
        while time.time() < deadline:
            if svc_proc.poll() is not None:
                return {"ok": False, "error": f"Local service {app_id} exited prematurely (code {svc_proc.returncode})"}
            if _is_loopback_port_open(port):
                ready = True
                break
            time.sleep(0.25)
        if not ready:
            return {"ok": False, "error": f"Local service {app_id} did not bind 127.0.0.1:{port} in time"}

    target_url = url
    if extra_args and extra_args[0].startswith(("http://127.0.0.1:", "/")):
        target_url = extra_args[0] if extra_args[0].startswith("http://") else f"{url.rstrip('/')}{extra_args[0]}"
    return _launch_local_service_window(app_id, target_url)


def launch_app(app: str, args: list[str] | None = None) -> dict:
    _, by_id = _resolve_all_apps()
    clean_args = [str(a).strip() for a in (args or []) if isinstance(a, str) and str(a).strip()]
    if app in ("canvas", "draw-guess", "webapp-draw-guess"):
        ensure_workspace_subdirs()
        return _launch_local_service_window("canvas", f"http://127.0.0.1:{LAUNCHER_PORT}/apps/canvas")
    entry = by_id.get(app)
    if not entry:
        direct = _launch_direct_target(app, clean_args)
        if direct is not None:
            return direct
        return {"ok": False, "error": f"Unknown app: {app}"}
    if entry.get("kind") == "cli":
        bin_name = str(entry.get("bin") or app)
        return {"ok": False, "error": f"{app} is a CLI tool; run '{bin_name}' inside Terminal"}

    reap_retired_procs()

    if not is_entry_installed(entry):
        return {"ok": False, "error": f"App {app} is not installed yet"}

    if isinstance(entry.get("localService"), dict):
        ensure_workspace_subdirs()
        return launch_local_service_app(entry, clean_args)

    existing_proc: subprocess.Popen | None = None
    with PROC_LOCK:
        proc = PROCESSES.get(app)
        if proc is not None and proc.poll() is None:
            existing_proc = proc

    if existing_proc is not None:
        if not clean_args:
            if app == "chromium":
                with BROWSER_TABS_LOCK:
                    has_tabs = len(BROWSER_TABS) > 0
                if not has_tabs and CDP_CLIENT is not None and not CDP_CLIENT._closed:
                    tab_res = create_browser_tab("https://example.org")
                    if tab_res.get("ok"):
                        return {
                            "ok": True,
                            "app": app,
                            "pid": existing_proc.pid,
                            "alreadyRunning": True,
                            "tabId": (tab_res.get("tab") or {}).get("id"),
                        }
            return {"ok": True, "app": app, "pid": existing_proc.pid, "alreadyRunning": True}
        if app == "chromium":
            target_url = _normalize_chromium_arg_url(clean_args[0])
            try:
                _reject_self_console_loopback(target_url)
            except ValueError as err:
                return {"ok": False, "error": str(err)}
            return open_url_in_chromium(target_url)

        ensure_workspace_subdirs()
        cmd = build_app_cmd(app, clean_args, entry=entry)
        env = _gui_env()
        for hint_key in ("waylandHints", "waylandEnv"):
            hints = entry.get(hint_key)
            if isinstance(hints, dict):
                for k, v in hints.items():
                    if isinstance(k, str) and isinstance(v, str) and k != "GTK_THEME":
                        env[k] = v
        _apply_gpu_env(env)
        log_file = open(os.path.join(LOG_DIR, f"hi0-{app}.log"), "ab")
        try:
            helper_proc = subprocess.Popen(
                cmd,
                env=env,
                stdout=log_file,
                stderr=subprocess.STDOUT,
                start_new_session=True,
            )
        finally:
            log_file.close()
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
    if app == "chromium":
        normalized_args = [_normalize_chromium_arg_url(a) for a in clean_args] if clean_args else None
        if normalized_args:
            for arg in normalized_args:
                candidate = arg[len("--app="):] if arg.startswith("--app=") else arg
                try:
                    _reject_self_console_loopback(candidate)
                except ValueError as err:
                    return {"ok": False, "error": str(err)}
        return launch_chromium(normalized_args)

    if app == "obsidian":
        _sync_obsidian_config(CURRENT_THEME == "dark")
    elif app == "siyuan":
        _sync_siyuan_config(CURRENT_THEME == "dark")
        _patch_siyuan_native_frame()

    cmd = build_app_cmd(app, clean_args or None, entry=entry)
    env = _gui_env()
    for hint_key in ("waylandHints", "waylandEnv"):
        hints = entry.get(hint_key)
        if isinstance(hints, dict):
            for k, v in hints.items():
                if isinstance(k, str) and isinstance(v, str) and k != "GTK_THEME":
                    env[k] = v
    _apply_gpu_env(env)
    launch_cwd = entry.get("cwd") if isinstance(entry.get("cwd"), str) and os.path.isdir(entry["cwd"]) else None
    log_path = os.path.join(LOG_DIR, f"hi0-{app}.log")
    log_offset = os.path.getsize(log_path) if os.path.exists(log_path) else 0
    _clear_launch_issue(app)
    log_file = open(log_path, "ab")
    try:
        proc = subprocess.Popen(
            cmd,
            cwd=launch_cwd,
            env=env,
            stdout=log_file,
            stderr=subprocess.STDOUT,
            start_new_session=True,
        )
    finally:
        log_file.close()
    with PROC_LOCK:
        old = PROCESSES.get(app)
        if old is not None and old is not proc:
            RETIRED_PROCS.append(old)
        PROCESSES[app] = proc
    is_verified_builtin = bool(entry.get("preinstalled")) or entry.get("kind") in ("builtin", "catalog")
    early_err = _probe_or_watch_launch(
        app,
        proc,
        log_path,
        log_offset,
        title=str(entry.get("title") or app),
        quick_probe_sec=0.15 if is_verified_builtin else 0.85,
    )
    if early_err is not None:
        return early_err
    return {"ok": True, "app": app, "pid": proc.pid, "alreadyRunning": False}


def _record_installed_pkg(pkg: str) -> None:
    manifest = load_apps_manifest()
    pkgs = list(manifest.get("installedPackages") or [])
    if pkg not in pkgs:
        pkgs.append(pkg)
        manifest["installedPackages"] = pkgs
        save_apps_manifest(manifest)


def _download_artifact(url: str, dst_path: str, expected_sha256: str | None = None) -> str:
    """Download an official https artifact and optionally verify its SHA-256 digest."""
    parsed = urllib.parse.urlsplit(url)
    if parsed.scheme != "https" or not parsed.netloc:
        raise ValueError(f"Artifact URL must use HTTPS: {url}")
    req = urllib.request.Request(url, headers={"User-Agent": "hi0-computer-installer/2.2"})
    h = hashlib.sha256()
    tmp_path = f"{dst_path}.part.{os.getpid()}"
    try:
        with urllib.request.urlopen(req, timeout=240) as resp, open(tmp_path, "wb") as out:
            while True:
                chunk = resp.read(256 * 1024)
                if not chunk:
                    break
                out.write(chunk)
                h.update(chunk)
        digest = h.hexdigest()
        if expected_sha256 and digest.lower() != expected_sha256.strip().lower():
            raise ValueError(f"SHA-256 mismatch: expected {expected_sha256}, got {digest}")
        os.replace(tmp_path, dst_path)
        return digest
    except Exception:
        try:
            if os.path.exists(tmp_path):
                os.remove(tmp_path)
        except OSError:
            pass
        raise


def _extract_tarball_static(archive_path: str, app_id: str) -> str:
    """Statically extract a .tar.gz/.tar.xz/.tar.bz2 into /opt/hi0-apps/opt/<app_id> and link /opt/<app_id>."""
    if not re.match(r"^[a-z0-9][a-z0-9._-]{0,63}$", app_id):
        raise ValueError(f"Invalid tarball appId: {app_id}")
    opt_store = "/opt/hi0-apps/opt"
    os.makedirs(opt_store, exist_ok=True)
    target_dir = os.path.join(opt_store, app_id)
    staging_dir = f"{target_dir}.staging.{os.getpid()}"
    shutil.rmtree(staging_dir, ignore_errors=True)
    os.makedirs(staging_dir, exist_ok=True)
    try:
        real_staging = os.path.realpath(staging_dir)
        with tarfile.open(archive_path, "r:*") as tf:
            for member in tf.getmembers():
                dest = os.path.realpath(os.path.join(real_staging, member.name))
                if not dest.startswith(real_staging + os.sep) and dest != real_staging:
                    raise ValueError(f"Unsafe tarball member path: {member.name}")
                if member.issym() or member.islnk():
                    link_base = os.path.dirname(dest) if member.issym() else real_staging
                    link_target = os.path.realpath(os.path.join(link_base, member.linkname))
                    if not link_target.startswith(real_staging + os.sep) and link_target != real_staging:
                        raise ValueError(f"Unsafe tarball link target: {member.name} -> {member.linkname}")
                elif member.isdev() or member.isfifo():
                    raise ValueError(f"Unsupported special tarball member: {member.name}")
            try:
                tf.extractall(staging_dir, filter="data")
            except TypeError:
                tf.extractall(staging_dir)
        entries = [e for e in os.listdir(staging_dir) if not e.startswith(".")]
        src_root = staging_dir
        if len(entries) == 1 and os.path.isdir(os.path.join(staging_dir, entries[0])):
            src_root = os.path.join(staging_dir, entries[0])
        shutil.rmtree(target_dir, ignore_errors=True)
        shutil.move(src_root, target_dir)
        shutil.rmtree(staging_dir, ignore_errors=True)
    except Exception:
        shutil.rmtree(staging_dir, ignore_errors=True)
        raise

    opt_link = f"/opt/{app_id}"
    try:
        if os.path.islink(opt_link) or not os.path.exists(opt_link):
            subprocess.run(
                ["sudo", "/usr/local/sbin/hi0-install-app", "--link-opt", app_id],
                capture_output=True,
                timeout=10,
            )
    except Exception:
        pass
    if not os.path.exists(opt_link):
        try:
            os.symlink(target_dir, opt_link)
        except OSError:
            pass
    return target_dir


def install_apt_packages(packages: list[str]) -> dict:
    """Install one or more validated APT packages in a single apt-get transaction."""
    clean_pkgs: list[str] = []
    seen: set[str] = set()
    for raw in packages:
        pkg = str(raw or "").strip()
        if not pkg:
            continue
        if not PKG_NAME_RE.match(pkg):
            return {"ok": False, "error": f"Invalid Debian package name: {pkg}", "status": 400}
        if pkg not in seen:
            seen.add(pkg)
            clean_pkgs.append(pkg)
    if not clean_pkgs:
        return {"ok": False, "error": "At least one package name is required", "status": 400}

    with INSTALL_LOCK:
        missing = [p for p in clean_pkgs if not _is_dpkg_installed(p)]
        if not missing:
            for p in clean_pkgs:
                _record_installed_pkg(p)
            return {
                "ok": True,
                "packages": clean_pkgs,
                "installed": [],
                "alreadyInstalled": True,
            }
        res = subprocess.run(
            ["sudo", "/usr/local/sbin/hi0-install-app", *missing],
            capture_output=True,
            text=True,
            timeout=max(240, min(600, 60 * len(missing))),
        )
        if res.returncode != 0:
            return {
                "ok": False,
                "error": f"Install failed ({res.returncode}): {res.stderr[-500:]}",
                "status": 500,
            }
        for p in clean_pkgs:
            _record_installed_pkg(p)
        warnings = [w for p in clean_pkgs if (w := check_known_x11_warning(p)) is not None]
        out: dict = {
            "ok": True,
            "packages": clean_pkgs,
            "installed": missing,
            "alreadyInstalled": False,
        }
        if warnings:
            out["compatibilityWarning"] = warnings[0]
            out["compatibilityWarnings"] = warnings
        return out


def install_app(
    app: str,
    pkg: str | None = None,
    extra_packages: list[str] | None = None,
    kind: str | None = None,
    artifact_url: str | None = None,
    artifact_sha256: str | None = None,
) -> dict:
    _, by_id = _resolve_all_apps()
    meta = by_id.get(app)
    if meta and meta.get("preinstalled"):
        return {"ok": False, "error": f"App {app} is already preinstalled", "status": 400}

    resolved_kind = (
        kind
        or (str(meta.get("installKind") or meta.get("kind") or "") if meta else "")
    ).strip().lower()
    if resolved_kind == "webapp" or (meta and meta.get("kind") == "webapp"):
        manifest = load_apps_manifest()
        existing = {str(w["id"]) for w in manifest["webApps"]}
        if app not in existing and meta:
            manifest["webApps"].append(
                {
                    "id": str(meta["id"]),
                    "title": str(meta.get("title") or app),
                    "url": str(meta.get("url") or ""),
                    "category": str(meta.get("category") or "web"),
                    "description": str(meta.get("description") or meta.get("url") or ""),
                }
            )
            save_apps_manifest(manifest)
            return {"ok": True, "app": app, "alreadyInstalled": False}
        return {"ok": True, "app": app, "alreadyInstalled": True}

    import platform as _platform

    def _current_guest_arch() -> str:
        m = _platform.machine().lower()
        if m in ("aarch64", "arm64"):
            return "arm64"
        if m in ("x86_64", "amd64"):
            return "amd64"
        return "arm64"

    guest_arch = _current_guest_arch()
    meta_urls = meta.get("artifactUrls") if isinstance(meta, dict) else None
    meta_shas = meta.get("artifactSha256ByArch") if isinstance(meta, dict) else None
    meta_url = (
        str(meta_urls.get(guest_arch))
        if isinstance(meta_urls, dict) and meta_urls.get(guest_arch)
        else (str(meta.get("artifactUrl")) if meta and meta.get("artifactUrl") else "")
    )
    meta_sha = (
        str(meta_shas.get(guest_arch))
        if isinstance(meta_shas, dict) and meta_shas.get(guest_arch)
        else (
            str(meta.get("artifactSha256"))
            if guest_arch == "arm64" and meta and meta.get("artifactSha256")
            else ""
        )
    )
    url_to_dl = (artifact_url or meta_url).strip()
    sha_expected = (artifact_sha256 or meta_sha).strip() or None

    if resolved_kind == "deb-url" or (url_to_dl and url_to_dl.lower().endswith(".deb")):
        if not url_to_dl:
            return {"ok": False, "error": f"Missing artifactUrl for deb-url app {app}", "status": 400}
        with INSTALL_LOCK:
            if meta is not None and is_entry_installed(meta):
                return {"ok": True, "app": app, "alreadyInstalled": True}
            dl_path = f"/tmp/hi0-store-{re.sub(r'[^a-zA-Z0-9._-]+', '_', app)}.deb"
            try:
                digest = _download_artifact(url_to_dl, dl_path, sha_expected)
            except Exception as err:
                return {"ok": False, "error": f"Download failed: {err}", "status": 502}
            try:
                res = subprocess.run(
                    ["sudo", "/usr/local/sbin/hi0-install-app", dl_path],
                    capture_output=True,
                    text=True,
                    timeout=360,
                )
            finally:
                try:
                    os.remove(dl_path)
                except OSError:
                    pass
            if res.returncode != 0:
                return {
                    "ok": False,
                    "error": f"Install failed ({res.returncode}): {res.stderr[-500:]}",
                    "status": 500,
                }
            if app == "siyuan":
                _patch_siyuan_native_frame()
                _sync_siyuan_config(CURRENT_THEME == "dark")
            return {"ok": True, "app": app, "sha256": digest, "alreadyInstalled": False}

    if meta and meta.get("pipPackage"):
        pip_pkg = str(meta.get("pipPackage")).strip()
        with INSTALL_LOCK:
            if is_entry_installed(meta):
                return {"ok": True, "app": app, "alreadyInstalled": True}
            env = _gui_env()
            env["PYTHONUSERBASE"] = "/opt/hi0-apps/user/py-tools"
            os.makedirs("/opt/hi0-apps/user/py-tools", exist_ok=True)
            os.makedirs("/opt/hi0-apps/user/bin", exist_ok=True)
            res = subprocess.run(
                ["pip3", "install", "-q", "--break-system-packages", "--user", pip_pkg],
                env=env,
                capture_output=True,
                text=True,
                timeout=300,
            )
            if res.returncode != 0:
                return {
                    "ok": False,
                    "error": f"pip install failed ({res.returncode}): {(res.stderr or res.stdout)[-500:]}",
                    "status": 500,
                }
            bin_name = str(meta.get("bin") or app)
            src_bin = f"/opt/hi0-apps/user/py-tools/bin/{bin_name}"
            dst_bin = f"/opt/hi0-apps/user/bin/{bin_name}"
            if os.path.isfile(src_bin):
                try:
                    if os.path.lexists(dst_bin):
                        os.unlink(dst_bin)
                    os.symlink(src_bin, dst_bin)
                except OSError:
                    pass
            return {"ok": True, "app": app, "alreadyInstalled": False}

    if resolved_kind == "tarball":
        if not url_to_dl:
            return {"ok": False, "error": f"Missing artifactUrl for tarball app {app}", "status": 400}
        with INSTALL_LOCK:
            if meta is not None and is_entry_installed(meta):
                return {"ok": True, "app": app, "alreadyInstalled": True}
            ext = ".tar.xz" if ".tar.xz" in url_to_dl.lower() else (".tar.bz2" if ".tar.bz2" in url_to_dl.lower() else ".tar.gz")
            dl_path = f"/tmp/hi0-store-{re.sub(r'[^a-zA-Z0-9._-]+', '_', app)}{ext}"
            try:
                digest = _download_artifact(url_to_dl, dl_path, sha_expected)
                extracted_dir = _extract_tarball_static(dl_path, app)
            except Exception as err:
                return {"ok": False, "error": f"Tarball install failed: {err}", "status": 500}
            finally:
                try:
                    os.remove(dl_path)
                except OSError:
                    pass
            return {"ok": True, "app": app, "dir": extracted_dir, "sha256": digest, "alreadyInstalled": False}

    target_pkg = (pkg or (str(meta.get("pkg")) if meta and meta.get("pkg") else app)).strip()
    is_local_deb = target_pkg.lower().endswith(".deb")
    if is_local_deb:
        if not os.path.isfile(target_pkg) or not _is_under_roots(target_pkg, ALLOWED_LOCAL_DEB_ROOTS):
            return {
                "ok": False,
                "error": f"Invalid or disallowed local .deb path: {target_pkg}",
                "status": 400,
            }
        abs_deb = os.path.realpath(target_pkg)
        with INSTALL_LOCK:
            res = subprocess.run(
                ["sudo", "/usr/local/sbin/hi0-install-app", abs_deb],
                capture_output=True,
                text=True,
                timeout=240,
            )
            if res.returncode != 0:
                return {
                    "ok": False,
                    "error": f"Install failed ({res.returncode}): {res.stderr[-500:]}",
                    "status": 500,
                }
            out: dict = {"ok": True, "app": app, "deb": os.path.basename(abs_deb), "alreadyInstalled": False}
            warn = check_known_x11_warning(app) or check_known_x11_warning(os.path.basename(abs_deb))
            if warn:
                out["compatibilityWarning"] = warn
            return out

    if not PKG_NAME_RE.match(target_pkg):
        return {"ok": False, "error": f"Invalid Debian package name: {target_pkg}", "status": 400}

    extras: list[str] = []
    raw_extras = extra_packages if extra_packages is not None else (meta.get("extraPackages") if meta else [])
    for ep in raw_extras or []:
        clean_ep = str(ep).strip()
        if clean_ep and PKG_NAME_RE.match(clean_ep) and clean_ep != target_pkg and clean_ep not in extras:
            extras.append(clean_ep)

    with INSTALL_LOCK:
        already = (meta is not None and is_entry_installed(meta)) or _is_dpkg_installed(target_pkg)
        missing_pkgs = [p for p in [target_pkg, *extras] if not _is_dpkg_installed(p)]
        if already and not missing_pkgs:
            _record_installed_pkg(target_pkg)
            return {"ok": True, "app": app, "pkg": target_pkg, "alreadyInstalled": True}
        for install_target in (missing_pkgs or [target_pkg]):
            res = subprocess.run(
                ["sudo", "/usr/local/sbin/hi0-install-app", install_target],
                capture_output=True,
                text=True,
                timeout=360,
            )
            if res.returncode != 0:
                return {
                    "ok": False,
                    "error": f"Install failed for {install_target} ({res.returncode}): {res.stderr[-500:]}",
                    "status": 500,
                }
            _record_installed_pkg(install_target)
        out: dict = {"ok": True, "app": app, "pkg": target_pkg, "extraPackages": extras, "alreadyInstalled": False}
        warn = check_known_x11_warning(target_pkg) or check_known_x11_warning(app)
        if warn:
            out["compatibilityWarning"] = warn
        return out


def uninstall_app(app_id: str) -> dict:
    """Safely uninstall a Store app: removes program & cache ONLY, never /workspace or user data, with shared-pkg protection."""
    clean_id = (app_id or "").strip()
    if not clean_id:
        return {"ok": False, "error": "Missing app id", "status": 400}
    entries, by_id = _resolve_all_apps()
    meta = by_id.get(clean_id)
    if not meta:
        return {"ok": False, "error": f"Unknown app: {clean_id}", "status": 404}
    if meta.get("preinstalled"):
        return {"ok": False, "error": f"Built-in app {clean_id} cannot be uninstalled", "status": 400}

    with INSTALL_LOCK:
        # Stop running process if tracked
        with PROC_LOCK:
            proc = PROCESSES.pop(clean_id, None)
        if proc is not None and proc.poll() is None:
            try:
                proc.terminate()
                proc.wait(timeout=3.0)
            except Exception:
                pass

        # Remove tarball directory if present under /opt/hi0-apps/opt/<id>
        if meta.get("kind") == "tarball" or os.path.isdir(f"/opt/hi0-apps/opt/{clean_id}"):
            if os.path.exists("/usr/local/sbin/hi0-uninstall-app"):
                subprocess.run(["sudo", "/usr/local/sbin/hi0-uninstall-app", "tarball", clean_id], capture_output=True, timeout=60)
            else:
                shutil.rmtree(f"/opt/hi0-apps/opt/{clean_id}", ignore_errors=True)
        else:
            target_pkg = str(meta.get("pkg") or "").strip()
            if target_pkg and PKG_NAME_RE.match(target_pkg):
                # Shared package reference check across other installed entries
                referenced_elsewhere = any(
                    other.get("id") != clean_id
                    and is_entry_installed(other)
                    and (
                        other.get("pkg") == target_pkg
                        or target_pkg in (other.get("extraPackages") or [])
                    )
                    for other in entries
                )
                if not referenced_elsewhere:
                    if os.path.exists("/usr/local/sbin/hi0-uninstall-app"):
                        subprocess.run(["sudo", "/usr/local/sbin/hi0-uninstall-app", "apt", target_pkg], capture_output=True, timeout=120)
                    manifest = load_apps_manifest()
                    manifest["installedPackages"] = [p for p in manifest["installedPackages"] if p != target_pkg]
                    save_apps_manifest(manifest)

        # Clear ONLY app-specific cache under ~/.cache/<clean_id>, NEVER /workspace or user data
        cache_dir = os.path.join("/home/guiuser/.cache", clean_id)
        if os.path.isdir(cache_dir):
            shutil.rmtree(cache_dir, ignore_errors=True)

    payload = status_payload()
    return {"ok": True, "uninstalled": clean_id, "apps": payload["apps"]}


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
            with open(status_path, "r", encoding="utf-8", errors="ignore") as sf:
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
            with open(os.path.join(proc_root, pid_str, "comm"), "r", encoding="utf-8", errors="ignore") as cf:
                comm_val = cf.read().rstrip("\r\n")
        except OSError:
            comm_val = name_from_status
        if not comm_val:
            comm_val = name_from_status
        if comm_val:
            found.setdefault(comm_val[:15], int(pid_str))
    return found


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
    if meta.get("kind") == "cli":
        return False, None
    bin_name = str(meta.get("bin") or meta.get("exec") or "")
    # For shared launchers (e.g. libreoffice --writer/--calc/--impress), rely on PROCESSES tracking or Wayland window matching
    if os.path.basename(bin_name) in ("libreoffice", "soffice") and meta.get("launchArgs"):
        return False, None
    comm = os.path.basename(bin_name)[:15]
    if not comm:
        return False, None
    comms_map = running_comms if running_comms is not None else _scan_running_gui_comms()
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
            with open("/proc/meminfo", "r", encoding="utf-8", errors="ignore") as f:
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
        target = WORKSPACE_DIR if os.path.exists(WORKSPACE_DIR) else "/"
        usage = shutil.disk_usage(target)
        disk_total_gb = round(usage.total / (1024 ** 3), 1)
        disk_free_gb = round(usage.free / (1024 ** 3), 1)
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
PY_PKG_SPEC_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._\-\[\],>=<!~]{0,120}$")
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


from hi0_guest.theme_sync import (
    _apply_chromium_color_scheme_to_target,
    _copy_theme_asset,
    _discover_foot_ptys,
    _foot_supports_sigusr_theme_switch,
    _parse_foot_osc_palette,
    _patch_siyuan_native_frame,
    _resolve_theme_asset,
    _sync_app_themes_and_profiles,
    _sync_chromium_color_scheme,
    _sync_chromium_color_scheme_async,
    _sync_foot_ptys_osc,
    _sync_obsidian_config,
    _sync_siyuan_config,
    _update_gtk_ini_dark,
    apply_theme,
)


def _discover_python_venvs() -> list[dict]:
    candidates = [
        ("workspace (.venv)", os.path.join(WORKSPACE_DIR, ".venv")),
        ("workspace (venv)", os.path.join(WORKSPACE_DIR, "venv")),
        ("hi0-venv", "/home/guiuser/.local/share/hi0-venv"),
        ("opt-hi0-venv", "/opt/hi0-venv"),
    ]
    found: list[dict] = []
    for name, path in candidates:
        py_bin = os.path.join(path, "bin", "python3")
        if not os.path.isfile(py_bin):
            py_bin = os.path.join(path, "bin", "python")
        if os.path.isfile(py_bin):
            found.append({"name": name, "path": path, "python": py_bin})
    return found


def _collect_venv_packages(py_bin: str, source_label: str) -> list[dict]:
    script = (
        "import importlib.metadata, json\n"
        "items=[]\n"
        "for d in importlib.metadata.distributions():\n"
        "    name=d.metadata.get('Name') or getattr(d,'name',None)\n"
        "    if name:\n"
        "        items.append({'name':name,'version':d.version,'summary':(d.metadata.get('Summary') or '')[:120]})\n"
        "print(json.dumps(items))\n"
    )
    try:
        proc = subprocess.run([py_bin, "-c", script], capture_output=True, text=True, timeout=4.0)
        if proc.returncode == 0 and proc.stdout.strip():
            raw = json.loads(proc.stdout)
            if isinstance(raw, list):
                return [{**item, "source": source_label} for item in raw if isinstance(item, dict)]
    except Exception:
        pass
    return []


def inspect_environment() -> dict:
    """Return a rich live inventory of Python libraries, CLI tools, listening services, and system packages."""
    by_pkg: dict[str, dict] = {}
    try:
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
    except Exception:
        pass

    venvs = _discover_python_venvs()
    for v in venvs:
        for item in _collect_venv_packages(v["python"], v["name"]):
            key = str(item.get("name", "")).lower()
            if key:
                by_pkg[key] = item

    python_packages = sorted(by_pkg.values(), key=lambda x: str(x.get("name", "")).lower())

    cli_tools: list[dict] = []
    for tool_name, version_args in CURATED_CLI_TOOLS:
        resolved = shutil.which(tool_name)
        ver = ""
        if resolved:
            try:
                proc = subprocess.run(
                    [resolved, *version_args],
                    capture_output=True,
                    text=True,
                    timeout=1.5,
                )
                first_line = (proc.stdout or proc.stderr or "").strip().splitlines()
                if first_line:
                    ver = first_line[0].strip()[:80]
            except Exception:
                ver = ""
        cli_tools.append(
            {
                "name": tool_name,
                "installed": bool(resolved),
                "path": resolved or "",
                "version": ver,
            }
        )

    services: list[dict] = []
    if shutil.which("ss"):
        try:
            proc = subprocess.run(["ss", "-tlnp"], capture_output=True, text=True, timeout=2.0)
            if proc.returncode == 0:
                for line in proc.stdout.splitlines()[1:25]:
                    parts = line.split(None, 5)
                    if len(parts) >= 4:
                        local_addr = parts[3]
                        port = local_addr.rsplit(":", 1)[-1] if ":" in local_addr else ""
                        proc_info = parts[5] if len(parts) >= 6 else ""
                        m = re.search(r'"([^"]+)"', proc_info)
                        services.append(
                            {
                                "address": local_addr,
                                "port": port,
                                "process": m.group(1) if m else proc_info[:40],
                            }
                        )
        except Exception:
            pass

    apt_count = 0
    if shutil.which("dpkg-query"):
        try:
            proc = subprocess.run(
                ["dpkg-query", "-f", ".\n", "-W"],
                capture_output=True,
                text=True,
                timeout=3.0,
            )
            if proc.returncode == 0:
                apt_count = proc.stdout.count("\n")
        except Exception:
            pass

    return {
        "ok": True,
        "theme": CURRENT_THEME,
        "resources": read_resource_profile(),
        "python": {
            "executable": sys.executable,
            "version": sys.version.split()[0],
            "pipAvailable": bool(shutil.which("pip3") or shutil.which("pip") or shutil.which("uv")),
            "uvAvailable": bool(shutil.which("uv")),
            "venvs": venvs,
            "packages": python_packages,
        },
        "cliTools": cli_tools,
        "services": services,
        "systemPackageCount": apt_count,
    }


def manage_python_packages(action: str, packages: list[str]) -> dict:
    """Install or uninstall Python packages cleanly inside the isolated container."""
    clean_specs: list[str] = []
    for raw in packages:
        spec = str(raw).strip()
        if not spec:
            continue
        if not PY_PKG_SPEC_RE.match(spec):
            return {"ok": False, "error": f"Invalid Python package specifier: {spec}"}
        clean_specs.append(spec)
    if not clean_specs:
        return {"ok": False, "error": "Provide at least one Python package name"}

    uv_bin = shutil.which("uv")
    pip_bin = shutil.which("pip3") or shutil.which("pip")
    venv_dir = "/home/guiuser/.local/share/hi0-venv"
    venv_pip = os.path.join(venv_dir, "bin", "pip")

    cmd: list[str]
    if action == "install":
        if uv_bin:
            cmd = [uv_bin, "pip", "install", "--system", "--break-system-packages", *clean_specs]
        elif pip_bin:
            cmd = [pip_bin, "install", "--break-system-packages", *clean_specs]
        else:
            if not os.path.isfile(venv_pip):
                os.makedirs(os.path.dirname(venv_dir), exist_ok=True)
                subprocess.run([sys.executable, "-m", "venv", venv_dir], capture_output=True, text=True, timeout=30.0)
            if not os.path.isfile(venv_pip):
                return {"ok": False, "error": "Neither uv nor pip is installed in this container"}
            cmd = [venv_pip, "install", *clean_specs]
    elif action == "uninstall":
        if uv_bin:
            cmd = [uv_bin, "pip", "uninstall", "--system", "--break-system-packages", *clean_specs]
        elif pip_bin:
            cmd = [pip_bin, "uninstall", "-y", "--break-system-packages", *clean_specs]
        elif os.path.isfile(venv_pip):
            cmd = [venv_pip, "uninstall", "-y", *clean_specs]
        else:
            return {"ok": False, "error": "Neither uv nor pip is installed in this container"}
    else:
        return {"ok": False, "error": f"Unsupported action: {action}"}

    try:
        proc = subprocess.run(cmd, capture_output=True, text=True, timeout=180.0)
    except subprocess.TimeoutExpired:
        return {"ok": False, "error": "Python package operation timed out (180s)"}
    except Exception as err:
        return {"ok": False, "error": str(err)}

    output = ((proc.stdout or "") + "\n" + (proc.stderr or "")).strip()[-4000:]
    if proc.returncode != 0:
        return {"ok": False, "error": output or f"Command failed with exit code {proc.returncode}"}
    return {
        "ok": True,
        "action": action,
        "packages": clean_specs,
        "output": output,
        "env": inspect_environment(),
    }


def status_payload() -> dict:
    reap_retired_procs()
    entries, by_id = _resolve_all_apps()
    use_shared_scan = is_running is _DEFAULT_IS_RUNNING_FN
    shared_comms = _scan_running_gui_comms() if use_shared_scan else None
    if use_shared_scan:
        chromium_running, _ = is_running("chromium", meta=by_id.get("chromium"), running_comms=shared_comms)
    else:
        chromium_running, _ = is_running("chromium", meta=by_id.get("chromium"))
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
            "kind": str(meta.get("kind") or "catalog"),
            "category": str(meta.get("category") or "other"),
            "description": str(meta.get("description") or ""),
            "installed": is_entry_installed(meta),
            "preinstalled": bool(meta.get("preinstalled", False)),
            "running": running,
            "pid": pid,
            "pinnedInDock": bool(meta.get("pinnedInDock", False)),
        }
        if meta.get("url"):
            item["url"] = str(meta["url"])
        if isinstance(meta.get("wmAppIds"), list) and meta["wmAppIds"]:
            item["wmAppIds"] = [str(w) for w in meta["wmAppIds"] if isinstance(w, str) and w]
        if isinstance(meta.get("installedSizeMB"), (int, float)):
            item["installedSizeMB"] = int(meta["installedSizeMB"])
        apps.append(item)

    fw = read_firewall_status()
    recent_issues = get_recent_launch_issues()
    out: dict = {
        "ok": True,
        "waylandReady": os.path.exists(WAYLAND_SOCKET),
        "cdpReady": chromium_running and CDP_CLIENT is not None and not CDP_CLIENT._closed,
        "firewallActive": fw["firewallActive"],
        "blockedCidrs": fw["blockedCidrs"],
        "theme": CURRENT_THEME,
        "resources": read_resource_profile(),
        "gpu": read_gpu_status(),
        "apps": apps,
    }
    if recent_issues:
        out["recentLaunchIssues"] = recent_issues
    if fw.get("firewallError"):
        out["firewallError"] = fw["firewallError"]
    return out


def set_clipboard(text: str) -> dict:
    env = _gui_env()
    reap_retired_procs()
    try:
        proc = subprocess.Popen(
            ["wl-copy"],
            stdin=subprocess.PIPE,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            env=env,
            start_new_session=True,
        )
        assert proc.stdin is not None
        proc.stdin.write(text.encode("utf-8"))
        proc.stdin.close()
        with PROC_LOCK:
            RETIRED_PROCS.append(proc)
        return {"ok": True, "bytes": len(text.encode("utf-8"))}
    except Exception as err:
        return {"ok": False, "error": str(err)}


from hi0_guest.atspi_bridge import (
    AtspiBridge,
    _ATSPI_ALIAS_GROUPS,
    _ATSPI_REVERSE_DNS_TLDS,
    _atspi_app_matches,
    _atspi_candidate_tokens,
    _atspi_title_matches,
    _normalize_atspi_title,
    _normalize_atspi_token,
    _strip_atspi_suffixes,
)
from hi0_guest.dev_ports import (
    DEV_TUNNEL_IDLE_TIMEOUT_SEC,
    PROC_NET_TCP_PATHS,
    _DEV_PORT_RESERVED,
    _is_allowed_dev_port,
    _is_loopback_ip,
    _is_same_host_ip,
    _lookup_loopback_peer_uid,
    _map_inodes_to_processes,
    _parse_proc_net_listen_inodes,
    _relay_bidirectional_sockets,
    _resolve_blocked_local_uids,
    _slugify_dev_alias,
    discover_dev_ports,
)

ATSPI_BRIDGE = AtspiBridge()

_LOCAL_GUI_STATIC_PATHS = frozenset(
    {
        "/apps/canvas",
        "/apps/canvas/",
        "/apps/draw-guess",
        "/apps/draw-guess/",
        "/apps/canvas/icon.svg",
        "/apps/draw-guess/icon.svg",
        "/apps/canvas/config",
        "/apps/draw-guess/agents",
        "/sdk/hi0-app.css",
    }
)


class Handler(BaseHTTPRequestHandler):
    def log_message(self, format: str, *args) -> None:
        return

    def _reject_forbidden(self, message: str, *, is_connect: bool = False) -> None:
        if is_connect:
            self.send_error(403, message)
            self.close_connection = True
        else:
            self._send_json(403, {"ok": False, "error": message})

    def _authorize_request(self, *, is_connect: bool = False) -> bool:
        try:
            peer_ip = str(self.client_address[0])
            peer_port = int(self.client_address[1])
            sock_name = self.connection.getsockname()
            local_ip = str(sock_name[0])
            local_port = int(sock_name[1])
        except Exception:
            peer_ip, peer_port, local_ip, local_port = "", 0, "", LAUNCHER_PORT

        blocked_uids = _resolve_blocked_local_uids()
        peer_uid: int | None = None
        if peer_ip and peer_port > 0:
            peer_uid = _lookup_loopback_peer_uid(peer_ip, peer_port, local_ip, local_port)
            if peer_uid is not None and peer_uid in blocked_uids:
                self._reject_forbidden("Forbidden: local unprivileged UID blocked", is_connect=is_connect)
                return False

        expected_token = (os.environ.get("HI0_LAUNCHER_TOKEN") or "").strip()
        provided_token = (self.headers.get("X-Hi0-Launcher-Token") or "").strip()
        token_valid = (
            bool(expected_token)
            and bool(provided_token)
            and hmac.compare_digest(provided_token, expected_token)
        )

        if token_valid:
            return True

        # Allow in-container guiuser (strictly verified non-zero, non-blocked UID on loopback)
        # to fetch read-only static UI assets for container Chromium (/apps/canvas, /browser/t/*, /sdk/*).
        req_path = urllib.parse.urlsplit(getattr(self, "path", "") or "").path
        is_local_gui_asset = (
            not is_connect
            and getattr(self, "command", "") == "GET"
            and (req_path in _LOCAL_GUI_STATIC_PATHS or req_path.startswith("/browser/t/"))
        )
        if (
            is_local_gui_asset
            and _is_loopback_ip(peer_ip)
            and peer_uid is not None
            and peer_uid != 0
            and peer_uid not in blocked_uids
        ):
            return True

        if expected_token:
            self._reject_forbidden("Forbidden: missing or invalid X-Hi0-Launcher-Token", is_connect=is_connect)
            return False

        # Fail closed when HI0_LAUNCHER_TOKEN is not set and a local/loopback peer UID cannot be verified
        # or resolves to uid=0 (e.g. TCP_TIME_WAIT / /proc/net/tcp miss).
        if not peer_ip or (_is_same_host_ip(peer_ip, local_ip) and peer_uid in (None, 0)):
            self._reject_forbidden(
                "Forbidden: unverified loopback peer UID without X-Hi0-Launcher-Token",
                is_connect=is_connect,
            )
            return False

        return True

    def _send_json(self, status: int, body: dict) -> None:
        raw = json.dumps(body).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

    def _read_json_body(self, allow_empty: bool = False) -> tuple[dict | None, str | None]:
        length = int(self.headers.get("Content-Length", "0") or "0")
        if length <= 0:
            return ({} if allow_empty else {}), None
        raw = self.rfile.read(length)
        try:
            body = json.loads(raw.decode("utf-8"))
        except Exception:
            return None, "Invalid JSON"
        if not isinstance(body, dict):
            return None, "JSON body must be an object"
        return body, None

    def do_GET(self) -> None:
        if not self._authorize_request():
            return
        path = urllib.parse.urlsplit(self.path).path
        if path == "/dev/ports":
            try:
                self._send_json(200, {"ok": True, "ports": discover_dev_ports()})
            except Exception as err:
                self._send_json(500, {"ok": False, "error": str(err), "ports": []})
            return
        if path in ("/apps/canvas", "/apps/canvas/", "/apps/draw-guess", "/apps/draw-guess/"):
            html_path = _resolve_canvas_html_path()
            if not html_path:
                self._send_json(404, {"ok": False, "error": "canvas.html not found"})
                return
            try:
                with open(html_path, "rb") as f:
                    raw = f.read()
                self.send_response(200)
                self.send_header("Content-Type", "text/html; charset=utf-8")
                self.send_header("Cache-Control", "no-store")
                self.send_header("Content-Length", str(len(raw)))
                self.end_headers()
                self.wfile.write(raw)
            except OSError as err:
                self._send_json(500, {"ok": False, "error": str(err)})
            return
        if path in ("/apps/canvas/icon.svg", "/apps/draw-guess/icon.svg"):
            raw = CANVAS_ICON_SVG.encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "image/svg+xml; charset=utf-8")
            self.send_header("Cache-Control", "public, max-age=3600")
            self.send_header("Content-Length", str(len(raw)))
            self.end_headers()
            self.wfile.write(raw)
            return
        if path in ("/apps/canvas/config", "/apps/draw-guess/agents"):
            hi0_dir = os.path.join(WORKSPACE_DIR, ".hi0")
            locale_path = os.path.join(hi0_dir, "locale.json")
            language = None
            try:
                if (
                    not os.path.islink(WORKSPACE_DIR)
                    and not os.path.islink(hi0_dir)
                    and not os.path.islink(locale_path)
                    and os.path.isfile(locale_path)
                ):
                    with open(locale_path, "r", encoding="utf-8") as f:
                        loc_loaded = json.load(f)
                    if isinstance(loc_loaded, dict) and isinstance(loc_loaded.get("language"), str) and loc_loaded["language"].strip():
                        raw_lang = loc_loaded["language"].strip().lower().replace("_", "-")
                        language = "zh-Hans" if raw_lang.startswith("zh") else "en"
            except Exception:
                pass
            self._send_json(
                200,
                {
                    "ok": True,
                    "language": language,
                    "agents": [],
                    "session": {"active": True, "startedBy": None},
                },
            )
            return
        if path == "/sdk/hi0-app.css":
            css_path = _resolve_theme_asset("hi0-app.css")
            if not css_path:
                self._send_json(404, {"ok": False, "error": "hi0-app.css not found"})
                return
            try:
                with open(css_path, "rb") as f:
                    raw = f.read()
                self.send_response(200)
                self.send_header("Content-Type", "text/css; charset=utf-8")
                self.send_header("Cache-Control", "no-store")
                self.send_header("Content-Length", str(len(raw)))
                self.end_headers()
                self.wfile.write(raw)
            except OSError as err:
                self._send_json(500, {"ok": False, "error": str(err)})
            return
        if path.startswith("/browser/t/"):
            tab_id = path[len("/browser/t/") :].strip("/")
            qs = urllib.parse.parse_qs(urllib.parse.urlsplit(self.path).query)
            to_url = (qs.get("to") or [""])[0].strip()
            # Prevent HTTP response splitting (CRLF injection) and unsafe schemes
            if (
                to_url
                and not any(ch in to_url for ch in ("\r", "\n", "\x00"))
                and not any(ord(ch) < 32 or ord(ch) == 127 for ch in to_url)
                and to_url.startswith(("http://", "https://"))
            ):
                parsed_to = urllib.parse.urlsplit(to_url)
                if parsed_to.scheme in ("http", "https") and parsed_to.netloc:
                    self.send_response(302)
                    self.send_header("Location", to_url)
                    self.send_header("Cache-Control", "no-store")
                    self.end_headers()
                    return
            raw = _render_browser_newtab_html(tab_id or "t0").encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.send_header("X-Content-Type-Options", "nosniff")
            self.send_header("Cache-Control", "no-store")
            self.send_header("Content-Length", str(len(raw)))
            self.end_headers()
            self.wfile.write(raw)
            return
        if path == "/browser/tabs":
            try:
                self._send_json(200, list_browser_tabs())
            except Exception as err:
                self._send_json(500, {"ok": False, "error": str(err), "tabs": []})
            return
        if path == "/health":
            self._send_json(200, status_payload())
            return
        if path == "/launch/issues":
            qs = urllib.parse.parse_qs(urllib.parse.urlsplit(self.path).query)
            req_app = (qs.get("app") or [""])[0].strip() or None
            self._send_json(200, {"ok": True, "issues": get_recent_launch_issues(req_app)})
            return
        if path == "/env":
            try:
                self._send_json(200, inspect_environment())
            except Exception as err:
                self._send_json(500, {"ok": False, "error": str(err)})
            return
        if path == "/capabilities":
            try:
                self._send_json(200, inspect_capabilities())
            except Exception as err:
                self._send_json(500, {"ok": False, "error": str(err)})
            return
        if path == "/cdp/targets":
            qs = urllib.parse.parse_qs(urllib.parse.urlsplit(self.path).query)
            raw_port = (qs.get("port") or [""])[0].strip()
            if raw_port:
                try:
                    cdp_port = _validate_cdp_port(raw_port)
                except ValueError as err:
                    self._send_json(400, {"ok": False, "error": str(err), "targets": []})
                    return
                try:
                    targets = CDP_PORT_PROXY.get_targets(cdp_port)
                    self._send_json(200, {"ok": True, "targets": targets})
                except Exception as err:
                    self._send_json(502, {"ok": False, "error": str(err), "targets": []})
                return
            if CDP_CLIENT is None or CDP_CLIENT._closed:
                self._send_json(503, {"ok": False, "error": "Chromium CDP pipe unavailable", "targets": []})
                return
            try:
                targets = CDP_CLIENT.get_targets()
                live_pages = [t for t in targets if t.get("type") == "page"]
                tab_by_tid: dict[str, dict] = {}
                with BROWSER_TABS_LOCK:
                    _reconcile_browser_tabs_locked(live_pages)
                    for tab in BROWSER_TABS:
                        tid = str(tab.get("targetId") or "")
                        if tid:
                            tab_by_tid[tid] = tab
                enriched: list[dict] = []
                canvas_url_prefix = f"http://127.0.0.1:{LAUNCHER_PORT}/apps/canvas"
                for t in targets:
                    item = dict(t)
                    tid = str(item.get("targetId") or "")
                    tab = tab_by_tid.get(tid)
                    if tab:
                        if tab.get("id"):
                            item["tabId"] = tab["id"]
                        if tab.get("appId"):
                            item["appId"] = tab["appId"]
                    elif str(item.get("url") or "").startswith(canvas_url_prefix):
                        item["appId"] = "chrome-127.0.0.1__apps_canvas-Default"
                    enriched.append(item)
                self._send_json(200, {"ok": True, "targets": enriched})
            except Exception as err:
                self._send_json(502, {"ok": False, "error": str(err), "targets": []})
            return
        if path == "/atspi/apps":
            try:
                apps = ATSPI_BRIDGE.list_apps()
                self._send_json(200, {"ok": True, "apps": apps})
            except Exception as err:
                self._send_json(502, {"ok": False, "error": str(err), "apps": []})
            return
        if path == "/clipboard":
            try:
                env = _gui_env()
                proc = subprocess.run(
                    ["wl-paste", "--no-newline"],
                    env=env,
                    capture_output=True,
                    text=True,
                    timeout=2.5,
                )
                text = proc.stdout if proc.returncode == 0 else ""
                self._send_json(200, {"ok": True, "text": text})
            except Exception as err:
                self._send_json(200, {"ok": True, "text": "", "note": str(err)})
            return
        if path == "/system/status":
            try:
                uptime_sec = 0.0
                try:
                    with open("/proc/uptime", "r", encoding="utf-8") as f:
                        uptime_sec = float(f.read().split()[0])
                except Exception:
                    pass
                mem_total_mb = 0
                mem_avail_mb = 0
                try:
                    with open("/proc/meminfo", "r", encoding="utf-8") as f:
                        for line in f:
                            if line.startswith("MemTotal:"):
                                mem_total_mb = int(line.split()[1]) // 1024
                            elif line.startswith("MemAvailable:"):
                                mem_avail_mb = int(line.split()[1]) // 1024
                except Exception:
                    pass
                load_avg = list(os.getloadavg()) if hasattr(os, "getloadavg") else []
                ws_usage = shutil.disk_usage(WORKSPACE_DIR) if os.path.isdir(WORKSPACE_DIR) else None
                ps_proc = subprocess.run(
                    ["ps", "-eo", "pid,user,pcpu,pmem,comm", "--sort=-pcpu"],
                    capture_output=True,
                    text=True,
                    timeout=2.5,
                )
                processes = []
                if ps_proc.returncode == 0:
                    for raw_line in ps_proc.stdout.splitlines()[1:21]:
                        parts = raw_line.split(None, 4)
                        if len(parts) == 5:
                            processes.append(
                                {
                                    "pid": int(parts[0]),
                                    "user": parts[1],
                                    "cpu": parts[2],
                                    "mem": parts[3],
                                    "command": parts[4],
                                }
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
            except Exception as err:
                self._send_json(500, {"ok": False, "error": str(err)})
            return
        self._send_json(404, {"ok": False, "error": "Not found"})

    def do_POST(self) -> None:
        if not self._authorize_request():
            return
        path = urllib.parse.urlsplit(self.path).path
        body, err = self._read_json_body()
        if err is not None or body is None:
            self._send_json(400, {"ok": False, "error": err or "Invalid JSON"})
            return

        if path == "/launch":
            app = str(body.get("app", ""))
            try:
                res = launch_app(app, body.get("args"))
                self._send_json(200 if res.get("ok") else 400, res)
            except ValueError as exc:
                self._send_json(400, {"ok": False, "error": str(exc)})
            except Exception as exc:
                self._send_json(500, {"ok": False, "error": str(exc)})
            return
        if path in ("/vault/git-credential", "/vault/git-credential/reply"):
            self._send_json(
                410,
                {"ok": False, "found": False, "error": "Vault credential helper is disabled (zero-custody policy)."},
            )
            return
        if path == "/install":
            raw_pkgs = body.get("packages")
            if isinstance(raw_pkgs, list) and len(raw_pkgs) > 0:
                res = install_apt_packages([str(p) for p in raw_pkgs])
                err_status = int(res.pop("status", 500)) if not res.get("ok") else 200
                self._send_json(200 if res.get("ok") else err_status, res)
                return
            app = str(body.get("app", ""))
            pkg = body.get("pkg")
            raw_extras = body.get("extraPackages")
            extra_pkgs = [str(p) for p in raw_extras if isinstance(p, str)] if isinstance(raw_extras, list) else None
            kind = str(body.get("kind")) if isinstance(body.get("kind"), str) else None
            artifact_url = str(body.get("artifactUrl")) if isinstance(body.get("artifactUrl"), str) else None
            artifact_sha256 = str(body.get("artifactSha256")) if isinstance(body.get("artifactSha256"), str) else None
            res = install_app(
                app,
                str(pkg) if isinstance(pkg, str) else None,
                extra_packages=extra_pkgs,
                kind=kind,
                artifact_url=artifact_url,
                artifact_sha256=artifact_sha256,
            )
            err_status = int(res.pop("status", 500)) if not res.get("ok") else 200
            self._send_json(200 if res.get("ok") else err_status, res)
            return
        if path == "/uninstall":
            app = str(body.get("app") or body.get("id") or "")
            res = uninstall_app(app)
            err_status = int(res.pop("status", 400)) if not res.get("ok") else 200
            self._send_json(200 if res.get("ok") else err_status, res)
            return
        if path == "/browser/tabs/new":
            raw_url = body.get("url")
            res = create_browser_tab(str(raw_url) if isinstance(raw_url, str) else None)
            self._send_json(200 if res.get("ok") else 400, res)
            return
        if path == "/browser/tabs/activate":
            tab_id = str(body.get("id", "")).strip()
            if not tab_id:
                self._send_json(400, {"ok": False, "error": "Missing tab id"})
                return
            res = activate_browser_tab(tab_id)
            self._send_json(200 if res.get("ok") else 400, res)
            return
        if path == "/browser/close-all":
            res = close_all_browser_tabs()
            self._send_json(200 if res.get("ok") else 400, res)
            return
        if path == "/browser/tabs/close":
            tab_id = str(body.get("id", "")).strip()
            if not tab_id:
                self._send_json(400, {"ok": False, "error": "Missing tab id"})
                return
            res = close_browser_tab(tab_id)
            self._send_json(200 if res.get("ok") else 400, res)
            return
        if path == "/browser/tabs/navigate":
            tab_id = str(body.get("id", "")).strip()
            raw_url = str(body.get("url", "")).strip()
            if not tab_id or not raw_url:
                self._send_json(400, {"ok": False, "error": "Missing id or url"})
                return
            res = navigate_browser_tab(tab_id, raw_url)
            self._send_json(200 if res.get("ok") else 400, res)
            return
        if path == "/browser/tabs/history":
            tab_id = str(body.get("id", "")).strip()
            action = str(body.get("action", "")).strip()
            if not tab_id or action not in ("back", "forward", "reload"):
                self._send_json(400, {"ok": False, "error": "Missing id or invalid action"})
                return
            res = history_browser_tab(tab_id, action)
            self._send_json(200 if res.get("ok") else 400, res)
            return
        if path == "/cdp/command":
            method = str(body.get("method", ""))
            if not method:
                self._send_json(400, {"ok": False, "error": "Missing CDP method"})
                return
            params = body.get("params")
            if params is not None and not isinstance(params, dict):
                self._send_json(400, {"ok": False, "error": "CDP params must be an object"})
                return
            target_id = body.get("targetId")
            tid_str = str(target_id) if isinstance(target_id, str) and target_id else None
            raw_cdp_port = body.get("cdpPort")
            if raw_cdp_port is not None:
                try:
                    cdp_port = _validate_cdp_port(raw_cdp_port)
                except ValueError as err:
                    self._send_json(400, {"ok": False, "error": str(err)})
                    return
                try:
                    out = CDP_PORT_PROXY.call(cdp_port, method, params, tid_str)
                    self._send_json(200, {"ok": True, **out})
                except TimeoutError as err:
                    self._send_json(504, {"ok": False, "error": str(err)})
                except Exception as err:
                    self._send_json(502, {"ok": False, "error": str(err)})
                return
            if CDP_CLIENT is None or CDP_CLIENT._closed:
                self._send_json(503, {"ok": False, "error": "Chromium CDP pipe unavailable"})
                return
            try:
                out = CDP_CLIENT.call(method, params, tid_str)
                self._send_json(200, {"ok": True, **out})
            except TimeoutError as err:
                self._send_json(504, {"ok": False, "error": str(err)})
            except Exception as err:
                self._send_json(502, {"ok": False, "error": str(err)})
            return
        if path == "/cdp/batch":
            raw_commands = body.get("commands")
            if not isinstance(raw_commands, list) or not raw_commands:
                self._send_json(400, {"ok": False, "error": "commands must be a non-empty list"})
                return
            if len(raw_commands) > MAX_CDP_BATCH_COMMANDS:
                self._send_json(
                    400,
                    {"ok": False, "error": f"commands exceeds max {MAX_CDP_BATCH_COMMANDS} items"},
                )
                return
            commands: list[tuple[str, dict | None]] = []
            for item in raw_commands:
                if not isinstance(item, dict):
                    self._send_json(400, {"ok": False, "error": "each batch item must be an object"})
                    return
                m = str(item.get("method", "")).strip()
                if not m:
                    self._send_json(400, {"ok": False, "error": "each batch item requires method"})
                    return
                p = item.get("params")
                if p is not None and not isinstance(p, dict):
                    self._send_json(400, {"ok": False, "error": "batch item params must be an object"})
                    return
                commands.append((m, p))
            target_id = body.get("targetId")
            tid_str = str(target_id) if isinstance(target_id, str) and target_id else None
            raw_cdp_port = body.get("cdpPort")
            if raw_cdp_port is not None:
                try:
                    cdp_port = _validate_cdp_port(raw_cdp_port)
                except ValueError as err:
                    self._send_json(400, {"ok": False, "error": str(err)})
                    return
                try:
                    out = CDP_PORT_PROXY.call_batch(cdp_port, commands, tid_str)
                    self._send_json(200, {"ok": True, **out})
                except TimeoutError as err:
                    self._send_json(504, {"ok": False, "error": str(err)})
                except Exception as err:
                    self._send_json(502, {"ok": False, "error": str(err)})
                return
            if CDP_CLIENT is None or CDP_CLIENT._closed:
                self._send_json(503, {"ok": False, "error": "Chromium CDP pipe unavailable"})
                return
            try:
                out = CDP_CLIENT.call_batch(commands, tid_str)
                self._send_json(200, {"ok": True, **out})
            except TimeoutError as err:
                self._send_json(504, {"ok": False, "error": str(err)})
            except Exception as err:
                self._send_json(502, {"ok": False, "error": str(err)})
            return
        if path == "/atspi/observe":
            try:
                app_name = body.get("app")
                win_title = body.get("windowTitle")
                max_nodes = int(body.get("maxNodes") or 80)
                raw_pid = body.get("pid")
                pid_val = (
                    raw_pid
                    if isinstance(raw_pid, int) and not isinstance(raw_pid, bool) and raw_pid > 0
                    else None
                )
                raw_query = body.get("query")
                query_val = str(raw_query) if isinstance(raw_query, str) and raw_query.strip() else None
                include_offscreen = bool(body.get("includeOffscreen", False))
                out = ATSPI_BRIDGE.observe(
                    str(app_name) if isinstance(app_name, str) and app_name else None,
                    str(win_title) if isinstance(win_title, str) and win_title else None,
                    max_nodes,
                    pid=pid_val,
                    query=query_val,
                    include_offscreen=include_offscreen,
                )
                self._send_json(200, {"ok": True, **out})
            except Exception as err:
                self._send_json(502, {"ok": False, "error": str(err)})
            return
        if path == "/atspi/act":
            node_path = body.get("path")
            action = str(body.get("action") or "click")
            text = body.get("text")
            raw_expected_role = body.get("expectedRole")
            raw_expected_name = body.get("expectedName")
            expected_role = str(raw_expected_role) if isinstance(raw_expected_role, str) and raw_expected_role.strip() else None
            expected_name = str(raw_expected_name) if isinstance(raw_expected_name, str) and raw_expected_name.strip() else None
            if not isinstance(node_path, list) or not all(isinstance(x, int) for x in node_path):
                self._send_json(400, {"ok": False, "error": "Missing integer path array"})
                return
            try:
                out = ATSPI_BRIDGE.act(
                    node_path,
                    action,
                    str(text) if text is not None else None,
                    expected_role=expected_role,
                    expected_name=expected_name,
                )
                self._send_json(200, out)
            except Exception as err:
                self._send_json(502, {"ok": False, "error": str(err)})
            return
        if path == "/clipboard":
            text = body.get("text")
            if not isinstance(text, str):
                self._send_json(400, {"ok": False, "error": "Missing text string"})
                return
            res = set_clipboard(text)
            self._send_json(200 if res.get("ok") else 500, res)
            return
        if path == "/theme":
            mode = str(body.get("theme") or "dark")
            res = apply_theme(mode)
            self._send_json(200 if res.get("ok") else 500, res)
            return
        if path == "/env/python/install":
            raw_pkgs = body.get("packages")
            if isinstance(raw_pkgs, str):
                pkgs = [p for p in re.split(r"[\s,]+", raw_pkgs) if p]
            elif isinstance(raw_pkgs, list):
                pkgs = [str(p) for p in raw_pkgs]
            else:
                self._send_json(400, {"ok": False, "error": "Missing packages array or string"})
                return
            res = manage_python_packages("install", pkgs)
            self._send_json(200 if res.get("ok") else 400, res)
            return
        if path == "/env/python/uninstall":
            raw_pkg = body.get("package") or body.get("packages")
            if isinstance(raw_pkg, str):
                pkgs = [raw_pkg]
            elif isinstance(raw_pkg, list):
                pkgs = [str(p) for p in raw_pkg]
            else:
                self._send_json(400, {"ok": False, "error": "Missing package name"})
                return
            res = manage_python_packages("uninstall", pkgs)
            self._send_json(200 if res.get("ok") else 400, res)
            return
        if path == "/capabilities/install":
            raw_ids = body.get("ids")
            raw_id = body.get("id")
            ids: list[str] = []
            if isinstance(raw_id, str) and raw_id.strip():
                ids.append(raw_id.strip())
            if isinstance(raw_ids, list):
                ids.extend(str(x).strip() for x in raw_ids if str(x).strip())
            if not ids:
                self._send_json(400, {"ok": False, "error": "Missing capability id or ids"})
                return
            res = install_capabilities(ids)
            self._send_json(200 if res.get("ok") else 400, res)
            return
        if path == "/capabilities/uninstall":
            pack_id = str(body.get("id") or "").strip()
            if not pack_id:
                self._send_json(400, {"ok": False, "error": "Missing capability id"})
                return
            res = uninstall_capability(pack_id)
            self._send_json(200 if res.get("ok") else 400, res)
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
            raw_port = raw_target[len("/dev/tunnel/") :].split("/", 1)[0].split("?", 1)[0].strip()
            if raw_port.isdigit():
                port_num = int(raw_port)
        elif ":" in raw_target:
            host_part, _, port_part = raw_target.rpartition(":")
            if host_part in ("127.0.0.1", "localhost", "[::1]") and port_part.isdigit():
                port_num = int(port_part)

        if port_num is None or not _is_allowed_dev_port(port_num):
            self.send_error(403, "Forbidden tunnel target")
            return

        upstream: socket.socket | None = None
        try:
            upstream = socket.create_connection(("127.0.0.1", port_num), timeout=5.0)
            upstream.settimeout(None)
        except OSError as err:
            self.send_error(502, f"Cannot reach guest port {port_num}: {err}")
            return

        client_sock = self.connection
        try:
            client_sock.sendall(b"HTTP/1.1 200 Connection Established\r\n\r\n")
            client_sock.settimeout(None)
            _relay_bidirectional_sockets(client_sock, upstream)
        except Exception:
            pass
        finally:
            try:
                upstream.close()
            except Exception:
                pass
            self.close_connection = True

    def do_DELETE(self) -> None:
        if not self._authorize_request():
            return
        parsed = urllib.parse.urlsplit(self.path)
        if parsed.path != "/apps/uninstall":
            self._send_json(404, {"ok": False, "error": "Not found"})
            return
        query = urllib.parse.parse_qs(parsed.query)
        app_id = (query.get("id") or [""])[0]
        if not app_id:
            body, err = self._read_json_body(allow_empty=True)
            if err is not None or body is None:
                self._send_json(400, {"ok": False, "error": err or "Invalid JSON"})
                return
            app_id = str(body.get("id") or "")
        try:
            res = uninstall_app(app_id)
            err_status = int(res.pop("status", 400)) if not res.get("ok") else 200
            self._send_json(200 if res.get("ok") else err_status, res)
        except Exception as exc:
            self._send_json(500, {"ok": False, "error": str(exc)})


def _start_orphan_reaper_thread() -> None:
    def _loop() -> None:
        while True:
            time.sleep(10.0)
            try:
                reap_retired_procs()
            except Exception:
                pass

    t = threading.Thread(target=_loop, name="hi0-orphan-reaper", daemon=True)
    t.start()


def main() -> None:
    _enable_child_subreaper()
    _start_orphan_reaper_thread()
    ensure_workspace_subdirs()
    server = ThreadingHTTPServer(("0.0.0.0", LAUNCHER_PORT), Handler)
    server.daemon_threads = True
    server.serve_forever()


if __name__ == "__main__":
    main()
