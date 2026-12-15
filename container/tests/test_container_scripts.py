import os
import re
import stat
import subprocess
import tempfile
import unittest

CONTAINER_DIR = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
CONTAINERFILE = os.path.join(CONTAINER_DIR, "Containerfile")
ENTRYPOINT_SH = os.path.join(CONTAINER_DIR, "entrypoint.sh")
PROFILE_SH = os.path.join(CONTAINER_DIR, "configs", "hi0-profile.sh")
MIMEAPPS = os.path.join(CONTAINER_DIR, "configs", "mimeapps.list")


class TestContainerScriptsHardening(unittest.TestCase):
    def test_containerfile_plan_a_slimming_uv_sudo_and_dpkg_cleanup(self) -> None:
        with open(CONTAINERFILE, "r", encoding="utf-8") as f:
            content = f.read()

        # Plan A: passwordless sudo for guiuser, validated with visudo -cf
        self.assertRegex(content, r"(?m)^\s+sudo\s*\\?$")
        self.assertIn("guiuser ALL=(ALL:ALL) NOPASSWD: ALL", content)
        self.assertIn("/etc/sudoers.d/hi0-guiuser", content)
        self.assertIn("chmod 0440 /etc/sudoers.d/hi0-guiuser", content)
        self.assertIn("chown root:root /etc/sudoers.d/hi0-guiuser", content)
        self.assertIn("visudo -cf /etc/sudoers.d/hi0-guiuser", content)

        # Unified unprivileged user guiuser (UID 1000, private primary group guiuser GID 1000)
        self.assertIn("groupadd --gid 1000 guiuser", content)
        self.assertIn("useradd --uid 1000 --gid 1000 --create-home --shell /bin/bash guiuser", content)
        self.assertNotIn("shelluser", content)
        self.assertNotIn("hi0ws", content)

        # /opt/hi0-apps system dirs stay root-owned, while /opt/hi0-apps/user is owned by guiuser:guiuser
        self.assertIn("chown root:root /opt/hi0-apps", content)
        self.assertIn("chown -R guiuser:guiuser /opt/hi0-apps/user", content)
        self.assertIn("/opt/hi0-apps/user/apps", content)
        self.assertIn("/opt/hi0-apps/user/bin", content)
        self.assertIn("/opt/hi0-apps/user/applications", content)
        self.assertIn("/opt/hi0-apps/user/icons", content)
        self.assertNotIn("/opt/hi0-apps/user/debs", content)

        # CRITICAL arm64 Mesa/LLVM fix: dpkg exclude applied during base apt-get install and DELETED afterward
        copy_idx = content.index("COPY configs/dpkg-hi0-wland /etc/dpkg/dpkg.cfg.d/hi0-wland")
        rm_idx = content.index("/etc/dpkg/dpkg.cfg.d/hi0-wland", copy_idx + 1)
        self.assertRegex(content, r"rm -rf /var/lib/apt/lists/\*\s+/etc/dpkg/dpkg\.cfg\.d/hi0-wland")
        self.assertGreater(rm_idx, copy_idx)

        # Preinstalled multi-arch uv & uvx with SHA-256 verification
        self.assertIn("astral-sh/uv/releases/download/", content)
        self.assertIn("aarch64-unknown-linux-gnu", content)
        self.assertIn("x86_64-unknown-linux-gnu", content)
        self.assertIn("sha256sum -c -", content)
        self.assertIn("install -m 0755 \"$uv_bin\" /usr/local/bin/uv", content)
        self.assertIn("install -m 0755 \"$uvx_bin\" /usr/local/bin/uvx", content)

        # Fonts MUST remain untouched
        for font_pkg in (
            "fonts-noto-cjk",
            "fonts-dejavu-core",
            "fonts-inter",
            "fonts-jetbrains-mono",
            "fonts-noto-color-emoji",
        ):
            self.assertRegex(content, rf"(?m)^\s+{re.escape(font_pkg)}\s*\\?$", f"Missing font package: {font_pkg}")

        # Minimal runtime essentials MUST remain installed
        for req_pkg in (
            "ca-certificates",
            "curl",
            "tar",
            "gzip",
            "bzip2",
            "xz-utils",
            "zstd",
            "unzip",
            "xdg-utils",
            "desktop-file-utils",
            "hicolor-icon-theme",
            "foot",
            "at-spi2-core",
            "dbus-x11",
            "python3-gi",
            "gir1.2-atspi-2.0",
            "wl-clipboard",
            "procps",
            "iproute2",
            "iptables",
            "python3",
            "python3-openpyxl",
            "sudo",
        ):
            self.assertRegex(content, rf"(?m)^\s+{re.escape(req_pkg)}\s*\\?$", f"Missing essential package: {req_pkg}")

        # Heavy removed packages & legacy items MUST NOT appear in Containerfile
        for removed in (
            "eog",
            "gnome-text-editor",
            "papers",
            "adwaita-icon-theme",
            "adwaita-icon-theme-legacy",
            "librsvg2-common",
            "xdg-desktop-portal",
            "xdg-desktop-portal-gtk",
            "qtwayland5",
            "qt6-wayland",
            "qt5ct",
            "qt6ct",
            "adwaita-qt",
            "adwaita-qt6",
            "pulseaudio",
            "pulseaudio-utils",
            "chromium",
            "nautilus",
            "xwayland-satellite",
            "pcmanfm",
            "canvas.html",
            "git-credential-hi0",
            "app-catalog.json",
            "capability-packs.json",
            "hi0-capability",
            "hi0-install-app",
            "hi0-uninstall-app",
            "hi0-app-installer.desktop",
        ):
            self.assertNotIn(removed, content.lower(), f"Removed item still in Containerfile: {removed}")

        # Universal pure-Wayland defaults written to /etc/environment (without static GSK_RENDERER)
        for env_var in (
            "GDK_BACKEND=wayland",
            "QT_QPA_PLATFORM=wayland",
            "ELECTRON_OZONE_PLATFORM_HINT=wayland",
            "MOZ_ENABLE_WAYLAND=1",
            "SDL_VIDEODRIVER=wayland",
            "SAL_USE_VCLPLUGIN=gtk3",
        ):
            self.assertIn(env_var, content, f"Missing {env_var} in /etc/environment")
        self.assertIn("/etc/environment", content)

        # Required runtime files still copied & hi0-app linked from /usr/local/lib/hi0/hi0_app.py
        self.assertIn("COPY guest_launcher.py /usr/local/lib/hi0/guest_launcher.py", content)
        self.assertIn("COPY hi0_guest /usr/local/lib/hi0/hi0_guest", content)
        self.assertIn("COPY hi0_app.py /usr/local/lib/hi0/hi0_app.py", content)
        self.assertIn("ln -sfn /usr/local/lib/hi0/hi0_app.py /usr/local/bin/hi0-app", content)
        self.assertIn("COPY configs/hi0-app.css /usr/local/lib/hi0/themes/hi0-app.css", content)

        # Deleted files must not exist on disk
        for deleted_rel in (
            "app-catalog.json",
            "capability-packs.json",
            "hi0-capability",
            "hi0-install-app",
            "hi0-uninstall-app",
            "canvas.html",
            "git-credential-hi0",
            os.path.join("hi0_guest", "browser_tabs.py"),
            os.path.join("configs", "pcmanfm.conf"),
            os.path.join("configs", "hi0-app-installer.desktop"),
            os.path.join("tests", "test_capability_packs.py"),
        ):
            self.assertFalse(
                os.path.exists(os.path.join(CONTAINER_DIR, deleted_rel)),
                f"Removed file should be deleted: {deleted_rel}",
            )

        with open(PROFILE_SH, "r", encoding="utf-8") as f:
            profile_text = f.read()
        self.assertIn("umask 0022", profile_text)
        self.assertNotIn("umask 0002", profile_text)
        self.assertNotIn("shelluser", profile_text)
        for env_key in (
            "GDK_BACKEND=",
            "QT_QPA_PLATFORM=",
            "ELECTRON_OZONE_PLATFORM_HINT=\"${ELECTRON_OZONE_PLATFORM_HINT:-wayland}\"",
            "MOZ_ENABLE_WAYLAND=",
            "SDL_VIDEODRIVER=",
            "SAL_USE_VCLPLUGIN=",
            "GSK_RENDERER=",
        ):
            self.assertIn(env_key, profile_text)
        self.assertIn("/usr/lib/*/dri", profile_text)

        with open(MIMEAPPS, "r", encoding="utf-8") as f:
            mime_text = f.read()
        self.assertNotIn("Nautilus", mime_text)
        self.assertNotIn("hi0-app-installer", mime_text)

    def test_entrypoint_plan_a_setpriv_cap_drop_wayland_env_and_no_replays(self) -> None:
        res = subprocess.run(["sh", "-n", ENTRYPOINT_SH], capture_output=True, text=True, timeout=10)
        self.assertEqual(res.returncode, 0, f"entrypoint.sh syntax check failed: {res.stderr}")

        with open(ENTRYPOINT_SH, "r", encoding="utf-8") as f:
            text = f.read()

        # Unified guiuser: zero shelluser, zero hi0ws, zero chmod 2775, zero legacy chromium/git-credential
        self.assertNotIn("shelluser", text)
        self.assertNotIn("hi0ws", text)
        self.assertNotIn("chmod 2775", text)
        self.assertNotIn("gid=2000", text)
        self.assertNotIn("umask=002", text)
        self.assertIn("uid=1000,gid=1000,umask=022", text)
        self.assertNotIn("git-credential-hi0", text)
        self.assertNotIn("/etc/chromium", text)
        self.assertNotIn("HI0_CHROMIUM_", text)
        self.assertNotIn("xwayland-satellite", text)

        # Removed replay blocks & deleted services
        self.assertNotIn("apps.json", text)
        self.assertNotIn("capabilities.json", text)
        self.assertNotIn("hi0-install-app", text)
        self.assertNotIn("hi0-capability", text)
        self.assertNotIn("hi0-app-replay.log", text)
        self.assertNotIn("hi0-capability-replay.log", text)
        self.assertNotIn("pulseaudio", text)
        self.assertNotIn("xdg-desktop-portal", text)

        # /opt/hi0-apps stays root-owned; /opt/hi0-apps/user is owned by guiuser:guiuser
        self.assertIn("safe_chown root:root", text)
        self.assertNotIn("/opt/hi0-apps/user/debs", text)
        root_chown_block = text[text.index("safe_chown root:root") : text.index("safe_chmod 0755")]
        self.assertNotIn("/opt/hi0-apps/user", root_chown_block)
        self.assertRegex(text, r"safe_chown guiuser:guiuser\s*\\\s*\n\s*/opt/hi0-apps/user\b")

        # Root-on-reboot symlink hardening preserved
        self.assertIn("path_has_no_symlinks()", text)
        self.assertNotIn("touch /opt/hi0-apps/user/dotfiles/", text)
        self.assertIn("safe_ensure_user_file 0600", text)
        self.assertIn("safe_chmod 0755", text)
        self.assertIn("safe_chmod 0700", text)
        self.assertIn("safe_chmod 0600", text)
        self.assertNotRegex(text, r"(?m)^\s*chgrp\s+guiuser\b")
        self.assertIn('chgrp -h guiuser "$ws_dir"', text)
        self.assertIn('[ ! -L "$ws_dir" ] && path_has_no_symlinks "$ws_dir"', text)
        self.assertIn('[ ! -L "$_bookmarks" ] && path_has_no_symlinks "$_bookmarks"', text)
        self.assertIn("os.replace(tmp_path, gpu_json)", text)

        # Boot firewall still runs as root before dropping capabilities
        fw_idx = text.index("/usr/local/bin/hi0-firewall.sh")
        setpriv_idx = text.index("setpriv --reuid=1000")
        self.assertLess(fw_idx, setpriv_idx)

        # Plan A: `exec setpriv` drops uid/gid AND CAP_NET_ADMIN/CAP_NET_RAW ON PID 1 ITSELF
        # WITHOUT `--no-new-privs` (so even PID 1 cannot retain net_admin/net_raw against ptrace).
        expected_setpriv_prefix = (
            "exec setpriv --reuid=1000 --regid=1000 --init-groups "
            "--inh-caps=-net_admin,-net_raw --bounding-set=-net_admin,-net_raw -- "
        )
        self.assertIn(f"{expected_setpriv_prefix}tini -s -- /bin/sh /run/hi0-gui-session.sh", text)
        self.assertIn(f"{expected_setpriv_prefix}python3 -c '", text)
        self.assertNotIn("exec tini -s -- setpriv", text)
        self.assertNotIn("exec python3 -c", text)
        self.assertNotIn("--no-new-privs", text)

        # Persistent uv environment vars + universal pure-Wayland defaults + dynamic GSK_RENDERER=cairo
        for line in (
            "export USER=guiuser",
            "export LOGNAME=guiuser",
            "export UV_TOOL_DIR=/opt/hi0-apps/user/uv/tools",
            "export UV_TOOL_BIN_DIR=/opt/hi0-apps/user/bin",
            "export UV_CACHE_DIR=/opt/hi0-apps/user/uv/cache",
            "export GDK_BACKEND=wayland",
            "export QT_QPA_PLATFORM=wayland",
            "export ELECTRON_OZONE_PLATFORM_HINT=wayland",
            "export MOZ_ENABLE_WAYLAND=1",
            "export SDL_VIDEODRIVER=wayland",
            "export SAL_USE_VCLPLUGIN=gtk3",
        ):
            self.assertIn(line, text)
        self.assertIn("/usr/lib/*/dri", text)
        self.assertIn("export GSK_RENDERER=cairo", text)
        self.assertNotRegex(text, r"(?m)^export GSK_RENDERER=cairo$")

        # Session sets umask 0022 and wraps PID 1 zombie reaper
        self.assertRegex(text, r"<<'HI0_GUI_SESSION_EOF'\s*set -eu\s+umask 0022\b")
        self.assertIn("chmod 0755 /run/hi0-gui-session.sh", text)
        self.assertIn("os.waitpid(-1, 0)", text)
        self.assertIn("/run/hi0-gui-session.sh", text)

    def test_entrypoint_symlink_helpers_refuse_leaf_and_parent_symlinks(self) -> None:
        with open(ENTRYPOINT_SH, "r", encoding="utf-8") as f:
            text = f.read()
        marker_start = "# Symlink-safe helpers for root boot operations"
        marker_end = "# WSL2 mode:"
        start_idx = text.index(marker_start)
        end_idx = text.index(marker_end)
        helpers_src = text[start_idx:end_idx]

        with tempfile.TemporaryDirectory() as tmp:
            base = os.path.realpath(tmp)
            outside = os.path.join(base, "outside")
            outside_bin = os.path.join(outside, "bin")
            os.makedirs(outside_bin, exist_ok=True)
            os.chmod(outside_bin, 0o700)

            victim = os.path.join(outside, "root-secret")
            with open(victim, "w", encoding="utf-8") as f:
                f.write("DO_NOT_TOUCH")
            os.chmod(victim, 0o700)

            user_root = os.path.join(base, "user")
            dotfiles_dir = os.path.join(user_root, "dotfiles")
            os.makedirs(dotfiles_dir, exist_ok=True)

            # Leaf symlink: dotfiles/gitconfig -> victim
            symlinked_file = os.path.join(dotfiles_dir, "gitconfig")
            os.symlink(victim, symlinked_file)
            # Parent symlink: user/npm-global -> outside
            symlinked_parent = os.path.join(user_root, "npm-global")
            os.symlink(outside, symlinked_parent)
            # Safe normal paths
            normal_dir = os.path.join(user_root, "python", "bin")
            normal_file = os.path.join(dotfiles_dir, "npmrc")

            script = (
                "set -eu\n"
                + helpers_src
                + f'\nsafe_mkdir "{symlinked_parent}/newdir" "{normal_dir}"\n'
                + f'safe_chmod 0755 "{symlinked_parent}/bin" "{normal_dir}"\n'
                + f'safe_ensure_user_file 0600 "{symlinked_file}" "{normal_file}"\n'
                + f'safe_chmod 0600 "{symlinked_file}"\n'
            )
            res = subprocess.run(["sh", "-c", script], capture_output=True, text=True, timeout=10)
            self.assertEqual(res.returncode, 0, res.stderr)

            # Planted leaf symlink & parent symlink targets MUST remain untouched
            with open(victim, "r", encoding="utf-8") as f:
                self.assertEqual(f.read(), "DO_NOT_TOUCH")
            self.assertEqual(stat.S_IMODE(os.lstat(victim).st_mode), 0o700)
            self.assertEqual(stat.S_IMODE(os.lstat(outside_bin).st_mode), 0o700)
            self.assertFalse(os.path.exists(os.path.join(outside, "newdir")))

            # Normal non-symlink paths MUST be created and chmodded properly
            self.assertTrue(os.path.isdir(normal_dir) and not os.path.islink(normal_dir))
            self.assertEqual(stat.S_IMODE(os.lstat(normal_dir).st_mode), 0o755)
            self.assertTrue(os.path.isfile(normal_file) and not os.path.islink(normal_file))
            self.assertEqual(stat.S_IMODE(os.lstat(normal_file).st_mode), 0o600)


if __name__ == "__main__":
    unittest.main()
