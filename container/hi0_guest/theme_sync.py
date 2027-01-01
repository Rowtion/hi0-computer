"""Light (Cloud) / Dark (Abyss) theme synchronization for Foot PTY and user GTK3/GTK4 configs."""

from __future__ import annotations

import os
import re

from . import launcher_attr, set_launcher_attr

DEFAULT_THEMES_DIR = "/usr/local/lib/hi0/themes"
LOCAL_THEMES_DIR = os.path.join(
    os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "configs"
)
DEFAULT_CURSOR_THEME = "Bibata-Modern-Classic"
DEFAULT_CURSOR_SIZE = "24"


def _resolve_gtk_icon_theme(prefer_dark: bool) -> str:
    preferred = "Papirus-Dark" if prefer_dark else "Papirus"
    if os.path.isdir(os.path.join("/usr/share/icons", preferred)):
        return preferred
    return "hicolor"


def _update_gtk_ini_dark(path: str, prefer_dark: bool) -> None:
    os.makedirs(os.path.dirname(path), exist_ok=True)
    lines: list[str] = []
    if os.path.isfile(path):
        try:
            with open(path, encoding="utf-8", errors="ignore") as f:
                lines = f.read().splitlines()
        except OSError:
            lines = []
    if not any(line.strip().lower() == "[settings]" for line in lines):
        lines.insert(0, "[Settings]")
    val = "1" if prefer_dark else "0"
    icon_theme = _resolve_gtk_icon_theme(prefer_dark)
    replaced_dark = False
    replaced_icon = False
    replaced_cursor = False
    replaced_cursor_size = False
    replaced_animations = False
    replaced_cursor_blink = False
    out_lines: list[str] = []
    for line in lines:
        stripped = line.strip()
        key = stripped.split("=", 1)[0].strip().lower() if "=" in stripped else ""
        if key == "gtk-application-prefer-dark-theme":
            if not replaced_dark:
                out_lines.append(f"gtk-application-prefer-dark-theme={val}")
                replaced_dark = True
        elif key == "gtk-icon-theme-name":
            if not replaced_icon:
                out_lines.append(f"gtk-icon-theme-name={icon_theme}")
                replaced_icon = True
        elif key == "gtk-cursor-theme-name":
            if not replaced_cursor:
                out_lines.append(f"gtk-cursor-theme-name={DEFAULT_CURSOR_THEME}")
                replaced_cursor = True
        elif key == "gtk-cursor-theme-size":
            if not replaced_cursor_size:
                out_lines.append(f"gtk-cursor-theme-size={DEFAULT_CURSOR_SIZE}")
                replaced_cursor_size = True
        elif key == "gtk-enable-animations":
            if not replaced_animations:
                out_lines.append("gtk-enable-animations=0")
                replaced_animations = True
        elif key == "gtk-cursor-blink":
            if not replaced_cursor_blink:
                out_lines.append("gtk-cursor-blink=0")
                replaced_cursor_blink = True
        elif key == "gtk-cursor-blink-time":
            continue
        else:
            out_lines.append(line)
    if not replaced_dark:
        out_lines.append(f"gtk-application-prefer-dark-theme={val}")
    if not replaced_icon:
        out_lines.append(f"gtk-icon-theme-name={icon_theme}")
    if not replaced_cursor:
        out_lines.append(f"gtk-cursor-theme-name={DEFAULT_CURSOR_THEME}")
    if not replaced_cursor_size:
        out_lines.append(f"gtk-cursor-theme-size={DEFAULT_CURSOR_SIZE}")
    if not replaced_animations:
        out_lines.append("gtk-enable-animations=0")
    if not replaced_cursor_blink:
        out_lines.append("gtk-cursor-blink=0")
    with open(path, "w", encoding="utf-8") as f:
        f.write("\n".join(out_lines) + "\n")


def _resolve_theme_asset(filename: str) -> str | None:
    default_dir = str(launcher_attr("DEFAULT_THEMES_DIR", DEFAULT_THEMES_DIR))
    local_dir = str(launcher_attr("LOCAL_THEMES_DIR", LOCAL_THEMES_DIR))
    for base in (default_dir, local_dir):
        candidate = os.path.join(base, filename)
        if os.path.isfile(candidate):
            return candidate
    return None


def _copy_theme_asset(src_name: str, targets: list[str], updated: list[str]) -> None:
    src = _resolve_theme_asset(src_name)
    if not src:
        return
    try:
        with open(src, "rb") as f:
            raw = f.read()
    except OSError:
        return
    for target in targets:
        try:
            os.makedirs(os.path.dirname(target), exist_ok=True)
            with open(target, "wb") as f:
                f.write(raw)
            updated.append(target)
        except OSError:
            pass


def _parse_foot_osc_palette(mode: str, home_dir: str) -> bytes:
    """Build XTerm OSC 4/10/11/12/17/19 escape sequences from SSOT foot-{mode}.ini for live PTY switching."""
    src = _resolve_theme_asset(f"foot-{mode}.ini")
    if not src:
        fallback = os.path.join(home_dir, ".config", "foot", "foot.ini")
        src = fallback if os.path.isfile(fallback) else None
    if not src:
        return b""
    try:
        with open(src, encoding="utf-8", errors="ignore") as f:
            raw_lines = f.read().splitlines()
    except OSError:
        return b""

    section = ""
    colors: dict[str, str] = {}
    cursor_bg = ""
    hex6 = re.compile(r"^[0-9a-fA-F]{6}$")
    for line in raw_lines:
        stripped = line.strip()
        if not stripped or stripped.startswith("#"):
            continue
        if stripped.startswith("[") and stripped.endswith("]"):
            section = stripped[1:-1].strip().lower()
            continue
        if "=" not in stripped:
            continue
        key, val = stripped.split("=", 1)
        key = key.strip().lower()
        val = val.strip()
        if section == "colors" and hex6.match(val):
            colors[key] = val.lower()
        elif section == "cursor" and key == "color":
            parts = val.split()
            if len(parts) >= 2 and hex6.match(parts[1]):
                cursor_bg = parts[1].lower()

    seqs: list[str] = []
    if "foreground" in colors:
        seqs.append(f"\x1b]10;#{colors['foreground']}\x1b\\")
    if "background" in colors:
        seqs.append(f"\x1b]11;#{colors['background']}\x1b\\")
    if cursor_bg:
        seqs.append(f"\x1b]12;#{cursor_bg}\x1b\\")
    if "selection-background" in colors:
        seqs.append(f"\x1b]17;#{colors['selection-background']}\x1b\\")
    if "selection-foreground" in colors:
        seqs.append(f"\x1b]19;#{colors['selection-foreground']}\x1b\\")
    for i in range(8):
        if f"regular{i}" in colors:
            seqs.append(f"\x1b]4;{i};#{colors[f'regular{i}']}\x1b\\")
        if f"bright{i}" in colors:
            seqs.append(f"\x1b]4;{i + 8};#{colors[f'bright{i}']}\x1b\\")
    return "".join(seqs).encode("ascii", errors="ignore")


def _discover_foot_ptys() -> list[str]:
    """Return unique /dev/pts/* slave paths attached to child processes of running foot terminals."""
    proc_root = str(launcher_attr("PROC_ROOT", "/proc"))
    if not os.path.isdir(proc_root):
        return []
    try:
        entries = os.listdir(proc_root)
    except OSError:
        return []
    foot_pids: set[int] = set()
    for name in entries:
        if not name.isdigit():
            continue
        try:
            with open(
                os.path.join(proc_root, name, "comm"),
                encoding="utf-8",
                errors="ignore",
            ) as f:
                if f.read().strip() == "foot":
                    foot_pids.add(int(name))
        except OSError:
            continue
    if not foot_pids:
        return []

    ptys: set[str] = set()
    for name in entries:
        if not name.isdigit() or int(name) in foot_pids:
            continue
        try:
            with open(
                os.path.join(proc_root, name, "stat"),
                encoding="utf-8",
                errors="ignore",
            ) as f:
                stat_text = f.read()
            rparen = stat_text.rfind(")")
            if rparen == -1:
                continue
            fields = stat_text[rparen + 2 :].split()
            if len(fields) < 2 or int(fields[1]) not in foot_pids:
                continue
            for fd in ("0", "1", "2"):
                try:
                    target = os.readlink(os.path.join(proc_root, name, "fd", fd))
                    if target.startswith("/dev/pts/"):
                        ptys.add(target)
                        break
                except OSError:
                    continue
        except (OSError, ValueError):
            continue
    return sorted(ptys)


def _sync_foot_ptys_osc(mode: str, home_dir: str) -> int:
    """Live-switch running Foot PTY instances via standard XTerm OSC 4/10/11/12/17/19."""
    payload = _parse_foot_osc_palette(mode, home_dir)
    if not payload:
        return 0
    synced = 0
    for pty_path in _discover_foot_ptys():
        fd: int | None = None
        try:
            fd = os.open(pty_path, os.O_WRONLY | os.O_NOCTTY | os.O_NONBLOCK)
            os.write(fd, payload)
            synced += 1
        except OSError:
            pass
        finally:
            if fd is not None:
                try:
                    os.close(fd)
                except OSError:
                    pass
    return synced


def apply_theme(mode: str) -> dict:
    """Sync host Light/Dark mode into user GTK3/GTK4 configs and live Foot PTY terminals."""
    normalized = "light" if str(mode).strip().lower() == "light" else "dark"
    prefer_dark = normalized == "dark"
    set_launcher_attr("CURRENT_THEME", normalized)
    home_dir = (
        "/home/guiuser" if os.path.isdir("/home/guiuser") else os.path.expanduser("~")
    )
    updated_files: list[str] = []

    for rel in ("gtk-3.0/settings.ini", "gtk-4.0/settings.ini"):
        target = os.path.join(home_dir, ".config", rel)
        try:
            _update_gtk_ini_dark(target, prefer_dark)
            updated_files.append(target)
        except OSError:
            pass

    foot_ini_target = os.path.join(home_dir, ".config", "foot", "foot.ini")
    _copy_theme_asset(
        f"gtk-4.0-{normalized}.css",
        [os.path.join(home_dir, ".config", "gtk-4.0", "gtk.css")],
        updated_files,
    )
    _copy_theme_asset(
        f"gtk-{normalized}.css",
        [os.path.join(home_dir, ".config", "gtk-3.0", "gtk.css")],
        updated_files,
    )
    _copy_theme_asset(f"foot-{normalized}.ini", [foot_ini_target], updated_files)

    foot_ptys_synced = _sync_foot_ptys_osc(normalized, home_dir)

    marker_path = os.path.join(home_dir, ".config", "hi0", "theme")
    try:
        os.makedirs(os.path.dirname(marker_path), exist_ok=True)
        with open(marker_path, "w", encoding="utf-8") as f:
            f.write(normalized + "\n")
        updated_files.append(marker_path)
    except OSError:
        pass

    return {
        "ok": True,
        "theme": normalized,
        "footSignaled": foot_ptys_synced > 0,
        "footPtysSynced": foot_ptys_synced,
        "updatedFiles": updated_files,
    }
