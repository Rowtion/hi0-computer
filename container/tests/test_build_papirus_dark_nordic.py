"""Offline deterministic unit tests for container/scripts/build_papirus_dark_nordic.py."""

from __future__ import annotations

import io
import os
import sys
import tarfile
import tempfile
import unittest

CONTAINER_DIR = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
SCRIPTS_DIR = os.path.join(CONTAINER_DIR, "scripts")
for path in (CONTAINER_DIR, SCRIPTS_DIR):
    if path not in sys.path:
        sys.path.insert(0, path)

import build_papirus_dark_nordic as builder


def _add_tar_file(tf: tarfile.TarFile, arcname: str, data: bytes) -> None:
    info = tarfile.TarInfo(arcname)
    info.size = len(data)
    info.mode = 0o644
    tf.addfile(info, io.BytesIO(data))


def _add_tar_symlink(tf: tarfile.TarFile, arcname: str, linkname: str) -> None:
    info = tarfile.TarInfo(arcname)
    info.type = tarfile.SYMTYPE
    info.linkname = linkname
    info.mode = 0o777
    tf.addfile(info)


def _create_synthetic_papirus_tarball(tar_path: str) -> str:
    root = "papirus-icon-theme-20260801"
    small_svg = b"<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 48 48'/>"
    heavy_svg = b"<svg xmlns='http://www.w3.org/2000/svg'>" + (b"x" * 5200) + b"</svg>"

    with tarfile.open(tar_path, "w:gz") as tf:
        _add_tar_file(tf, f"{root}/LICENSE", b"GNU GENERAL PUBLIC LICENSE Version 3\n")
        _add_tar_file(tf, f"{root}/AUTHORS", b"Papirus Development Team\n")

        # Core allowlisted desktop apps (kept even when > 4000 bytes)
        _add_tar_file(
            tf, f"{root}/Papirus/48x48/apps/system-file-manager.svg", small_svg
        )
        _add_tar_file(tf, f"{root}/Papirus/48x48/apps/thunar.svg", heavy_svg)
        _add_tar_file(tf, f"{root}/Papirus/48x48/apps/foot.svg", small_svg)
        _add_tar_file(tf, f"{root}/Papirus/48x48/apps/chromium-browser.svg", heavy_svg)
        _add_tar_symlink(
            tf, f"{root}/Papirus/48x48/apps/chromium.svg", "chromium-browser.svg"
        )
        _add_tar_file(tf, f"{root}/Papirus/48x48/apps/debian-logo.svg", heavy_svg)

        # Pruned non-allowlisted apps: foreign distro, steam game, and heavy mascot (> 4000B)
        _add_tar_file(tf, f"{root}/Papirus/48x48/apps/ubuntu-logo.svg", small_svg)
        _add_tar_file(tf, f"{root}/Papirus/48x48/apps/kali-menu.svg", small_svg)
        _add_tar_file(tf, f"{root}/Papirus/48x48/apps/steam_icon_570.svg", small_svg)
        _add_tar_file(
            tf, f"{root}/Papirus/48x48/apps/retro-arcade-mascot.svg", heavy_svg
        )
        _add_tar_symlink(
            tf,
            f"{root}/Papirus/48x48/apps/retro-arcade-alias.svg",
            "retro-arcade-mascot.svg",
        )
        _add_tar_file(tf, f"{root}/Papirus/48x48/apps/tiny-cli-gui.svg", small_svg)

        # Directory symlink trap in upstream: categories -> apps
        _add_tar_symlink(tf, f"{root}/Papirus/48x48/categories", "apps")

        # Places: blue defaults + nordic targets + extra color palettes to strip
        _add_tar_file(tf, f"{root}/Papirus/48x48/places/folder-blue.svg", small_svg)
        _add_tar_file(
            tf, f"{root}/Papirus/48x48/places/folder-blue-documents.svg", small_svg
        )
        _add_tar_file(tf, f"{root}/Papirus/48x48/places/user-blue-home.svg", small_svg)
        _add_tar_file(tf, f"{root}/Papirus/48x48/places/folder-nordic.svg", small_svg)
        _add_tar_file(
            tf, f"{root}/Papirus/48x48/places/folder-nordic-documents.svg", small_svg
        )
        _add_tar_file(
            tf, f"{root}/Papirus/48x48/places/user-nordic-home.svg", small_svg
        )
        _add_tar_file(tf, f"{root}/Papirus/48x48/places/folder-red.svg", small_svg)
        _add_tar_file(
            tf, f"{root}/Papirus/48x48/places/folder-yaru-code.svg", small_svg
        )
        _add_tar_symlink(
            tf, f"{root}/Papirus/48x48/places/folder.svg", "folder-blue.svg"
        )
        _add_tar_symlink(
            tf,
            f"{root}/Papirus/48x48/places/folder-documents.svg",
            "folder-blue-documents.svg",
        )
        _add_tar_symlink(
            tf, f"{root}/Papirus/48x48/places/user-home.svg", "user-blue-home.svg"
        )
        _add_tar_symlink(
            tf, f"{root}/Papirus/48x48/places/folder-red-alias.svg", "folder-red.svg"
        )

        # Other 48x48 sections + 16x16 dark & symbolic + forbidden Papirus-Light noise
        _add_tar_file(tf, f"{root}/Papirus/48x48/mimetypes/text-plain.svg", small_svg)
        _add_tar_file(tf, f"{root}/Papirus/48x48/devices/drive-harddisk.svg", small_svg)
        _add_tar_file(
            tf, f"{root}/Papirus/48x48/status/dialog-information.svg", small_svg
        )
        _add_tar_file(
            tf, f"{root}/Papirus/48x48/emblems/emblem-symbolic-link.svg", small_svg
        )
        _add_tar_file(tf, f"{root}/Papirus-Dark/16x16/actions/edit-copy.svg", small_svg)
        _add_tar_file(
            tf, f"{root}/Papirus-Dark/16x16/places/folder-nordic.svg", small_svg
        )
        _add_tar_file(
            tf, f"{root}/Papirus-Dark/16x16/places/folder-green.svg", small_svg
        )
        _add_tar_file(
            tf, f"{root}/Papirus-Dark/16x16/devices/input-mouse.svg", small_svg
        )
        _add_tar_symlink(
            tf, f"{root}/Papirus-Dark/16x16/apps", "../../Papirus/16x16/apps"
        )
        _add_tar_file(
            tf,
            f"{root}/Papirus/16x16/symbolic/actions/document-open-symbolic.svg",
            small_svg,
        )
        _add_tar_file(
            tf, f"{root}/Papirus-Light/16x16/actions/edit-copy.svg", small_svg
        )

    return builder.sha256_file(tar_path)


class TestBuildPapirusDarkNordic(unittest.TestCase):
    def test_builds_self_contained_nordic_papirus_dark_and_enforces_invariants(
        self,
    ) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            tar_path = os.path.join(tmp, "papirus.tar.gz")
            digest = _create_synthetic_papirus_tarball(tar_path)
            out_dir = os.path.join(tmp, "out", "Papirus-Dark")

            with self.assertRaises(ValueError):
                builder.build_papirus_dark_nordic(
                    out_dir,
                    tarball_path=tar_path,
                    expected_sha256="0" * 64,
                    skip_cache_if_missing=True,
                )

            stats = builder.build_papirus_dark_nordic(
                out_dir,
                tarball_path=tar_path,
                expected_sha256=digest,
                skip_cache_if_missing=True,
            )
            self.assertEqual(stats["retargetedNordic"], 3)
            self.assertLessEqual(float(stats["ext4MiB"]), 25.0)

            # Preserved GPL-3.0 metadata + rewritten Scalable index.theme
            self.assertTrue(os.path.isfile(os.path.join(out_dir, "LICENSE")))
            self.assertTrue(os.path.isfile(os.path.join(out_dir, "AUTHORS")))
            with open(os.path.join(out_dir, "index.theme"), encoding="utf-8") as f:
                idx = f.read()
            self.assertIn("Inherits=Adwaita,hicolor", idx)
            self.assertNotIn("breeze-dark", idx)
            self.assertIn("Type=Scalable", idx)

            # categories -> apps remains 0-block directory symlink
            cat = os.path.join(out_dir, "48x48", "categories")
            self.assertTrue(os.path.islink(cat))
            self.assertEqual(os.readlink(cat), "apps")

            # Nordic folder retargeting + color variant removal
            places48 = os.path.join(out_dir, "48x48", "places")
            self.assertEqual(
                os.readlink(os.path.join(places48, "folder.svg")), "folder-nordic.svg"
            )
            self.assertEqual(
                os.readlink(os.path.join(places48, "folder-documents.svg")),
                "folder-nordic-documents.svg",
            )
            self.assertEqual(
                os.readlink(os.path.join(places48, "user-home.svg")),
                "user-nordic-home.svg",
            )
            self.assertFalse(os.path.lexists(os.path.join(places48, "folder-blue.svg")))
            self.assertFalse(os.path.lexists(os.path.join(places48, "folder-red.svg")))
            self.assertFalse(
                os.path.lexists(os.path.join(places48, "folder-red-alias.svg"))
            )
            self.assertFalse(
                os.path.lexists(
                    os.path.join(out_dir, "16x16", "places", "folder-green.svg")
                )
            )

            # Thunar unified to system-file-manager.svg file-cabinet icon
            apps48 = os.path.join(out_dir, "48x48", "apps")
            for th in ("thunar.svg", "Thunar.svg", "org.xfce.thunar.svg"):
                self.assertEqual(
                    os.readlink(os.path.join(apps48, th)), "system-file-manager.svg"
                )

            # Scheme B allowlist & pruning + broken symlink sweep
            for kept in (
                "foot.svg",
                "chromium.svg",
                "chromium-browser.svg",
                "debian-logo.svg",
                "tiny-cli-gui.svg",
            ):
                self.assertTrue(os.path.exists(os.path.join(apps48, kept)), kept)
            for dropped in (
                "ubuntu-logo.svg",
                "kali-menu.svg",
                "steam_icon_570.svg",
                "retro-arcade-mascot.svg",
                "retro-arcade-alias.svg",
            ):
                self.assertFalse(
                    os.path.lexists(os.path.join(apps48, dropped)), dropped
                )

            # Budget assertion fails closed if max_ext4_mib is exceeded
            with self.assertRaises(AssertionError):
                builder.verify_output_invariants(
                    out_dir, max_ext4_mib=0.001, require_cache=False
                )

    def test_thunar_bookmarks_and_helper_desktop_exclusions(self) -> None:
        import guest_launcher

        containerfile = os.path.join(CONTAINER_DIR, "Containerfile")
        with open(containerfile, encoding="utf-8") as f:
            content = f.read()

        for expected in (
            "'file:///workspace Workspace'",
            "'file:///workspace/downloads Downloads'",
            "'file:///workspace/out Outputs'",
            "'file:///workspace/.desktop Desktop Themes'",
        ):
            self.assertIn(expected, content)
        self.assertNotIn("'file:///host Host Workspace'", content)
        self.assertIn(
            "thunar-bulk-rename", guest_launcher._DEFAULT_EXCLUDED_DESKTOP_IDS
        )
        self.assertIn("thunar-settings", guest_launcher._DEFAULT_EXCLUDED_DESKTOP_IDS)


if __name__ == "__main__":
    unittest.main()
