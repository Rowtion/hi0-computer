#!/usr/bin/env python3
"""Hi0 Universal App Manager CLI (`hi0-app`).

Unifies two core Hi0 workflows for both human users and AI Agents:
  1. Freely install Linux apps (.deb, .tar.gz/.tar.xz/.tar.bz2/.tar.zst/.zip, .AppImage, apt via sudo)
  2. Register & open Agent-built apps (local Web apps/HTML, Python/GTK/Qt/Electron/native GUI)

All user/Agent-installed apps persist under /opt/hi0-apps/user and automatically appear
in the Hi0 App Launcher, Dock, and MCP `app_list` / `app_launch`.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import shlex
import shutil
import stat
import subprocess
import sys
import tarfile
import urllib.error
import urllib.parse
import urllib.request
import zipfile

USER_APPS_ROOT = os.environ.get("HI0_USER_APPS_DIR", "/opt/hi0-apps/user")
LAUNCHER_URL = os.environ.get("HI0_LAUNCHER_URL", "http://127.0.0.1:48081").rstrip("/")

ARCHIVE_SUFFIXES = (
    ".tar.gz",
    ".tgz",
    ".tar.xz",
    ".txz",
    ".tar.bz2",
    ".tbz2",
    ".tar.zst",
    ".tar",
    ".zip",
)
ELECTRON_MARKERS = ("resources.pak", "chrome-sandbox", "libffmpeg.so", "snapshot_blob.bin")
HELPER_BIN_SKIP = {
    "chrome-sandbox",
    "chrome_crashpad_handler",
    "crashpad_handler",
    "xdg-open",
    "xdg-mime",
    "xdg-settings",
    "uninstall",
    "uninstaller",
    "nacl_helper",
    "nacl_helper_bootstrap",
    "libffmpeg.so",
}
PKG_NAME_RE = re.compile(r"^[a-z0-9][a-z0-9+.-]{1,63}$")
SAFE_SLUG_RE = re.compile(r"^[a-z0-9][a-z0-9._-]{0,63}$")
ICON_EXTS = (".svg", ".png", ".webp", ".jpg", ".jpeg", ".ico")


def _paths(root: str | None = None) -> dict[str, str]:
    base = root or USER_APPS_ROOT
    return {
        "root": base,
        "apps": os.path.join(base, "apps"),
        "bin": os.path.join(base, "bin"),
        "applications": os.path.join(base, "applications"),
        "icons": os.path.join(base, "icons"),
    }


def ensure_user_app_dirs(root: str | None = None) -> dict[str, str]:
    p = _paths(root)
    for key in ("root", "apps", "bin", "applications", "icons"):
        os.makedirs(p[key], exist_ok=True)
    return p


def slugify_app_id(raw: str) -> str:
    text = (raw or "").strip()
    lower = text.lower()
    for suf in (".appimage", ".deb", *ARCHIVE_SUFFIXES):
        if lower.endswith(suf):
            text = text[: -len(suf)]
            break
    # Strip trailing arch / version hints like -arm64, -aarch64, -linux-arm64, _1.2.3
    cleaned = re.sub(
        r"(?:[-_.](?:linux|arm64|aarch64|x86_64|amd64|v?\d+(?:\.\d+){1,3}))+$",
        "",
        text,
        flags=re.IGNORECASE,
    )
    slug = re.sub(r"[^a-z0-9]+", "-", (cleaned or text).lower()).strip("-")
    if not slug:
        slug = f"app-{hashlib.sha1((raw or 'app').encode('utf-8')).hexdigest()[:8]}"
    return slug[:60].rstrip("-")


def humanize_title(raw: str) -> str:
    slug = slugify_app_id(raw)
    words = [w for w in slug.split("-") if w]
    if not words:
        return "App"
    return " ".join(w.capitalize() if not any(c.isupper() for c in w) else w for w in words)


def is_archive_path(path: str) -> bool:
    lower = path.lower()
    return any(lower.endswith(suf) for suf in ARCHIVE_SUFFIXES)


def is_electron_dir(app_dir: str) -> bool:
    for marker in ELECTRON_MARKERS:
        if os.path.exists(os.path.join(app_dir, marker)):
            return True
    return False


KNOWN_X11_HINTS: dict[str, str] = {
    "blender": "Debian apt 仓库里的 ARM64 版 Blender 仅编入 X11；请改用支持纯 Wayland 的官方构建版（解压后使用 hi0-app register 注册），或以无头命令行渲染。",
    "onlyoffice": "ONLYOFFICE 原生桌面端硬依赖 X11；推荐通过 sudo apt-get install -y libreoffice libreoffice-gtk3 安装 LibreOffice，或在浏览器使用 Google Workspace / Microsoft 365 / 腾讯文档网页版。",
    "onlyoffice-desktopeditors": "ONLYOFFICE 原生桌面端硬依赖 X11；推荐通过 sudo apt-get install -y libreoffice libreoffice-gtk3 安装 LibreOffice，或在浏览器使用 Google Workspace / Microsoft 365 / 腾讯文档网页版。",
    "vlc": "VLC 3 Qt 界面硬依赖 X11；推荐安装 mpv（sudo apt-get install -y mpv）或使用命令行 ffmpeg。",
    "krita": "Krita 5 在 Debian ARM64 下硬依赖 X11；推荐安装 GIMP / Inkscape（sudo apt-get install -y gimp inkscape）或使用 Canva / Figma 网页版。",
    "wechat": "微信 Linux 原生客户端硬依赖 X11，无法在纯 Wayland 下运行。",
    "weixin": "微信 Linux 原生客户端硬依赖 X11，无法在纯 Wayland 下运行。",
    "dingtalk": "钉钉 Linux 原生客户端依赖 X11；建议使用钉钉网页版，或飞书 / Slack 网页版。",
    "idea": "IntelliJ IDEA 默认基于 Java Swing X11；推荐安装 Wayland 原生编辑器（如 VS Code .deb）或终端开发工具。",
    "intellij-idea": "IntelliJ IDEA 默认基于 Java Swing X11；推荐安装 Wayland 原生编辑器（如 VS Code .deb）或终端开发工具。",
    "pycharm": "PyCharm 默认基于 Java Swing X11；推荐安装 VS Code .deb，或通过 uv 安装 marimo / JupyterLab。",
    "bruno": "Bruno 在纯 Wayland 下无法映射窗口；推荐使用 Hoppscotch 网页版或 curl/httpie。",
    "rstudio": "RStudio 默认 Qt/X11 配置不兼容纯 Wayland；推荐通过 uv 安装 marimo 或 JupyterLab。",
    "wps-office": "WPS Linux 仅提供 X11/x86_64 构建；推荐安装 LibreOffice（sudo apt-get install -y libreoffice libreoffice-gtk3）或使用在线文档网页版。",
    "xmind": "Xmind 原生桌面端依赖 X11；推荐使用 Miro、Excalidraw 或 Notion 网页版。",
}

WAYLAND_CAPABLE_LIBS = (
    "libwayland-client",
    "libgtk-3",
    "libgtk-4",
    "libqt5gui",
    "libqt6gui",
    "libsdl2",
    "libsdl3",
    "libxul",
)


def check_binary_wayland_compat(
    slug: str,
    *,
    title: str | None = None,
    binary_path: str | None = None,
    electron: bool = False,
) -> dict | None:
    """Best-effort static Pure-Wayland check (known X11-only slugs + direct Xlib-only ELF check)."""
    norm = slugify_app_id(slug)
    suggestion = KNOWN_X11_HINTS.get(norm)
    if not suggestion:
        for k, hint in KNOWN_X11_HINTS.items():
            if norm == k or norm.startswith(f"{k}-"):
                suggestion = hint
                break
    if suggestion:
        label = (title or norm or slug).strip()
        return {
            "code": "WAYLAND_INCOMPATIBLE",
            "app": norm,
            "title": label,
            "reason": "Hi0 采用纯 Wayland 桌面环境，未启用 XWayland 兼容层，仅支持传统 X11 图形界面的应用无法打开窗口。",
            "suggestion": suggestion,
            "message": f"「{label}」可能不兼容 Hi0 纯 Wayland 环境：{suggestion}",
        }

    if electron or not binary_path or not os.path.isfile(binary_path):
        return None
    try:
        with open(binary_path, "rb") as f:
            if f.read(4) != b"\x7fELF":
                return None
        readelf = shutil.which("readelf")
        if not readelf:
            return None
        proc = subprocess.run([readelf, "-d", binary_path], capture_output=True, text=True, timeout=5)
        if proc.returncode != 0:
            return None
        needed = proc.stdout.lower()
        has_x11 = "libx11.so" in needed or "libxcb.so" in needed
        has_wayland_toolkit = any(lib in needed for lib in WAYLAND_CAPABLE_LIBS)
        if has_x11 and not has_wayland_toolkit:
            label = (title or norm or slug).strip()
            return {
                "code": "WAYLAND_INCOMPATIBLE",
                "app": norm,
                "title": label,
                "reason": "该可执行文件仅链接了传统 X11 图形库，而 Hi0 采用纯 Wayland 桌面（未启用 XWayland 兼容层），可能无法打开窗口。",
                "suggestion": "建议优先使用其网页版、安装支持纯 Wayland 的原生 Linux 替代品（sudo apt-get install），或以无头命令行方式运行。",
                "message": f"「{label}」可能仅支持传统 X11（未检测到 Wayland 图形库），在 Hi0 纯 Wayland 环境下可能无法显示窗口。",
            }
    except Exception:
        return None
    return None


def _is_elf_or_script(path: str) -> bool:
    try:
        if not os.path.isfile(path) or os.path.islink(path):
            return False
        with open(path, "rb") as f:
            head = f.read(4)
        return head == b"\x7fELF" or head.startswith(b"#!")
    except OSError:
        return False


def _parse_embedded_desktop(app_dir: str) -> dict[str, str]:
    """Read Name/Exec/Icon/Comment from a .desktop file bundled inside an extracted archive."""
    candidates: list[str] = []
    for root, dirs, files in os.walk(app_dir):
        depth = os.path.relpath(root, app_dir).count(os.sep)
        if depth > 3:
            dirs[:] = []
            continue
        for fname in sorted(files):
            if fname.endswith(".desktop"):
                candidates.append(os.path.join(root, fname))
    for path in candidates:
        fields: dict[str, str] = {}
        in_entry = False
        try:
            with open(path, "r", encoding="utf-8", errors="replace") as f:
                for raw in f:
                    line = raw.strip()
                    if not line or line.startswith("#"):
                        continue
                    if line.startswith("[") and line.endswith("]"):
                        if line == "[Desktop Entry]":
                            in_entry = True
                            continue
                        if in_entry:
                            break
                        continue
                    if in_entry and "=" in line:
                        k, v = line.split("=", 1)
                        k = k.strip()
                        if "[" not in k:
                            fields[k] = v.strip()
        except OSError:
            continue
        if fields.get("Exec"):
            return fields
    return {}


def detect_archive_entrypoint(app_dir: str, hint: str = "") -> str | None:
    """Locate the primary executable binary or script inside an extracted Linux app directory."""
    hint_slug = slugify_app_id(hint or os.path.basename(app_dir))
    hint_tokens = {t for t in hint_slug.split("-") if len(t) >= 2}

    embedded = _parse_embedded_desktop(app_dir)
    if embedded.get("Exec"):
        try:
            toks = shlex.split(embedded["Exec"])
        except ValueError:
            toks = embedded["Exec"].split()
        if toks:
            exe = toks[0]
            for cand in (
                exe if os.path.isabs(exe) else os.path.join(app_dir, exe),
                os.path.join(app_dir, os.path.basename(exe)),
                os.path.join(app_dir, "bin", os.path.basename(exe)),
            ):
                if os.path.isfile(cand) and _is_elf_or_script(cand):
                    return cand

    scored: list[tuple[int, str]] = []
    scan_dirs = [
        (app_dir, 40),
        (os.path.join(app_dir, "bin"), 25),
    ]
    for d, base_score in scan_dirs:
        if not os.path.isdir(d):
            continue
        try:
            names = sorted(os.listdir(d))
        except OSError:
            continue
        for name in names:
            lower = name.lower()
            if (
                lower in HELPER_BIN_SKIP
                or lower.endswith((".so", ".pak", ".bin", ".dat", ".json", ".txt", ".html", ".md"))
                or ".so." in lower
            ):
                continue
            full = os.path.join(d, name)
            if not _is_elf_or_script(full):
                continue
            score = base_score
            is_exec = os.access(full, os.X_OK)
            if is_exec:
                score += 15
            norm = slugify_app_id(name)
            if norm == hint_slug:
                score += 100
            elif hint_slug and (hint_slug in norm or norm in hint_slug):
                score += 60
            elif any(tok in norm for tok in hint_tokens):
                score += 35
            if lower in ("apprun", "run", "start", "launch"):
                score += 20
            scored.append((score, full))

    if not scored:
        return None
    scored.sort(key=lambda pair: (-pair[0], len(pair[1]), pair[1]))
    return scored[0][1]


def detect_archive_icon(app_dir: str, hint: str = "") -> str | None:
    """Find the best icon (.svg or .png) bundled inside an extracted app directory."""
    hint_slug = slugify_app_id(hint or os.path.basename(app_dir))
    scored: list[tuple[int, str]] = []
    for root, dirs, files in os.walk(app_dir):
        depth = os.path.relpath(root, app_dir).count(os.sep)
        if depth > 5:
            dirs[:] = []
            continue
        # Skip huge locale/node_modules trees when hunting icons
        dirs[:] = [
            d
            for d in dirs
            if d not in ("locales", "node_modules", "__pycache__", ".git", "extensions")
        ]
        for fname in files:
            lower = fname.lower()
            ext = os.path.splitext(lower)[1]
            if ext not in (".svg", ".png"):
                continue
            full = os.path.join(root, fname)
            try:
                size = os.path.getsize(full)
            except OSError:
                continue
            if size < 200 or size > 512 * 1024:
                continue
            rel = os.path.relpath(full, app_dir).lower()
            score = 10
            if ext == ".svg":
                score += 25
            if hint_slug and hint_slug in lower:
                score += 80
            if "icon" in lower or "logo" in lower or "app" in lower:
                score += 35
            if "256" in rel or "512" in rel or "scalable" in rel or "128" in rel:
                score += 25
            if "linux" in rel or "pixmaps" in rel or "icons" in rel:
                score += 20
            if "tray" in lower or "symbolic" in lower or "16x16" in rel:
                score -= 30
            scored.append((score, full))

    if not scored:
        return None
    scored.sort(key=lambda pair: (-pair[0], len(pair[1])))
    return scored[0][1]


def _extract_archive(archive_path: str, dest_dir: str) -> None:
    lower = archive_path.lower()
    if lower.endswith(".zip"):
        with zipfile.ZipFile(archive_path, "r") as zf:
            zf.extractall(dest_dir)
        return
    if lower.endswith(".tar.zst"):
        subprocess.run(
            ["tar", "--use-compress-program=unzstd", "-xf", archive_path, "-C", dest_dir],
            check=True,
        )
        return
    # Use system tar for speed and full symlink/permission fidelity on large tarballs
    subprocess.run(["tar", "-xf", archive_path, "-C", dest_dir], check=True)


def _copy_icon_to_store(icon_src: str | None, slug: str, icons_dir: str) -> str | None:
    if not icon_src:
        return None
    if not os.path.isfile(icon_src):
        return icon_src  # Allow standard FreeDesktop theme icon names (e.g. "utilities-terminal")
    ext = os.path.splitext(icon_src)[1].lower()
    if ext not in ICON_EXTS:
        return None
    target = os.path.join(icons_dir, f"{slug}{ext}")
    if os.path.abspath(icon_src) != os.path.abspath(target):
        shutil.copy2(icon_src, target)
    return target


def write_wrapper_script(
    wrapper_path: str,
    exec_cmd: list[str],
    *,
    cwd: str | None = None,
    electron: bool = False,
    appimage: bool = False,
) -> None:
    lines = [
        "#!/usr/bin/env bash",
        "set -euo pipefail",
        'export XDG_CURRENT_DESKTOP="${XDG_CURRENT_DESKTOP:-GNOME}"',
        'export GDK_BACKEND="${GDK_BACKEND:-wayland}"',
        'export QT_QPA_PLATFORM="${QT_QPA_PLATFORM:-wayland}"',
        'export ELECTRON_OZONE_PLATFORM_HINT="${ELECTRON_OZONE_PLATFORM_HINT:-wayland}"',
        'export MOZ_ENABLE_WAYLAND="${MOZ_ENABLE_WAYLAND:-1}"',
        'export SDL_VIDEODRIVER="${SDL_VIDEODRIVER:-wayland}"',
        'export SAL_USE_VCLPLUGIN="${SAL_USE_VCLPLUGIN:-gtk3}"',
        'export APPIMAGE_EXTRACT_AND_RUN="${APPIMAGE_EXTRACT_AND_RUN:-1}"',
    ]
    if cwd:
        lines.append(f"cd {shlex.quote(cwd)}")

    final_cmd = list(exec_cmd)
    if electron:
        extra = [
            "--no-sandbox",
            "--ozone-platform=wayland",
            "--enable-features=UseOzonePlatform",
            "--disable-gpu-sandbox",
            "--disable-dev-shm-usage",
        ]
        for flag in extra:
            if flag not in final_cmd:
                final_cmd.append(flag)
    elif appimage:
        if "--no-sandbox" not in final_cmd:
            final_cmd.append("--no-sandbox")

    quoted = " ".join(shlex.quote(tok) for tok in final_cmd)
    lines.append(f'exec {quoted} "$@"')
    with open(wrapper_path, "w", encoding="utf-8") as f:
        f.write("\n".join(lines) + "\n")
    os.chmod(wrapper_path, 0o755)


def write_desktop_entry(
    desktop_path: str,
    *,
    name: str,
    exec_path: str,
    icon: str | None = None,
    comment: str = "",
    categories: str = "Application;Utility;",
    cwd: str | None = None,
    source_kind: str = "user",
    install_dir: str | None = None,
) -> None:
    lines = [
        "[Desktop Entry]",
        "Type=Application",
        f"Name={name}",
        f"Exec={shlex.quote(exec_path)} %U",
        "Terminal=false",
        f"Categories={categories}",
        "X-Hi0-Managed=true",
        f"X-Hi0-Source={source_kind}",
    ]
    if comment:
        lines.append(f"Comment={comment}")
    if icon:
        lines.append(f"Icon={icon}")
    if cwd:
        lines.append(f"Path={cwd}")
    if install_dir:
        lines.append(f"X-Hi0-InstallDir={install_dir}")
    with open(desktop_path, "w", encoding="utf-8") as f:
        f.write("\n".join(lines) + "\n")
    os.chmod(desktop_path, 0o644)


def _http_json(method: str, path: str, payload: dict | None = None, timeout: float = 240.0) -> dict:
    url = f"{LAUNCHER_URL}{path}"
    data = json.dumps(payload).encode("utf-8") if payload is not None else None
    headers = {"Content-Type": "application/json"} if data is not None else {}
    req = urllib.request.Request(url, data=data, headers=headers, method=method)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            raw = resp.read().decode("utf-8", errors="replace")
            return json.loads(raw) if raw else {"ok": True}
    except urllib.error.HTTPError as err:
        raw = err.read().decode("utf-8", errors="replace")
        try:
            parsed = json.loads(raw)
            if isinstance(parsed, dict):
                return parsed
        except Exception:
            pass
        return {"ok": False, "error": f"HTTP {err.code}: {raw or err.reason}"}
    except Exception as err:
        return {"ok": False, "error": str(err)}


def install_archive(
    archive_path: str,
    *,
    name: str | None = None,
    app_id: str | None = None,
    explicit_exec: str | None = None,
    icon_path: str | None = None,
    root: str | None = None,
) -> dict:
    abs_archive = os.path.abspath(archive_path)
    if not os.path.isfile(abs_archive):
        return {"ok": False, "error": f"Archive not found: {archive_path}"}

    dirs = ensure_user_app_dirs(root)
    base_hint = os.path.basename(abs_archive)
    slug = slugify_app_id(app_id or name or base_hint)
    if not SAFE_SLUG_RE.match(slug):
        return {"ok": False, "error": f"Invalid app id: {slug}"}

    stage_dir = os.path.join(dirs["apps"], f".stage-{slug}-{os.getpid()}")
    final_dir = os.path.join(dirs["apps"], slug)
    shutil.rmtree(stage_dir, ignore_errors=True)
    os.makedirs(stage_dir, exist_ok=True)

    try:
        _extract_archive(abs_archive, stage_dir)
        entries = [e for e in os.listdir(stage_dir) if e != "__MACOSX"]
        if len(entries) == 1 and os.path.isdir(os.path.join(stage_dir, entries[0])):
            src_root = os.path.join(stage_dir, entries[0])
        else:
            src_root = stage_dir

        shutil.rmtree(final_dir, ignore_errors=True)
        shutil.move(src_root, final_dir)
    finally:
        shutil.rmtree(stage_dir, ignore_errors=True)

    embedded = _parse_embedded_desktop(final_dir)
    if explicit_exec:
        entry_bin = (
            explicit_exec
            if os.path.isabs(explicit_exec)
            else os.path.join(final_dir, explicit_exec)
        )
    else:
        entry_bin = detect_archive_entrypoint(final_dir, hint=name or base_hint)

    if not entry_bin or not os.path.isfile(entry_bin):
        return {
            "ok": False,
            "error": f"Extracted to {final_dir}, but no runnable executable was auto-detected. Re-run with --exec <relative-binary>.",
            "extractedDir": final_dir,
        }

    # Ensure executable bit is set
    try:
        st = os.stat(entry_bin)
        os.chmod(entry_bin, st.st_mode | stat.S_IXUSR | stat.S_IXGRP | stat.S_IXOTH)
    except OSError:
        pass

    electron = is_electron_dir(final_dir)
    title = name or embedded.get("Name") or humanize_title(slug)
    detected_icon = icon_path or detect_archive_icon(final_dir, hint=slug)
    stored_icon = _copy_icon_to_store(detected_icon, slug, dirs["icons"])

    wrapper_path = os.path.join(dirs["bin"], slug)
    write_wrapper_script(wrapper_path, [entry_bin], cwd=final_dir, electron=electron)

    desktop_path = os.path.join(dirs["applications"], f"{slug}.desktop")
    write_desktop_entry(
        desktop_path,
        name=title,
        exec_path=wrapper_path,
        icon=stored_icon,
        comment=embedded.get("Comment") or f"Installed from {base_hint}",
        cwd=final_dir,
        source_kind="archive",
        install_dir=final_dir,
    )

    return {
        "ok": True,
        "id": slug,
        "title": title,
        "kind": "desktop",
        "electron": electron,
        "entrypoint": entry_bin,
        "wrapper": wrapper_path,
        "desktopPath": desktop_path,
        "installDir": final_dir,
        "icon": stored_icon,
        **(
            {"compatibilityWarning": warn}
            if (warn := check_binary_wayland_compat(slug, title=title, binary_path=entry_bin, electron=electron))
            else {}
        ),
    }


def install_appimage(
    appimage_path: str,
    *,
    name: str | None = None,
    app_id: str | None = None,
    icon_path: str | None = None,
    root: str | None = None,
) -> dict:
    abs_src = os.path.abspath(appimage_path)
    if not os.path.isfile(abs_src):
        return {"ok": False, "error": f"AppImage not found: {appimage_path}"}

    dirs = ensure_user_app_dirs(root)
    base_hint = os.path.basename(abs_src)
    slug = slugify_app_id(app_id or name or base_hint)
    title = name or humanize_title(slug)

    app_dir = os.path.join(dirs["apps"], slug)
    os.makedirs(app_dir, exist_ok=True)
    dest_bin = os.path.join(app_dir, f"{slug}.AppImage")
    if os.path.abspath(abs_src) != os.path.abspath(dest_bin):
        shutil.copy2(abs_src, dest_bin)
    os.chmod(dest_bin, 0o755)

    stored_icon = _copy_icon_to_store(icon_path, slug, dirs["icons"])
    wrapper_path = os.path.join(dirs["bin"], slug)
    write_wrapper_script(wrapper_path, [dest_bin], cwd=app_dir, appimage=True)

    desktop_path = os.path.join(dirs["applications"], f"{slug}.desktop")
    write_desktop_entry(
        desktop_path,
        name=title,
        exec_path=wrapper_path,
        icon=stored_icon,
        comment=f"AppImage ({base_hint})",
        cwd=app_dir,
        source_kind="appimage",
        install_dir=app_dir,
    )
    return {
        "ok": True,
        "id": slug,
        "title": title,
        "kind": "desktop",
        "wrapper": wrapper_path,
        "desktopPath": desktop_path,
        "installDir": app_dir,
        "icon": stored_icon,
        **(
            {"compatibilityWarning": warn}
            if (warn := check_binary_wayland_compat(slug, title=title))
            else {}
        ),
    }


def register_native_app(
    *,
    name: str,
    exec_spec: str,
    app_id: str | None = None,
    cwd: str | None = None,
    icon_path: str | None = None,
    description: str = "",
    root: str | None = None,
) -> dict:
    clean_name = (name or "").strip()
    clean_exec = (exec_spec or "").strip()
    if not clean_name:
        return {"ok": False, "error": "Missing --name"}
    if not clean_exec:
        return {"ok": False, "error": "Missing --exec"}

    dirs = ensure_user_app_dirs(root)
    slug = slugify_app_id(app_id or clean_name)

    try:
        tokens = shlex.split(clean_exec)
    except ValueError:
        tokens = clean_exec.split()
    if not tokens:
        return {"ok": False, "error": "Invalid --exec command"}

    first = tokens[0]
    abs_first = os.path.abspath(first) if os.path.exists(first) else first
    resolved_cwd = os.path.abspath(cwd) if cwd else (
        os.path.dirname(abs_first) if os.path.isfile(abs_first) else None
    )

    electron = False
    appimage = False
    if os.path.isfile(abs_first):
        lower = abs_first.lower()
        if lower.endswith(".py"):
            tokens = ["python3", abs_first, *tokens[1:]]
        elif lower.endswith(".sh"):
            tokens = ["bash", abs_first, *tokens[1:]]
        elif lower.endswith(".appimage"):
            os.chmod(abs_first, 0o755)
            tokens = [abs_first, *tokens[1:]]
            appimage = True
        else:
            tokens = [abs_first, *tokens[1:]]
            electron = is_electron_dir(os.path.dirname(abs_first))

    stored_icon = _copy_icon_to_store(icon_path, slug, dirs["icons"])
    wrapper_path = os.path.join(dirs["bin"], slug)
    write_wrapper_script(
        wrapper_path,
        tokens,
        cwd=resolved_cwd,
        electron=electron,
        appimage=appimage,
    )

    desktop_path = os.path.join(dirs["applications"], f"{slug}.desktop")
    write_desktop_entry(
        desktop_path,
        name=clean_name,
        exec_path=wrapper_path,
        icon=stored_icon,
        comment=description or f"Custom app: {clean_name}",
        cwd=resolved_cwd,
        source_kind="agent-native",
    )
    return {
        "ok": True,
        "id": slug,
        "title": clean_name,
        "kind": "desktop",
        "wrapper": wrapper_path,
        "desktopPath": desktop_path,
        "cwd": resolved_cwd,
        "icon": stored_icon,
    }


def install_apt_packages(packages: list[str]) -> dict:
    """Install one or more validated APT packages directly via passwordless sudo apt-get."""
    clean_pkgs: list[str] = []
    seen: set[str] = set()
    for raw in packages:
        pkg = str(raw or "").strip()
        if not pkg:
            continue
        if not PKG_NAME_RE.match(pkg):
            return {"ok": False, "error": f"Invalid Debian package name: {pkg}"}
        if pkg not in seen:
            seen.add(pkg)
            clean_pkgs.append(pkg)
    if not clean_pkgs:
        return {"ok": False, "error": "At least one package name is required"}

    try:
        upd = subprocess.run(
            ["sudo", "apt-get", "update"],
            capture_output=True,
            text=True,
            timeout=180,
        )
        if upd.returncode != 0:
            detail = (upd.stderr or upd.stdout or "").strip()[-600:]
            return {"ok": False, "error": f"sudo apt-get update failed ({upd.returncode}): {detail}"}
        inst = subprocess.run(
            ["sudo", "env", "DEBIAN_FRONTEND=noninteractive", "apt-get", "install", "-y", *clean_pkgs],
            capture_output=True,
            text=True,
            timeout=max(240, min(600, 60 * len(clean_pkgs))),
        )
        if inst.returncode != 0:
            detail = (inst.stderr or inst.stdout or "").strip()[-600:]
            return {"ok": False, "error": f"sudo apt-get install failed ({inst.returncode}): {detail}"}
    except subprocess.TimeoutExpired:
        return {"ok": False, "error": "APT install timed out"}
    except Exception as err:
        return {"ok": False, "error": str(err)}

    warnings = [w for p in clean_pkgs if (w := check_binary_wayland_compat(p)) is not None]
    out: dict = {
        "ok": True,
        "packages": clean_pkgs,
        "id": clean_pkgs[0] if len(clean_pkgs) == 1 else None,
        "title": clean_pkgs[0] if len(clean_pkgs) == 1 else ", ".join(clean_pkgs),
    }
    if warnings:
        out["compatibilityWarning"] = warnings[0]
        out["compatibilityWarnings"] = warnings
    return out


def install_deb(deb_path: str) -> dict:
    """Install a local .deb package directly via passwordless sudo apt-get."""
    abs_deb = os.path.abspath(deb_path)
    if not os.path.isfile(abs_deb):
        return {"ok": False, "error": f"Deb package not found: {deb_path}"}
    try:
        upd = subprocess.run(
            ["sudo", "apt-get", "update"],
            capture_output=True,
            text=True,
            timeout=180,
        )
        if upd.returncode != 0:
            detail = (upd.stderr or upd.stdout or "").strip()[-600:]
            return {"ok": False, "error": f"sudo apt-get update failed ({upd.returncode}): {detail}"}
        inst = subprocess.run(
            ["sudo", "env", "DEBIAN_FRONTEND=noninteractive", "apt-get", "install", "-y", abs_deb],
            capture_output=True,
            text=True,
            timeout=360,
        )
        if inst.returncode != 0:
            detail = (inst.stderr or inst.stdout or "").strip()[-600:]
            return {"ok": False, "error": f"sudo apt-get install failed ({inst.returncode}): {detail}"}
    except subprocess.TimeoutExpired:
        return {"ok": False, "error": "Deb package install timed out"}
    except Exception as err:
        return {"ok": False, "error": str(err)}

    base = os.path.basename(abs_deb)
    slug = slugify_app_id(base)
    title = humanize_title(base)
    out: dict = {
        "ok": True,
        "id": slug,
        "title": title,
        "deb": abs_deb,
    }
    warn = check_binary_wayland_compat(slug, title=title)
    if warn:
        out["compatibilityWarning"] = warn
    return out


def remove_user_app(app_id: str, *, root: str | None = None) -> dict:
    clean_id = (app_id or "").strip()
    if not clean_id or not SAFE_SLUG_RE.match(clean_id):
        return {"ok": False, "error": f"Invalid app id: {app_id}"}

    dirs = _paths(root)
    removed: list[str] = []
    desktop_path = os.path.join(dirs["applications"], f"{clean_id}.desktop")
    wrapper_path = os.path.join(dirs["bin"], clean_id)
    app_dir = os.path.join(dirs["apps"], clean_id)

    for fpath in (desktop_path, wrapper_path):
        if os.path.lexists(fpath):
            os.unlink(fpath)
            removed.append(fpath)
    if os.path.isdir(app_dir):
        shutil.rmtree(app_dir)
        removed.append(app_dir)
    for ext in ICON_EXTS:
        ip = os.path.join(dirs["icons"], f"{clean_id}{ext}")
        if os.path.lexists(ip):
            os.unlink(ip)
            removed.append(ip)

    if not removed:
        return {"ok": False, "error": f"No user-installed app found with id: {clean_id}"}
    return {"ok": True, "id": clean_id, "removed": removed}


def _cmd_install(args: argparse.Namespace) -> int:
    sources = [s.strip() for s in (args.source if isinstance(args.source, list) else [args.source]) if str(s).strip()]
    if not sources:
        print("[hi0-app] Install failed: at least one package or file path is required", file=sys.stderr)
        return 1

    # Fast batch path: multiple APT package names installed in a single sudo apt-get transaction
    if len(sources) > 1:
        if all(PKG_NAME_RE.match(s) and not os.path.exists(s) for s in sources):
            result = install_apt_packages(sources)
            if args.json:
                print(json.dumps(result, ensure_ascii=False, indent=2))
            elif result.get("ok"):
                print(f"[hi0-app] Installed {len(sources)} packages: {', '.join(sources)}")
                for warn in result.get("compatibilityWarnings") or ([result["compatibilityWarning"]] if result.get("compatibilityWarning") else []):
                    if isinstance(warn, dict):
                        print(f"[hi0-app] ⚠️ 纯 Wayland 兼容提示：{warn.get('message') or warn.get('reason')}", file=sys.stderr)
            else:
                print(f"[hi0-app] Install failed: {result.get('error')}", file=sys.stderr)
            return 0 if result.get("ok") else 1
        print(
            "[hi0-app] Batch install accepts multiple APT package names only; install local files one at a time.",
            file=sys.stderr,
        )
        return 1

    source = sources[0]
    result: dict
    lower = source.lower()

    if lower.endswith(".deb"):
        result = install_deb(source)
    elif lower.endswith(".appimage"):
        result = install_appimage(
            source,
            name=args.name,
            app_id=args.id,
            icon_path=args.icon,
        )
    elif is_archive_path(source):
        result = install_archive(
            source,
            name=args.name,
            app_id=args.id,
            explicit_exec=args.exec_bin,
            icon_path=args.icon,
        )
    elif PKG_NAME_RE.match(source) and not os.path.exists(source):
        result = install_apt_packages([source])
    elif os.path.isfile(source):
        # Single standalone binary or script
        result = register_native_app(
            name=args.name or humanize_title(os.path.basename(source)),
            exec_spec=os.path.abspath(source),
            app_id=args.id,
            icon_path=args.icon,
        )
    else:
        result = {"ok": False, "error": f"Unsupported source or file not found: {source}"}

    if args.json:
        print(json.dumps(result, ensure_ascii=False, indent=2))
    else:
        if result.get("ok"):
            app_id = result.get("id") or result.get("app") or ""
            title = result.get("title") or app_id
            print(f"[hi0-app] Installed: {title} (id={app_id})")
            if result.get("desktopPath"):
                print(f"          Launcher entry: {result['desktopPath']}")
            if result.get("wrapper"):
                print(f"          Command:        {result['wrapper']}")
            warn = result.get("compatibilityWarning")
            if isinstance(warn, dict):
                print(f"\n[hi0-app] ⚠️ 纯 Wayland 兼容提示：{warn.get('message') or warn.get('reason')}", file=sys.stderr)
                if warn.get("reason") and warn.get("reason") not in str(warn.get("message") or ""):
                    print(f"          原因：{warn['reason']}", file=sys.stderr)
                if warn.get("suggestion"):
                    print(f"          建议：{warn['suggestion']}", file=sys.stderr)
        else:
            print(f"[hi0-app] Install failed: {result.get('error')}", file=sys.stderr)

    launch_failed = False
    if result.get("ok") and args.launch:
        launch_id = result.get("id") or result.get("app")
        if launch_id:
            lres = _http_json("POST", "/launch", {"app": launch_id})
            if not lres.get("ok"):
                launch_failed = True
            if not args.json:
                if lres.get("ok"):
                    print(f"[hi0-app] Launched {launch_id} (pid={lres.get('pid')})")
                elif lres.get("code") == "WAYLAND_INCOMPATIBLE":
                    print(f"\n[hi0-app] ❌ 无法打开窗口（不兼容 Hi0 纯 Wayland 环境）", file=sys.stderr)
                    print(f"          原因：{lres.get('reason') or lres.get('error')}", file=sys.stderr)
                    if lres.get("suggestion"):
                        print(f"          建议：{lres['suggestion']}", file=sys.stderr)
                else:
                    print(f"[hi0-app] Launch note: {lres.get('error')}", file=sys.stderr)

    has_warning = bool(result.get("compatibilityWarning"))
    if args.interactive and (not result.get("ok") or launch_failed or has_warning):
        try:
            input("\n按回车键关闭窗口 (Press Enter to close)...")
        except EOFError:
            pass
    elif args.interactive and result.get("ok"):
        import time
        time.sleep(1.5)

    return 0 if (result.get("ok") and not launch_failed) else 1


def _cmd_register(args: argparse.Namespace) -> int:
    if bool(args.url) == bool(args.exec_cmd):
        print("Specify exactly one of --url or --exec", file=sys.stderr)
        return 2

    if args.url:
        result = {
            "ok": False,
            "error": "WebApp registration has been removed; open http(s):// or /workspace/*.html directly via Hi0 Host Browser",
        }
    else:
        result = register_native_app(
            name=args.name,
            exec_spec=args.exec_cmd,
            app_id=args.id,
            cwd=args.cwd,
            icon_path=args.icon,
            description=args.description or "",
        )

    if args.json:
        print(json.dumps(result, ensure_ascii=False, indent=2))
    else:
        if result.get("ok"):
            print(f"[hi0-app] Registered: {args.name} (id={result.get('id')})")
        else:
            print(f"[hi0-app] Register failed: {result.get('error')}", file=sys.stderr)

    if result.get("ok") and args.launch and result.get("id"):
        _http_json("POST", "/launch", {"app": result["id"]})

    return 0 if result.get("ok") else 1


def _cmd_open(args: argparse.Namespace) -> int:
    target = args.target.strip()
    if os.path.exists(target) and not target.startswith(("http://", "https://", "file://")):
        target = os.path.abspath(target)
    result = _http_json("POST", "/launch", {"app": target, "args": args.args})
    if args.json:
        print(json.dumps(result, ensure_ascii=False, indent=2))
    else:
        if result.get("ok"):
            print(f"[hi0-app] Opened {target} (pid={result.get('pid')})")
        else:
            print(f"[hi0-app] Open failed: {result.get('error')}", file=sys.stderr)
    return 0 if result.get("ok") else 1


def _cmd_list(args: argparse.Namespace) -> int:
    status = _http_json("GET", "/health")
    apps = status.get("apps") if isinstance(status.get("apps"), list) else []
    if args.json:
        print(json.dumps(apps, ensure_ascii=False, indent=2))
        return 0
    for app in apps:
        if not app.get("installed"):
            continue
        state = "running" if app.get("running") else "ready"
        print(f"{app.get('id', ''):24s}  {app.get('kind', ''):8s}  {state:7s}  {app.get('title', '')}")
    return 0


def _cmd_remove(args: argparse.Namespace) -> int:
    result = remove_user_app(args.app_id)
    if args.json:
        print(json.dumps(result, ensure_ascii=False, indent=2))
    else:
        if result.get("ok"):
            print(f"[hi0-app] Removed: {args.app_id}")
        else:
            print(f"[hi0-app] Remove failed: {result.get('error')}", file=sys.stderr)
    return 0 if result.get("ok") else 1


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="hi0-app",
        description=(
            "Install Linux apps (.deb, .tar.gz/.zip, .AppImage, apt via sudo) or register & open Agent-built apps in Hi0. "
            "Note: Hi0 runs 100% pure Wayland (no XWayland) — GUI apps must support native Wayland "
            "(GTK3/GTK4, Qt5/Qt6 Wayland, Electron Ozone Wayland, Gecko Wayland) or run as a local web service. "
            "X11-only GUI apps cannot open windows; prefer their Web version, native Wayland alternatives, or headless CLI."
        ),
    )
    sub = parser.add_subparsers(dest="command", required=True)

    p_inst = sub.add_parser("install", help="Install a .deb, .tar.*, .zip, .AppImage, or one/more apt packages")
    p_inst.add_argument("source", nargs="+", help="Local file path (.deb/.tar.gz/.zip/.AppImage) or one or more APT package names")
    p_inst.add_argument("--name", help="Display name in Hi0 App Launcher")
    p_inst.add_argument("--id", help="Custom app id slug")
    p_inst.add_argument("--exec", dest="exec_bin", help="Explicit binary path inside archive")
    p_inst.add_argument("--icon", help="Custom icon file path (.png/.svg)")
    p_inst.add_argument("--launch", action="store_true", help="Launch immediately after install")
    p_inst.add_argument("--interactive", action="store_true", help="Keep terminal open briefly on GUI trigger")
    p_inst.add_argument("--json", action="store_true", help="Output JSON")
    p_inst.set_defaults(func=_cmd_install)

    p_reg = sub.add_parser("register", help="Register a custom/Agent-built Web or native GUI app")
    p_reg.add_argument("--name", required=True, help="Display name in Hi0 App Launcher")
    p_reg.add_argument("--url", help="Web App URL (http(s)://... or /workspace/.../index.html)")
    p_reg.add_argument("--exec", dest="exec_cmd", help="Executable path or command (Python/GTK/Qt/Electron/binary)")
    p_reg.add_argument("--id", help="Custom app id slug")
    p_reg.add_argument("--cwd", help="Working directory for native app")
    p_reg.add_argument("--icon", help="Custom icon file path (.png/.svg) or theme name")
    p_reg.add_argument("--description", help="Short description")
    p_reg.add_argument("--launch", action="store_true", help="Launch immediately after registering")
    p_reg.add_argument("--json", action="store_true", help="Output JSON")
    p_reg.set_defaults(func=_cmd_register)

    p_open = sub.add_parser("open", help="Open any app id, URL, HTML file, or executable/script in Hi0 Computer")
    p_open.add_argument("target", help="App id, http(s):// URL, /workspace/*.html, or executable/script path")
    p_open.add_argument("args", nargs="*", help="Optional arguments")
    p_open.add_argument("--json", action="store_true", help="Output JSON")
    p_open.set_defaults(func=_cmd_open)

    p_list = sub.add_parser("list", help="List installed & registered apps")
    p_list.add_argument("--json", action="store_true", help="Output JSON")
    p_list.set_defaults(func=_cmd_list)

    p_rm = sub.add_parser("remove", help="Remove a user-installed or Agent-registered app")
    p_rm.add_argument("app_id", help="App id to remove")
    p_rm.add_argument("--json", action="store_true", help="Output JSON")
    p_rm.set_defaults(func=_cmd_remove)

    return parser


def main(argv: list[str] | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    return int(args.func(args))


if __name__ == "__main__":
    raise SystemExit(main())
