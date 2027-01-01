"""Static icon lookup tables for guest app icon resolution (zero stdlib imports)."""

from __future__ import annotations

APP_ICON_ALIASES: dict[str, tuple[str, ...]] = {
    "thunar": ("org.xfce.thunar", "thunar", "system-file-manager", "folder"),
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
