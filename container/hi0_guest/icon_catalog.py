"""Static icon lookup tables for guest app icon resolution (zero stdlib imports)."""

from __future__ import annotations

DEFAULT_ICON_THEME = "Papirus-Dark"

ICON_THEME_ROOTS: tuple[str, ...] = (
    "/workspace/.desktop/icon-themes",
    "/home/guiuser/.local/share/icons",
    "/opt/hi0-apps/user/icons",
    "/usr/share/icons",
)

THEME_RELATIVE_SEARCH_SUBDIRS: tuple[str, ...] = (
    "48x48/apps",
    "48x48/places",
    "48x48/mimetypes",
    "64x64/apps",
    "scalable/apps",
    "scalable/places",
    "apps/scalable",
    "places/scalable",
    "mimetypes/scalable",
    "apps/48",
    "places/48",
)

APP_ICON_ALIASES: dict[str, tuple[str, ...]] = {
    "chromium": ("chromium", "chromium-browser", "google-chrome", "web-browser"),
    "foot": ("foot", "utilities-terminal", "terminal"),
    "thunar": ("system-file-manager", "org.xfce.thunar", "thunar", "folder"),
    "files": ("system-file-manager", "org.xfce.thunar", "thunar", "folder"),
    "folder": ("folder", "folder-nordic", "inode-directory", "system-file-manager"),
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
    "/workspace/.desktop/icons",
    "/usr/share/icons/Papirus-Dark/48x48/apps",
    "/usr/share/icons/Papirus-Dark/48x48/places",
    "/usr/share/icons/Papirus-Dark/48x48/mimetypes",
    "/usr/share/icons/Papirus-Dark/64x64/apps",
    "/usr/share/icons/Papirus-Dark/scalable/apps",
    "/opt/hi0-apps/user/icons",
    "/home/guiuser/.local/share/icons",
    "/usr/share/icons/Adwaita/scalable/apps",
    "/usr/share/icons/Adwaita/scalable/places",
    "/usr/share/icons/hicolor/scalable/apps",
    "/usr/share/icons/hicolor/256x256/apps",
    "/usr/share/icons/hicolor/128x128/apps",
    "/usr/share/icons/hicolor/96x96/apps",
    "/usr/share/icons/hicolor/64x64/apps",
    "/usr/share/icons/hicolor/48x48/apps",
    "/usr/share/pixmaps",
)


def _is_safe_theme_name(name: str) -> bool:
    if not name or len(name) > 64 or ".." in name or "/" in name or "\\" in name:
        return False
    return all(ch.isalnum() or ch in "._-" for ch in name)


def build_icon_search_dirs(
    active_icon_theme: str | None = None,
    base_dirs: tuple[str, ...] = APP_ICON_SEARCH_DIRS,
) -> tuple[str, ...]:
    """Return ordered icon directories prioritizing workspace overrides and active XDG/system icon theme."""
    theme = (active_icon_theme or "").strip()
    if not _is_safe_theme_name(theme):
        theme = DEFAULT_ICON_THEME
    prioritized: list[str] = ["/workspace/.desktop/icons"]
    for root in ICON_THEME_ROOTS:
        for sub in THEME_RELATIVE_SEARCH_SUBDIRS:
            prioritized.append(f"{root}/{theme}/{sub}")
    ordered: list[str] = []
    seen: set[str] = set()
    for directory in (*prioritized, *base_dirs):
        if directory not in seen:
            seen.add(directory)
            ordered.append(directory)
    return tuple(ordered)
