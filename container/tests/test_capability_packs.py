import importlib.machinery
import importlib.util
import json
import os
import sys
import tempfile
import unittest

CONTAINER_DIR = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
if CONTAINER_DIR not in sys.path:
    sys.path.insert(0, CONTAINER_DIR)

import guest_launcher  # noqa: E402


def _load_hi0_capability_module():
    path = os.path.join(CONTAINER_DIR, "hi0-capability")
    loader = importlib.machinery.SourceFileLoader("hi0_capability", path)
    spec = importlib.util.spec_from_loader("hi0_capability", loader)
    mod = importlib.util.module_from_spec(spec)
    loader.exec_module(mod)
    return mod


class TestCapabilityPacks(unittest.TestCase):
    def test_dpkg_exclude_toggle_preserves_unrelated_rules(self):
        cap = _load_hi0_capability_module()
        with tempfile.TemporaryDirectory() as tmp:
            exclude_file = os.path.join(tmp, "hi0-wland")
            with open(exclude_file, "w", encoding="utf-8") as f:
                f.write(
                    "\n".join(
                        [
                            "path-exclude /usr/lib/*/libLLVM*.so*",
                            "path-exclude /usr/lib/*/libgallium-*.so",
                            "path-exclude /usr/lib/*/dri/*",
                            "path-exclude /usr/lib/*/gbm/*",
                            "path-exclude /usr/share/icons/Adwaita/cursors/*",
                        ]
                    )
                    + "\n"
                )
            old_path = cap.DPKG_EXCLUDE_PATH
            cap.DPKG_EXCLUDE_PATH = exclude_file
            try:
                patterns = [
                    "/usr/lib/*/libLLVM*.so*",
                    "/usr/lib/*/libgallium-*.so",
                    "/usr/lib/*/dri/*",
                    "/usr/lib/*/gbm/*",
                ]
                changed = cap.update_dpkg_excludes(patterns, remove=True)
                self.assertTrue(changed)
                with open(exclude_file, "r", encoding="utf-8") as f:
                    remaining = f.read().splitlines()
                self.assertEqual(remaining, ["path-exclude /usr/share/icons/Adwaita/cursors/*"])

                # Re-add restores all 4 lines idempotently
                changed2 = cap.update_dpkg_excludes(patterns, remove=False)
                self.assertTrue(changed2)
                changed3 = cap.update_dpkg_excludes(patterns, remove=False)
                self.assertFalse(changed3)
            finally:
                cap.DPKG_EXCLUDE_PATH = old_path

    def test_guest_launcher_injects_gui_env_for_enabled_graphics_pack(self):
        with tempfile.TemporaryDirectory() as tmp:
            state_path = os.path.join(tmp, "capabilities.json")
            with open(state_path, "w", encoding="utf-8") as f:
                json.dump({"version": 1, "enabled": ["graphics-3d"]}, f)
            old_state = os.environ.get("HI0_CAPABILITY_STATE")
            old_reg = os.environ.get("HI0_CAPABILITY_REGISTRY")
            os.environ["HI0_CAPABILITY_STATE"] = state_path
            os.environ["HI0_CAPABILITY_REGISTRY"] = os.path.join(CONTAINER_DIR, "capability-packs.json")
            try:
                env = guest_launcher._gui_env()
                self.assertEqual(env.get("LIBGL_ALWAYS_SOFTWARE"), "1")
                self.assertEqual(env.get("GALLIUM_DRIVER"), "llvmpipe")
            finally:
                if old_state is None:
                    os.environ.pop("HI0_CAPABILITY_STATE", None)
                else:
                    os.environ["HI0_CAPABILITY_STATE"] = old_state
                if old_reg is None:
                    os.environ.pop("HI0_CAPABILITY_REGISTRY", None)
                else:
                    os.environ["HI0_CAPABILITY_REGISTRY"] = old_reg

    def test_hi0_capability_qtct_post_install_hook_atomic_and_refuses_symlinks(self):
        cap = _load_hi0_capability_module()
        with tempfile.TemporaryDirectory() as tmp:
            breeze_dir = os.path.join(tmp, "breeze")
            os.makedirs(breeze_dir, exist_ok=True)
            home_dir = os.path.join(tmp, "guiuser")
            qt5_dir = os.path.join(home_dir, ".config", "qt5ct")
            qt6_dir = os.path.join(home_dir, ".config", "qt6ct")
            os.makedirs(qt5_dir, exist_ok=True)
            os.makedirs(qt6_dir, exist_ok=True)

            # Real qt5ct.conf gets updated atomically
            qt5_conf = os.path.join(qt5_dir, "qt5ct.conf")
            with open(qt5_conf, "w", encoding="utf-8") as f:
                f.write("[Appearance]\nstyle=adwaita-dark\nicon_theme=Adwaita\n")

            # Symlinked qt6ct.conf pointing to victim file MUST NOT be followed or clobbered!
            victim = os.path.join(tmp, "victim.conf")
            with open(victim, "w", encoding="utf-8") as f:
                f.write("[Appearance]\nicon_theme=DO_NOT_TOUCH\n")
            qt6_conf = os.path.join(qt6_dir, "qt6ct.conf")
            os.symlink(victim, qt6_conf)

            old_home, old_breeze = cap.GUI_HOME_DIR, cap.BREEZE_ICONS_DIR
            cap.GUI_HOME_DIR = home_dir
            cap.BREEZE_ICONS_DIR = breeze_dir
            try:
                cap.post_install_hook("refresh-fonts-and-icons")
            finally:
                cap.GUI_HOME_DIR = old_home
                cap.BREEZE_ICONS_DIR = old_breeze

            with open(qt5_conf, "r", encoding="utf-8") as f:
                self.assertIn("icon_theme=breeze", f.read())
            with open(victim, "r", encoding="utf-8") as f:
                self.assertEqual(f.read(), "[Appearance]\nicon_theme=DO_NOT_TOUCH\n")
            self.assertTrue(os.path.islink(qt6_conf))

            # Symlinked qt5ct directory itself MUST NOT be followed
            victim_dir = os.path.join(tmp, "victim-dir")
            os.makedirs(victim_dir, exist_ok=True)
            victim_in_dir = os.path.join(victim_dir, "qt5ct.conf")
            with open(victim_in_dir, "w", encoding="utf-8") as f:
                f.write("icon_theme=KEEP_ME\n")
            os.unlink(qt5_conf)
            os.rmdir(qt5_dir)
            os.symlink(victim_dir, qt5_dir)

            cap.GUI_HOME_DIR = home_dir
            cap.BREEZE_ICONS_DIR = breeze_dir
            try:
                cap.post_install_hook("refresh-fonts-and-icons")
            finally:
                cap.GUI_HOME_DIR = old_home
                cap.BREEZE_ICONS_DIR = old_breeze

            with open(victim_in_dir, "r", encoding="utf-8") as f:
                self.assertEqual(f.read(), "icon_theme=KEEP_ME\n")


if __name__ == "__main__":
    unittest.main()
