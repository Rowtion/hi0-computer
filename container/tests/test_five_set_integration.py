"""Unit tests for the container five-piece soft-furnishing integration.

Covers Papirus-Dark icons, Bibata-Modern-Classic cursors (with Xcursor size trimming),
Colloid Dark Rimless GTK3 theme, Thunar file manager, and minimal UTF-8 Starship prompt.
"""

from __future__ import annotations

import os
import re
import struct
import subprocess
import sys
import tempfile
import tomllib
import unittest
from unittest import mock

CONTAINER_DIR = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
if CONTAINER_DIR not in sys.path:
    sys.path.insert(0, CONTAINER_DIR)

import guest_launcher
from hi0_guest import theme_sync

CONTAINERFILE = os.path.join(CONTAINER_DIR, "Containerfile")
PROFILE_SH = os.path.join(CONTAINER_DIR, "configs", "hi0-profile.sh")
GTK3_INI = os.path.join(CONTAINER_DIR, "configs", "gtk-settings.ini")
GTK4_INI = os.path.join(CONTAINER_DIR, "configs", "gtk-4.0-settings.ini")
GTK4_DARK_CSS = os.path.join(CONTAINER_DIR, "configs", "gtk-4.0-dark.css")
GTK4_LIGHT_CSS = os.path.join(CONTAINER_DIR, "configs", "gtk-4.0-light.css")
STARSHIP_TOML = os.path.join(CONTAINER_DIR, "configs", "starship.toml")


def _make_fake_xcursor(sizes: tuple[int, ...]) -> bytes:
    """Build a valid multi-size Xcursor binary with COMMENT + IMAGE chunks."""
    comment_text = b"Bibata-Modern-Classic"
    comment_chunk = (
        struct.pack("<IIIII", 20, 0xFFFD0001, 1, 1, len(comment_text)) + comment_text
    )
    entries: list[tuple[int, int, bytes]] = [(0xFFFD0001, 1, comment_chunk)]
    for sz in sizes:
        pixels = bytes([sz & 0xFF]) * (sz * sz * 4)
        img_chunk = (
            struct.pack("<IIIIIIIII", 36, 0xFFFD0002, sz, 1, sz, sz, 2, 2, 50) + pixels
        )
        entries.append((0xFFFD0002, sz, img_chunk))
    header = struct.pack("<4sIII", b"Xcur", 16, 0x00010000, len(entries))
    offset = 16 + len(entries) * 12
    toc_parts: list[bytes] = []
    body_parts: list[bytes] = []
    for typ, sub, chunk in entries:
        toc_parts.append(struct.pack("<III", typ, sub, offset))
        body_parts.append(chunk)
        offset += len(chunk)
    return header + b"".join(toc_parts) + b"".join(body_parts)


def _read_xcursor_image_sizes(data: bytes) -> list[int]:
    magic, hsz, _ver, ntoc = struct.unpack_from("<4sIII", data, 0)
    assert magic == b"Xcur"
    sizes: list[int] = []
    for i in range(ntoc):
        typ, sub, pos = struct.unpack_from("<III", data, hsz + i * 12)
        if typ == 0xFFFD0002:
            chsz, _t, _s, _v, w, h, _xh, _yh, _d = struct.unpack_from(
                "<IIIIIIIII", data, pos
            )
            assert chsz == 36
            assert w == sub and h == sub
            sizes.append(sub)
    return sizes


class TestContainerFiveSetIntegration(unittest.TestCase):
    def test_containerfile_installs_trims_five_piece_suite_within_layer_budget(
        self,
    ) -> None:
        with open(CONTAINERFILE, encoding="utf-8") as f:
            content = f.read()

        # Hard gate: total RUN + COPY layers must stay strictly < 15
        layer_count = sum(
            1
            for line in content.splitlines()
            if line.lstrip().startswith(("RUN ", "COPY "))
        )
        self.assertLess(
            layer_count, 15, f"Expected < 15 RUN+COPY layers, got {layer_count}"
        )

        # All five-piece packages merged into the base apt-get install layer
        for pkg in (
            "papirus-icon-theme",
            "librsvg2-common",
            "bibata-cursor-theme",
            "thunar",
            "starship",
            "sassc",
        ):
            self.assertRegex(
                content,
                rf"(?m)^\s+{re.escape(pkg)}\s*\\?$",
                f"Missing package in Containerfile: {pkg}",
            )

        # Papirus-Light removed & caches updated
        self.assertIn("rm -rf /usr/share/icons/Papirus-Light", content)
        self.assertIn("gtk-update-icon-cache -f /usr/share/icons/Papirus", content)
        self.assertIn("gtk-update-icon-cache -f /usr/share/icons/Papirus-Dark", content)

        # Bibata variants pruned to Bibata-Modern-Classic only + Xcursor size trimmer present
        self.assertIn("! -name 'Bibata-Modern-Classic' -exec rm -rf {} +", content)
        self.assertIn("/usr/share/icons/Bibata-Modern-Classic/cursors", content)

        # Colloid Dark Rimless + Gruvbox installed with pinned archive SHA-256 and sassc purged in same RUN
        self.assertIn("vinceliuice/Colloid-gtk-theme", content)
        self.assertIn(
            "install.sh -d /usr/share/themes -c dark -s compact --tweaks black rimless",
            content,
        )
        self.assertIn(
            "install.sh -d /usr/share/themes -c dark -s compact --tweaks gruvbox rimless",
            content,
        )
        self.assertIn(
            "107ae9cadc473f81aaea88e06a24bcb8cacd41af3bb75d81d0d5e19f0babd7d9",
            content,
        )
        self.assertIn(
            "gtk-update-icon-cache -f /usr/share/icons/Gruvbox-Plus-Dark", content
        )
        self.assertIn("configs/thunar.xml", content)
        self.assertIn("apt-get purge -y --auto-remove sassc", content)

        # Existing GTK3/GTK4 CSS assets preserved intact with zero GTK4 @media parser errors
        for css_name in (
            "configs/gtk-dark.css",
            "configs/gtk-light.css",
            "configs/gtk-4.0-dark.css",
            "configs/gtk-4.0-light.css",
        ):
            self.assertIn(css_name, content)
        for css_path in (GTK4_DARK_CSS, GTK4_LIGHT_CSS):
            with open(css_path, encoding="utf-8") as f:
                self.assertNotIn("@media", f.read())

        # Cursor env vars in /etc/environment and Starship installed + hooked in all bashrc files
        self.assertIn("'XCURSOR_THEME=Bibata-Modern-Classic'", content)
        self.assertIn("'XCURSOR_SIZE=24'", content)
        self.assertIn("configs/starship.toml", content)
        self.assertIn("/etc/skel/.config/starship.toml", content)
        self.assertIn("/home/guiuser/.config/starship.toml", content)
        starship_hook = (
            'command -v starship >/dev/null 2>&1 && eval "$(starship init bash)"'
        )
        self.assertEqual(content.count(starship_hook), 3)

    def test_bibata_xcursor_inline_trimmer_keeps_standard_sizes_and_preserves_symlinks(
        self,
    ) -> None:
        with open(CONTAINERFILE, encoding="utf-8") as f:
            cf = f.read()
        match = re.search(r"python3 -c '([^']+Bibata-Modern-Classic/cursors[^']+)'", cf)
        self.assertIsNotNone(
            match, "Expected Bibata Xcursor inline trimmer in Containerfile"
        )
        assert match is not None
        script = match.group(1)

        with tempfile.TemporaryDirectory() as tmp:
            cursor_dir = os.path.join(tmp, "cursors")
            os.makedirs(cursor_dir, exist_ok=True)
            regular = os.path.join(cursor_dir, "left_ptr")
            original = _make_fake_xcursor((22, 24, 32, 48, 64, 96))
            with open(regular, "wb") as f:
                f.write(original)
            alias = os.path.join(cursor_dir, "arrow")
            os.symlink("left_ptr", alias)

            patched = script.replace(
                "/usr/share/icons/Bibata-Modern-Classic/cursors", cursor_dir
            )
            proc = subprocess.run(
                [sys.executable, "-c", patched],
                check=False,
                capture_output=True,
                text=True,
                timeout=10,
            )
            self.assertEqual(proc.returncode, 0, proc.stderr)
            self.assertTrue(os.path.islink(alias))
            with open(regular, "rb") as f:
                trimmed = f.read()
            self.assertLess(len(trimmed), len(original) // 3)
            self.assertEqual(_read_xcursor_image_sizes(trimmed), [24, 32, 48])

    def test_gtk_ini_starship_toml_and_profile_sh_configs(self) -> None:
        with open(GTK3_INI, encoding="utf-8") as f:
            gtk3 = f.read()
        self.assertIn("gtk-theme-name=Colloid-Dark-Compact-Gruvbox", gtk3)
        self.assertIn("gtk-icon-theme-name=Gruvbox-Plus-Dark", gtk3)
        self.assertIn("gtk-cursor-theme-name=Bibata-Modern-Classic", gtk3)
        self.assertIn("gtk-cursor-theme-size=24", gtk3)
        self.assertIn("gtk-enable-animations=0", gtk3)
        self.assertIn("gtk-cursor-blink=0", gtk3)

        with open(GTK4_INI, encoding="utf-8") as f:
            gtk4 = f.read()
        self.assertNotIn("gtk-theme-name=", gtk4)
        self.assertIn("gtk-icon-theme-name=Gruvbox-Plus-Dark", gtk4)
        self.assertIn("gtk-cursor-theme-name=Bibata-Modern-Classic", gtk4)
        self.assertIn("gtk-cursor-theme-size=24", gtk4)
        self.assertIn("gtk-enable-animations=0", gtk4)
        self.assertIn("gtk-cursor-blink=0", gtk4)

        with open(STARSHIP_TOML, encoding="utf-8") as f:
            raw_starship = f.read()
        parsed = tomllib.loads(raw_starship)
        self.assertIn("❯", parsed["character"]["success_symbol"])
        for ch in raw_starship:
            cp = ord(ch)
            self.assertFalse(
                0xE000 <= cp <= 0xF8FF or 0xF0000 <= cp <= 0xFFFFD,
                f"Nerd Font private-use glyph U+{cp:04X} not allowed in starship.toml",
            )
        for heavy in (
            "nodejs",
            "python",
            "rust",
            "golang",
            "java",
            "docker_context",
            "package",
        ):
            self.assertTrue(
                parsed[heavy]["disabled"], f"Expected {heavy}.disabled = true"
            )

        with open(PROFILE_SH, encoding="utf-8") as f:
            profile = f.read()
        self.assertIn(
            'export XCURSOR_THEME="${XCURSOR_THEME:-Bibata-Modern-Classic}"', profile
        )
        self.assertIn('export XCURSOR_SIZE="${XCURSOR_SIZE:-24}"', profile)
        self.assertIn("if ! command -v starship >/dev/null 2>&1; then", profile)

    def test_guest_launcher_papirus_icon_priority_thunar_and_theme_switch(self) -> None:
        self.assertEqual(
            guest_launcher.APP_ICON_SEARCH_DIRS[:6],
            (
                "/usr/share/icons/Gruvbox-Plus-Dark/apps/scalable",
                "/usr/share/icons/Gruvbox-Plus-Dark/places/scalable",
                "/usr/share/icons/Gruvbox-Plus-Dark/mimetypes/scalable",
                "/usr/share/icons/Papirus-Dark/scalable/apps",
                "/usr/share/icons/Papirus-Dark/64x64/apps",
                "/usr/share/icons/Papirus-Dark/48x48/apps",
            ),
        )
        self.assertIn("thunar", guest_launcher.APP_ICON_ALIASES)
        self.assertIn("folder", guest_launcher.APP_ICON_ALIASES)

        # Thunar .desktop resolves to utility category and resolves Papirus-Dark SVG icon
        with tempfile.TemporaryDirectory() as tmp:
            desktop_dir = os.path.join(tmp, "applications")
            papirus_dark = os.path.join(tmp, "Papirus-Dark", "scalable", "apps")
            os.makedirs(desktop_dir, exist_ok=True)
            os.makedirs(papirus_dark, exist_ok=True)
            desktop_path = os.path.join(desktop_dir, "thunar.desktop")
            with open(desktop_path, "w", encoding="utf-8") as f:
                f.write(
                    "[Desktop Entry]\n"
                    "Type=Application\n"
                    "Name=Thunar File Manager\n"
                    f"Exec={sys.executable} %F\n"
                    "Icon=org.xfce.thunar\n"
                    "Categories=System;Core;GTK;FileTools;FileManager;\n"
                )
            svg_bytes = b"<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 16 16'/>"
            with open(os.path.join(papirus_dark, "org.xfce.thunar.svg"), "wb") as f:
                f.write(svg_bytes)
            with (
                mock.patch.object(guest_launcher, "DESKTOP_APP_DIRS", [desktop_dir]),
                mock.patch.object(
                    guest_launcher, "APP_ICON_SEARCH_DIRS", (papirus_dark,)
                ),
                mock.patch.object(
                    guest_launcher, "APP_ICON_ALLOWED_ROOTS", (papirus_dark,)
                ),
            ):
                guest_launcher.invalidate_app_discovery_caches()
                parsed = guest_launcher.parse_desktop_file(desktop_path)
                self.assertIsNotNone(parsed)
                assert parsed is not None
                self.assertEqual(parsed["id"], "thunar")
                self.assertEqual(parsed["category"], "utility")
                resolved = guest_launcher.resolve_app_icon("thunar")
                self.assertEqual(resolved, (svg_bytes, "image/svg+xml"))
                guest_launcher.invalidate_app_discovery_caches()

        # Runtime theme switcher selects Gruvbox-Plus-Dark / Papirus when installed, keeping Bibata cursor
        with tempfile.TemporaryDirectory() as tmp:
            real_isdir = os.path.isdir
            with (
                mock.patch("os.path.expanduser", return_value=tmp),
                mock.patch(
                    "os.path.isdir",
                    side_effect=lambda p: (
                        False
                        if p == "/home/guiuser"
                        else True
                        if p
                        in (
                            "/usr/share/icons/Gruvbox-Plus-Dark",
                            "/usr/share/icons/Papirus-Dark",
                            "/usr/share/icons/Papirus",
                            "/usr/share/themes/Colloid-Dark-Compact-Gruvbox",
                        )
                        else real_isdir(p)
                    ),
                ),
            ):
                res = theme_sync.apply_theme(
                    "dark",
                    gtk_theme="Colloid-Dark-Compact-Gruvbox",
                    icon_theme="Gruvbox-Plus-Dark",
                    foot_palette={
                        "background": "#1d2021",
                        "foreground": "#ebdbb2",
                        "regular0": "#282828",
                    },
                )
                self.assertEqual(res["iconTheme"], "Gruvbox-Plus-Dark")
                self.assertEqual(res["gtkTheme"], "Colloid-Dark-Compact-Gruvbox")
                for rel in ("gtk-3.0/settings.ini", "gtk-4.0/settings.ini"):
                    with open(os.path.join(tmp, ".config", rel), encoding="utf-8") as f:
                        text = f.read()
                    self.assertIn("gtk-icon-theme-name=Gruvbox-Plus-Dark", text)
                    self.assertIn("gtk-cursor-theme-name=Bibata-Modern-Classic", text)
                    self.assertIn("gtk-cursor-theme-size=24", text)
                with open(
                    os.path.join(tmp, ".config", "foot", "foot.ini"), encoding="utf-8"
                ) as f:
                    foot_ini = f.read()
                self.assertIn("background=1d2021", foot_ini)
                self.assertIn("foreground=ebdbb2", foot_ini)

                theme_sync.apply_theme("light")
                for rel in ("gtk-3.0/settings.ini", "gtk-4.0/settings.ini"):
                    with open(os.path.join(tmp, ".config", rel), encoding="utf-8") as f:
                        text = f.read()
                    self.assertIn("gtk-icon-theme-name=Papirus", text)
                    self.assertNotIn("gtk-icon-theme-name=Gruvbox-Plus-Dark", text)
                    self.assertIn("gtk-cursor-theme-name=Bibata-Modern-Classic", text)


if __name__ == "__main__":
    unittest.main()
