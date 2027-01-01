"""Static icon lookup tables for guest app icon resolution (zero stdlib imports)."""

from __future__ import annotations

DEFAULT_ICON_THEME = "Gruvbox-Plus-Dark"

APP_ICON_ALIASES: dict[str, tuple[str, ...]] = {
    "chromium": ("chromium", "chromium-browser", "google-chrome", "web-browser"),
    "foot": ("foot", "utilities-terminal", "terminal"),
    "thunar": ("org.xfce.thunar", "thunar", "system-file-manager", "folder"),
    "files": ("system-file-manager", "thunar", "org.xfce.thunar", "folder"),
    "folder": ("folder", "folder-plasma", "inode-directory", "system-file-manager"),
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
    "/usr/share/icons/Gruvbox-Plus-Dark/apps/scalable",
    "/usr/share/icons/Gruvbox-Plus-Dark/places/scalable",
    "/usr/share/icons/Gruvbox-Plus-Dark/mimetypes/scalable",
    "/usr/share/icons/Papirus-Dark/scalable/apps",
    "/usr/share/icons/Papirus-Dark/64x64/apps",
    "/usr/share/icons/Papirus-Dark/48x48/apps",
    "/usr/share/icons/Papirus/scalable/apps",
    "/usr/share/icons/Papirus/64x64/apps",
    "/usr/share/icons/Papirus/48x48/apps",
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


def _is_safe_theme_name(name: str) -> bool:
    if not name or len(name) > 64 or ".." in name or "/" in name or "\\" in name:
        return False
    return all(ch.isalnum() or ch in "._-" for ch in name)


def build_icon_search_dirs(
    active_icon_theme: str | None = None,
    base_dirs: tuple[str, ...] = APP_ICON_SEARCH_DIRS,
) -> tuple[str, ...]:
    """Return ordered icon directories prioritizing the active desktop icon theme."""
    theme = (active_icon_theme or "").strip()
    if not _is_safe_theme_name(theme):
        theme = DEFAULT_ICON_THEME
    prioritized = (
        f"/usr/share/icons/{theme}/apps/scalable",
        f"/usr/share/icons/{theme}/places/scalable",
        f"/usr/share/icons/{theme}/mimetypes/scalable",
        f"/usr/share/icons/{theme}/scalable/apps",
        f"/usr/share/icons/{theme}/64x64/apps",
        f"/usr/share/icons/{theme}/48x48/apps",
    )
    ordered: list[str] = []
    seen: set[str] = set()
    for directory in (*prioritized, *base_dirs):
        if directory not in seen:
            seen.add(directory)
            ordered.append(directory)
    return tuple(ordered)
