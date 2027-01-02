"""Light / Dark & custom desktop theme synchronization for Foot PTY and GTK3/GTK4 configs."""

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
DEFAULT_DARK_GTK_THEME = "Colloid-Dark-Compact"
FALLBACK_DARK_GTK_THEME = "Adwaita-dark"
DEFAULT_DARK_ICON_THEME = "Papirus-Dark"
FALLBACK_DARK_ICON_THEME = "Adwaita"
DEFAULT_LIGHT_ICON_THEME = "Papirus-Dark"


def _icon_theme_roots(home_dir: str | None = None) -> tuple[str, ...]:
    resolved_home = home_dir or (
        "/home/guiuser" if os.path.isdir("/home/guiuser") else os.path.expanduser("~")
    )
    return (
        "/workspace/.desktop/icon-themes",
        os.path.join(resolved_home, ".local", "share", "icons"),
        "/opt/hi0-apps/user/icons",
        "/usr/share/icons",
    )


def _gtk_theme_roots(home_dir: str | None = None) -> tuple[str, ...]:
    resolved_home = home_dir or (
        "/home/guiuser" if os.path.isdir("/home/guiuser") else os.path.expanduser("~")
    )
    return (
        "/workspace/.desktop/gtk-themes",
        os.path.join(resolved_home, ".local", "share", "themes"),
        "/usr/share/themes",
    )


def _bridge_workspace_theme_into_xdg(
    workspace_dir: str, xdg_parent: str, name: str
) -> None:
    src = os.path.join(workspace_dir, name)
    if not os.path.isdir(src) or os.path.islink(src):
        return
    try:
        os.makedirs(xdg_parent, exist_ok=True)
        dst = os.path.join(xdg_parent, name)
        if os.path.islink(dst):
            if os.readlink(dst) != src:
                os.unlink(dst)
                os.symlink(src, dst)
        elif not os.path.exists(dst):
            os.symlink(src, dst)
    except OSError:
        pass


_SAFE_THEME_NAME_RE = re.compile(r"^[A-Za-z0-9._-]{1,64}$")
_HEX6_RE = re.compile(r"^#?([0-9a-fA-F]{6})$")
_ALLOWED_FOOT_KEYS = frozenset(
    {
        "foreground",
        "background",
        "cursor",
        "selection-background",
        "selection-foreground",
        *(f"regular{i}" for i in range(8)),
        *(f"bright{i}" for i in range(8)),
    }
)


def _sanitize_theme_name(raw: str | None) -> str | None:
    if not raw:
        return None
    val = str(raw).strip()
    if not val or ".." in val or not _SAFE_THEME_NAME_RE.match(val):
        return None
    return val


def _find_installed_icon_theme(name: str, home_dir: str | None = None) -> bool:
    return any(
        os.path.isdir(os.path.join(root, name)) for root in _icon_theme_roots(home_dir)
    )


def _find_installed_gtk_theme(name: str, home_dir: str | None = None) -> bool:
    return any(
        os.path.isdir(os.path.join(root, name)) for root in _gtk_theme_roots(home_dir)
    )


def _resolve_gtk_icon_theme(
    prefer_dark: bool, requested: str | None = None, home_dir: str | None = None
) -> str:
    clean = _sanitize_theme_name(requested)
    if clean and _find_installed_icon_theme(clean, home_dir):
        return clean
    candidates = (
        (DEFAULT_DARK_ICON_THEME, FALLBACK_DARK_ICON_THEME)
        if prefer_dark
        else ("Papirus", DEFAULT_LIGHT_ICON_THEME, FALLBACK_DARK_ICON_THEME)
    )
    for cand in candidates:
        if _find_installed_icon_theme(cand, home_dir):
            return cand
    return "hicolor"


def _resolve_gtk_theme_name(
    prefer_dark: bool, requested: str | None = None, home_dir: str | None = None
) -> str | None:
    clean = _sanitize_theme_name(requested)
    if clean and _find_installed_gtk_theme(clean, home_dir):
        return clean
    if prefer_dark:
        for cand in (DEFAULT_DARK_GTK_THEME, FALLBACK_DARK_GTK_THEME):
            if _find_installed_gtk_theme(cand, home_dir):
                return cand
    return None


def _update_gtk_ini_dark(
    path: str,
    prefer_dark: bool,
    *,
    icon_theme: str | None = None,
    gtk_theme: str | None = None,
    include_gtk_theme: bool = False,
    home_dir: str | None = None,
) -> None:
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
    resolved_icon_theme = _resolve_gtk_icon_theme(
        prefer_dark, icon_theme, home_dir=home_dir
    )
    resolved_gtk_theme = (
        _resolve_gtk_theme_name(prefer_dark, gtk_theme, home_dir=home_dir)
        if include_gtk_theme
        else None
    )
    replaced_dark = False
    replaced_icon = False
    replaced_gtk_theme = False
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
        elif key == "gtk-theme-name" and include_gtk_theme and resolved_gtk_theme:
            if not replaced_gtk_theme:
                out_lines.append(f"gtk-theme-name={resolved_gtk_theme}")
                replaced_gtk_theme = True
        elif key == "gtk-icon-theme-name":
            if not replaced_icon:
                out_lines.append(f"gtk-icon-theme-name={resolved_icon_theme}")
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
    if include_gtk_theme and resolved_gtk_theme and not replaced_gtk_theme:
        out_lines.append(f"gtk-theme-name={resolved_gtk_theme}")
    if not replaced_icon:
        out_lines.append(f"gtk-icon-theme-name={resolved_icon_theme}")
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


def _sanitize_foot_palette(
    raw_palette: dict[str, str] | None,
) -> dict[str, str]:
    if not isinstance(raw_palette, dict):
        return {}
    clean: dict[str, str] = {}
    for raw_key, raw_val in raw_palette.items():
        key = str(raw_key).strip().lower()
        if key not in _ALLOWED_FOOT_KEYS:
            continue
        m = _HEX6_RE.match(str(raw_val).strip())
        if m:
            clean[key] = m.group(1).lower()
    return clean


def _patch_foot_ini_palette(foot_ini_path: str, palette: dict[str, str]) -> bool:
    if not palette or not os.path.isfile(foot_ini_path):
        return False
    try:
        with open(foot_ini_path, encoding="utf-8", errors="ignore") as f:
            lines = f.read().splitlines()
    except OSError:
        return False

    section = ""
    out: list[str] = []
    seen_color_keys: set[str] = set()
    color_items = {k: v for k, v in palette.items() if k != "cursor"}
    cursor_hex = palette.get("cursor")
    fg_hex = palette.get("foreground") or palette.get("background")
    has_colors_section = False

    def flush_missing_colors() -> None:
        for k, v in color_items.items():
            if k not in seen_color_keys:
                out.append(f"{k}={v}")
                seen_color_keys.add(k)

    for line in lines:
        stripped = line.strip()
        if stripped.startswith("[") and stripped.endswith("]"):
            if section == "colors":
                flush_missing_colors()
            section = stripped[1:-1].strip().lower()
            if section == "colors":
                has_colors_section = True
            out.append(line)
            continue
        if "=" in stripped and not stripped.startswith("#"):
            key = stripped.split("=", 1)[0].strip().lower()
            if section == "colors" and key in color_items:
                out.append(f"{key}={color_items[key]}")
                seen_color_keys.add(key)
                continue
            if section == "cursor" and key == "color" and cursor_hex:
                bg_part = palette.get("background") or fg_hex or "1d2021"
                out.append(f"color={bg_part} {cursor_hex}")
                continue
        out.append(line)

    if section == "colors":
        flush_missing_colors()
    if not has_colors_section and color_items:
        out.append("[colors]")
        flush_missing_colors()

    try:
        with open(foot_ini_path, "w", encoding="utf-8") as f:
            f.write("\n".join(out) + "\n")
        return True
    except OSError:
        return False


def _build_osc_from_palette(colors: dict[str, str], cursor_bg: str = "") -> bytes:
    seqs: list[str] = []
    if "foreground" in colors:
        seqs.append(f"\x1b]10;#{colors['foreground']}\x1b\\")
    if "background" in colors:
        seqs.append(f"\x1b]11;#{colors['background']}\x1b\\")
    effective_cursor = cursor_bg or colors.get("cursor", "")
    if effective_cursor:
        seqs.append(f"\x1b]12;#{effective_cursor}\x1b\\")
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


def _parse_foot_osc_palette(
    mode: str, home_dir: str, override_palette: dict[str, str] | None = None
) -> bytes:
    """Build XTerm OSC 4/10/11/12/17/19 escape sequences from SSOT foot-{mode}.ini or custom palette."""
    if override_palette:
        return _build_osc_from_palette(override_palette)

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

    return _build_osc_from_palette(colors, cursor_bg)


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


def _sync_foot_ptys_osc(
    mode: str, home_dir: str, override_palette: dict[str, str] | None = None
) -> int:
    """Live-switch running Foot PTY instances via standard XTerm OSC 4/10/11/12/17/19."""
    payload = _parse_foot_osc_palette(mode, home_dir, override_palette)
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


def apply_theme(
    mode: str,
    *,
    gtk_theme: str | None = None,
    icon_theme: str | None = None,
    foot_palette: dict[str, str] | None = None,
) -> dict:
    """Sync host Light/Dark mode and optional desktop theme overrides into GTK3/GTK4 & Foot PTYs."""
    normalized = "light" if str(mode).strip().lower() == "light" else "dark"
    prefer_dark = normalized == "dark"
    home_dir = (
        "/home/guiuser" if os.path.isdir("/home/guiuser") else os.path.expanduser("~")
    )
    resolved_icon_theme = _resolve_gtk_icon_theme(
        prefer_dark, icon_theme, home_dir=home_dir
    )
    resolved_gtk_theme = _resolve_gtk_theme_name(
        prefer_dark, gtk_theme, home_dir=home_dir
    )
    clean_foot_palette = _sanitize_foot_palette(foot_palette)

    _bridge_workspace_theme_into_xdg(
        "/workspace/.desktop/icon-themes",
        os.path.join(home_dir, ".local", "share", "icons"),
        resolved_icon_theme,
    )
    if resolved_gtk_theme:
        _bridge_workspace_theme_into_xdg(
            "/workspace/.desktop/gtk-themes",
            os.path.join(home_dir, ".local", "share", "themes"),
            resolved_gtk_theme,
        )

    set_launcher_attr("CURRENT_THEME", normalized)
    set_launcher_attr("CURRENT_ICON_THEME", resolved_icon_theme)
    updated_files: list[str] = []

    for rel, is_gtk3 in (
        ("gtk-3.0/settings.ini", True),
        ("gtk-4.0/settings.ini", False),
    ):
        target = os.path.join(home_dir, ".config", rel)
        try:
            _update_gtk_ini_dark(
                target,
                prefer_dark,
                icon_theme=resolved_icon_theme,
                gtk_theme=resolved_gtk_theme,
                include_gtk_theme=is_gtk3,
                home_dir=home_dir,
            )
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
    if clean_foot_palette:
        _patch_foot_ini_palette(foot_ini_target, clean_foot_palette)

    foot_ptys_synced = _sync_foot_ptys_osc(
        normalized, home_dir, clean_foot_palette or None
    )

    for marker_name, marker_val in (
        ("theme", normalized),
        ("icon-theme", resolved_icon_theme),
    ):
        marker_path = os.path.join(home_dir, ".config", "hi0", marker_name)
        try:
            os.makedirs(os.path.dirname(marker_path), exist_ok=True)
            with open(marker_path, "w", encoding="utf-8") as f:
                f.write(marker_val + "\n")
            updated_files.append(marker_path)
        except OSError:
            pass

    return {
        "ok": True,
        "theme": normalized,
        "gtkTheme": resolved_gtk_theme,
        "iconTheme": resolved_icon_theme,
        "footSignaled": foot_ptys_synced > 0,
        "footPtysSynced": foot_ptys_synced,
        "updatedFiles": updated_files,
    }
