import base64
import contextlib
import errno
import io
import json
import os
import re
import stat
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from pathlib import Path
from unittest import mock

CONTAINER_DIR = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
if CONTAINER_DIR not in sys.path:
    sys.path.insert(0, CONTAINER_DIR)

from hi0_guest import boot_setup

CONTAINERFILE = os.path.join(CONTAINER_DIR, "Containerfile")
ENTRYPOINT_SH = os.path.join(CONTAINER_DIR, "entrypoint.sh")
BOOT_SETUP_PY = os.path.join(CONTAINER_DIR, "hi0_guest", "boot_setup.py")
FIREWALL_PY = os.path.join(CONTAINER_DIR, "firewall.py")
PROFILE_SH = os.path.join(CONTAINER_DIR, "configs", "hi0-profile.sh")
GTK3_INI = os.path.join(CONTAINER_DIR, "configs", "gtk-settings.ini")
GTK4_INI = os.path.join(CONTAINER_DIR, "configs", "gtk-4.0-settings.ini")
GTK4_DARK_CSS = os.path.join(CONTAINER_DIR, "configs", "gtk-4.0-dark.css")
GTK4_LIGHT_CSS = os.path.join(CONTAINER_DIR, "configs", "gtk-4.0-light.css")


class TestContainerScriptsHardening(unittest.TestCase):
    def test_containerfile_plan_a_tini_slimming_uv_sudo_and_dead_files_removed(
        self,
    ) -> None:
        with open(CONTAINERFILE, encoding="utf-8") as f:
            content = f.read()

        # Plan A: passwordless sudo for guiuser with proxy env_keep, validated with visudo -cf
        self.assertRegex(content, r"(?m)^\s+sudo\s*\\?$")
        self.assertRegex(content, r"(?m)^\s+tini\s*\\?$")
        self.assertIn("guiuser ALL=(ALL:ALL) NOPASSWD: ALL", content)
        self.assertIn("Defaults env_keep +=", content)
        self.assertIn("/etc/sudoers.d/hi0-guiuser", content)
        self.assertIn("chmod 0440 /etc/sudoers.d/hi0-guiuser", content)
        self.assertIn("chown root:root /etc/sudoers.d/hi0-guiuser", content)
        self.assertIn("visudo -cf /etc/sudoers.d/hi0-guiuser", content)

        # Unified unprivileged user guiuser (UID 1000, private primary group guiuser GID 1000)
        self.assertIn("groupadd --gid 1000 guiuser", content)
        self.assertIn(
            "useradd --uid 1000 --gid 1000 --create-home --shell /bin/bash guiuser",
            content,
        )
        self.assertNotIn("shelluser", content)
        self.assertNotIn("hi0ws", content)

        # /opt/hi0-apps system dirs stay root-owned, while /opt/hi0-apps/user is owned by guiuser:guiuser
        self.assertIn("chown root:root /opt/hi0-apps", content)
        self.assertIn("chown -R guiuser:guiuser /opt/hi0-apps/user", content)
        self.assertNotIn("/var/lib/hi0-browser-profile", content)

        # CRITICAL arm64 Mesa/LLVM fix: dpkg exclude applied during base apt-get install and DELETED afterward
        copy_idx = content.index(
            "COPY configs/dpkg-hi0-wland /etc/dpkg/dpkg.cfg.d/hi0-wland"
        )
        rm_idx = content.index("/etc/dpkg/dpkg.cfg.d/hi0-wland", copy_idx + 1)
        self.assertRegex(
            content, r"rm -rf /var/lib/apt/lists/\*\s+/etc/dpkg/dpkg\.cfg\.d/hi0-wland"
        )
        self.assertGreater(rm_idx, copy_idx)

        # Base image pinned to an immutable multi-arch SHA-256 digest
        self.assertRegex(
            content,
            r"(?m)^FROM docker\.io/library/debian:trixie-slim@sha256:[0-9a-f]{64}$",
        )

        # Preinstalled multi-arch wlandr with per-arch SHA-256 verification before extraction
        wlandr_start = content.index("pithings/wland")
        uv_start = content.index("astral-sh/uv")
        wlandr_block = content[wlandr_start:uv_start]
        self.assertRegex(wlandr_block, r'wlandr_sha256="[0-9a-f]{64}"')
        self.assertEqual(
            len(re.findall(r'wlandr_sha256="[0-9a-f]{64}"', wlandr_block)), 2
        )
        wlandr_sha_idx = wlandr_block.index(
            "printf '%s  %s\\n' \"$wlandr_sha256\" /tmp/wlandr-dl/wlandr.tar.gz | sha256sum -c -"
        )
        wlandr_tar_idx = wlandr_block.index(
            "tar -xzf /tmp/wlandr-dl/wlandr.tar.gz -C /tmp/wlandr-dl"
        )
        self.assertLess(wlandr_sha_idx, wlandr_tar_idx)

        # Preinstalled multi-arch uv & uvx with SHA-256 verification
        self.assertIn("astral-sh/uv/releases/download/", content)
        self.assertIn("aarch64-unknown-linux-gnu", content)
        self.assertIn("x86_64-unknown-linux-gnu", content)
        self.assertIn("sha256sum -c -", content)
        self.assertIn('install -m 0755 "$uv_bin" /usr/local/bin/uv', content)
        self.assertIn('install -m 0755 "$uvx_bin" /usr/local/bin/uvx', content)

        # Fonts MUST remain untouched
        for font_pkg in (
            "fonts-noto-cjk",
            "fonts-dejavu-core",
            "fonts-inter",
            "fonts-jetbrains-mono",
            "fonts-noto-color-emoji",
        ):
            self.assertRegex(
                content,
                rf"(?m)^\s+{re.escape(font_pkg)}\s*\\?$",
                f"Missing font package: {font_pkg}",
            )

        # Minimal runtime essentials MUST remain installed (including tini; python3-openpyxl removed)
        for req_pkg in (
            "ca-certificates",
            "curl",
            "git",
            "jq",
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
            "sudo",
            "tini",
        ):
            self.assertRegex(
                content,
                rf"(?m)^\s+{re.escape(req_pkg)}\s*\\?$",
                f"Missing essential package: {req_pkg}",
            )

        # Removed packages, dead relays, Qt/SDK CSS, mimeapps, duplicate default theme copies MUST NOT appear
        for removed in (
            "python3-openpyxl",
            "hi0-browser-profile",
            "mimeapps.list",
            "hi0_docker_proxy.py",
            "hi0_hostfs_fuse.py",
            "qt-light.qss",
            "qt-dark.qss",
            "hi0-app.css",
            "configs/foot.ini",
            "configs/gtk.css",
            "configs/gtk-4.0.css",
            "eog",
            "gnome-text-editor",
            "papers",
            "adwaita-icon-theme",
            "xdg-desktop-portal",
            "qtwayland5",
            "qt6-wayland",
            "pulseaudio",
            "chromium",
            "nautilus",
            "xwayland-satellite",
        ):
            self.assertNotIn(
                removed,
                content.lower(),
                f"Removed item still in Containerfile: {removed}",
            )

        # Default dark configs installed from -dark variants without duplicate COPY layers
        self.assertIn("configs/foot-dark.ini", content)
        self.assertIn("foot-dark.ini /etc/xdg/foot/foot.ini", content)
        self.assertIn("foot-dark.ini /home/guiuser/.config/foot/foot.ini", content)
        self.assertIn("configs/gtk-dark.css", content)
        self.assertIn("gtk-dark.css /etc/gtk-3.0/gtk.css", content)
        self.assertIn("gtk-dark.css /home/guiuser/.config/gtk-3.0/gtk.css", content)
        self.assertIn("configs/gtk-4.0-dark.css", content)
        self.assertIn("gtk-4.0-dark.css /etc/gtk-4.0/gtk.css", content)
        self.assertIn("gtk-4.0-dark.css /home/guiuser/.config/gtk-4.0/gtk.css", content)

        # Layer budget: consolidated Containerfile must stay below 15 RUN + COPY instructions
        layer_count = sum(
            1
            for line in content.splitlines()
            if line.lstrip().startswith(("RUN ", "COPY "))
        )
        self.assertLess(
            layer_count, 15, f"Expected < 15 RUN/COPY layers, got {layer_count}"
        )

        # Required runtime files still copied, hi0-app linked, bookmarks seeded, and bytecode precompiled
        self.assertIn("'file:///workspace/.desktop Desktop Themes'", content)
        copy_scripts = (
            "COPY guest_launcher.py hi0_app.py firewall.py /usr/local/lib/hi0/"
        )
        copy_pkg = "COPY hi0_guest /usr/local/lib/hi0/hi0_guest"
        compile_cmd = "python3 -m compileall -q /usr/local/lib/hi0"
        self.assertIn(copy_scripts, content)
        self.assertIn(copy_pkg, content)
        self.assertIn(
            "ln -sfn /usr/local/lib/hi0/hi0_app.py /usr/local/bin/hi0-app", content
        )
        self.assertIn(compile_cmd, content)
        compile_idx = content.index(compile_cmd)
        self.assertGreater(compile_idx, content.index(copy_scripts))
        self.assertGreater(compile_idx, content.index(copy_pkg))
        self.assertNotIn("chown -R guiuser:guiuser /usr/local/lib/hi0", content)
        self.assertNotIn("chown -R hi0launcher", content)

        # Deleted files must not exist on disk
        for deleted_rel in (
            "Containerfile.cloud",
            "hi0_hostfs_fuse.py",
            "hi0_docker_proxy.py",
            os.path.join("hi0_guest", "cdp_bridge.py"),
            os.path.join("configs", "mimeapps.list"),
            os.path.join("configs", "qt.qss"),
            os.path.join("configs", "qt-light.qss"),
            os.path.join("configs", "qt-dark.qss"),
            os.path.join("configs", "hi0-app.css"),
            os.path.join("configs", "foot.ini"),
            os.path.join("configs", "gtk.css"),
            os.path.join("configs", "gtk-4.0.css"),
            os.path.join("tests", "test_docker_proxy.py"),
            os.path.join("tests", "test_hostfs_fuse.py"),
        ):
            self.assertFalse(
                os.path.exists(os.path.join(CONTAINER_DIR, deleted_rel)),
                f"Removed file should be deleted: {deleted_rel}",
            )

        # GTK settings must use Papirus-Dark + Bibata-Modern-Classic and disable animations & cursor blink
        for ini_path in (GTK3_INI, GTK4_INI):
            with open(ini_path, encoding="utf-8") as f:
                ini_text = f.read()
            self.assertIn("gtk-icon-theme-name=Papirus-Dark", ini_text)
            self.assertIn("gtk-cursor-theme-name=Bibata-Modern-Classic", ini_text)
            self.assertNotIn("gtk-icon-theme-name=Adwaita", ini_text)
            self.assertIn("gtk-enable-animations=0", ini_text)
            self.assertIn("gtk-cursor-blink=0", ini_text)
            self.assertNotIn("gtk-cursor-blink-time", ini_text)

        # GTK4 CSS themes must omit button transitions and CPU-blurred popover box-shadows
        for css_path in (GTK4_DARK_CSS, GTK4_LIGHT_CSS):
            with open(css_path, encoding="utf-8") as f:
                css_text = f.read()
            button_match = re.search(r"(?m)^button\s*\{([^}]*)\}", css_text)
            self.assertIsNotNone(button_match, f"Missing button rule in {css_path}")
            assert button_match is not None
            self.assertNotIn("transition:", button_match.group(1))
            popover_match = re.search(
                r"(?m)^popover\s*>\s*contents\s*\{([^}]*)\}", css_text
            )
            self.assertIsNotNone(
                popover_match, f"Missing popover > contents rule in {css_path}"
            )
            assert popover_match is not None
            self.assertIn("box-shadow: none;", popover_match.group(1))
            self.assertIn("border: 1px solid", popover_match.group(1))

    def test_profile_sh_syntax_unified_python_no_docker_and_proxy_propagation(
        self,
    ) -> None:
        res = subprocess.run(
            ["sh", "-n", PROFILE_SH],
            check=False,
            capture_output=True,
            text=True,
            timeout=10,
        )
        self.assertEqual(
            res.returncode, 0, f"hi0-profile.sh syntax check failed: {res.stderr}"
        )

        with open(PROFILE_SH, encoding="utf-8") as f:
            profile_text = f.read()
        self.assertIn("umask 0022", profile_text)
        self.assertNotIn("DOCKER_HOST", profile_text)
        self.assertNotIn("hi0-docker", profile_text)
        self.assertNotIn("py-tools", profile_text)
        self.assertIn('export PYTHONUSERBASE="$HI0_USER_APPS_DIR/python"', profile_text)
        self.assertIn("/run/hi0-proxy.env", profile_text)

        # Live shell test: sourcing hi0-profile.sh with HI0_EGRESS_PROXY_URL sets upper & lower proxy vars
        env = {
            "PATH": os.environ.get("PATH", "/usr/bin:/bin"),
            "HOME": "/tmp",
            "HI0_EGRESS_PROXY_URL": "http://192.168.64.1:48085",
        }
        probe = subprocess.run(
            [
                "sh",
                "-c",
                (
                    f'. "{PROFILE_SH}" && printf "%s|%s|%s|%s|%s|%s|%s|%s" '
                    '"$HTTP_PROXY" "$HTTPS_PROXY" "$ALL_PROXY" "$NO_PROXY" '
                    '"$http_proxy" "$https_proxy" "$all_proxy" "$no_proxy"'
                ),
            ],
            check=False,
            env=env,
            capture_output=True,
            text=True,
            timeout=10,
        )
        self.assertEqual(probe.returncode, 0, probe.stderr)
        parts = probe.stdout.split("|")
        self.assertEqual(len(parts), 8)
        for idx in (0, 1, 2, 4, 5, 6):
            self.assertEqual(parts[idx], "http://192.168.64.1:48085")
        self.assertIn("127.0.0.1", parts[3])
        self.assertEqual(parts[3], parts[7])

    def test_entrypoint_plan_a_sys_admin_drop_proxy_wsl_cgroup_and_cleanup(
        self,
    ) -> None:
        res = subprocess.run(
            ["sh", "-n", ENTRYPOINT_SH],
            check=False,
            capture_output=True,
            text=True,
            timeout=10,
        )
        self.assertEqual(
            res.returncode, 0, f"entrypoint.sh syntax check failed: {res.stderr}"
        )

        with open(ENTRYPOINT_SH, encoding="utf-8") as f:
            text = f.read()
        with open(BOOT_SETUP_PY, encoding="utf-8") as f:
            boot_text = f.read()
        with open(FIREWALL_PY, encoding="utf-8") as f:
            fw_text = f.read()

        # Removed dead items
        for dead in (
            "shelluser",
            "hi0ws",
            "gsettings",
            "/run/hi0-docker",
            "py-tools",
            "xwayland-satellite",
            "pulseaudio",
        ):
            self.assertNotIn(
                dead, text, f"Dead reference still in entrypoint.sh: {dead}"
            )

        # Thin entrypoint wrapper: two python3 -I calls (synchronous boot_setup.main() and
        # detached WSL2 ensure_wsl_ldconfig() helper), --refresh-if-changed firewall call,
        # zero su calls, zero per-path shell fork helpers, and no duplicate proxy env Python block
        self.assertEqual(text.count("python3 -I"), 2)
        self.assertIn("import boot_setup; boot_setup.main()", text)
        self.assertIn("import boot_setup; boot_setup.ensure_wsl_ldconfig()", text)
        self.assertIn("/usr/local/bin/hi0-firewall.sh --refresh-if-changed", text)
        fw_blk = "#" + text.split("# Apply egress LAN", 1)[1].split("cat >/run", 1)[0]
        self.assertNotIn("|| true", fw_blk)
        with tempfile.TemporaryDirectory() as fw_tmp:
            fw, run = Path(fw_tmp) / "fw.sh", subprocess.run
            fw_src = fw_blk.replace("/usr/local/bin/hi0-firewall.sh", str(fw))
            for body, opt, rc, tag in (
                (None, "0", 1, "FATAL"),
                ("exit 7", "0", 7, "FATAL"),
                ('echo \'{"ok":false,"firewallActive":false}\'', "0", 1, "FATAL"),
                ('echo \'{"ok":true,"firewallActive":true}\'', "0", 0, ""),
                ("exit 7", "1", 0, "WARNING"),
            ):
                if body:
                    fw.write_text(f"#!/bin/sh\n{body}\n", encoding="utf-8")
                    fw.chmod(0o755)
                env = {**os.environ, "HI0_ALLOW_UNPROTECTED_EGRESS": opt}
                r = run(["sh", "-euc", fw_src], env=env, capture_output=True, text=True)
                self.assertEqual((r.returncode, tag in r.stderr), (rc, True), r.stderr)
        self.assertNotIn("su -s /bin/sh", text)
        self.assertNotIn("safe_mkdir()", text)
        self.assertNotIn("safe_chown()", text)
        self.assertNotIn("safe_chmod()", text)
        self.assertNotIn("ensure_host_group()", text)
        self.assertNotIn("/etc/environment", text)

        # Persistent host-backed user state bound via symlink-safe helpers in boot_setup.py
        self.assertIn("/var/lib/hi0-state", boot_text)
        self.assertIn(
            '("/var/lib/hi0-state/browser-profile", "/var/lib/hi0-browser-profile")',
            boot_text,
        )
        self.assertIn(
            '("/var/lib/hi0-state/config/chromium", "/home/guiuser/.config/chromium")',
            boot_text,
        )
        self.assertIn(
            '("/var/lib/hi0-state/config/foot", "/home/guiuser/.config/foot")',
            boot_text,
        )

        # Unified PYTHONUSERBASE=/opt/hi0-apps/user/python
        self.assertIn("export PYTHONUSERBASE=/opt/hi0-apps/user/python", text)
        self.assertIn("/opt/hi0-apps/user/python/bin", text)

        # Proxy propagation owned by firewall.py and sourced in /run/hi0-gui-session.sh
        self.assertIn("/run/hi0-proxy.env", text)
        self.assertIn("HI0_EGRESS_PROXY_URL", fw_text)
        self.assertIn("/etc/environment", fw_text)
        self.assertIn("/run/hi0-proxy.env", fw_text)
        for pvar in (
            "HTTP_PROXY",
            "HTTPS_PROXY",
            "ALL_PROXY",
            "NO_PROXY",
            "http_proxy",
            "https_proxy",
            "all_proxy",
            "no_proxy",
        ):
            self.assertIn(pvar, fw_text)

        # WSL2 cgroupv2 confinement BEFORE exec setpriv
        self.assertIn("/sys/fs/cgroup/cgroup.controllers", text)
        self.assertIn(
            'HI0_WSL_CGROUP_PATH="${HI0_WSL_CGROUP_PATH:-/hi0-computer}"', text
        )
        cg_write_idx = text.index("cgroup.procs")
        fw_idx = text.index("/usr/local/bin/hi0-firewall.sh --refresh-if-changed")
        setpriv_idx = text.index("exec setpriv --reuid=1000")
        self.assertLess(fw_idx, cg_write_idx)
        self.assertLess(cg_write_idx, setpriv_idx)

        # Plan A: `exec setpriv` drops CAP_NET_ADMIN, CAP_NET_RAW & CAP_SYS_ADMIN ON PID 1 ITSELF
        # WITHOUT `--no-new-privs`, using tini -s -g (with python fallback only if tini is missing)
        expected_setpriv_prefix = (
            "exec setpriv --reuid=1000 --regid=1000 --init-groups "
            "--inh-caps=-net_admin,-net_raw,-sys_admin "
            "--bounding-set=-net_admin,-net_raw,-sys_admin -- "
        )
        self.assertIn(
            f"{expected_setpriv_prefix}tini -s -g -- /bin/sh /run/hi0-gui-session.sh",
            text,
        )
        self.assertIn(f"{expected_setpriv_prefix}python3 -c '", text)
        self.assertIn("os.killpg(child.pid, sig)", text)
        self.assertIn("/usr/local/lib/hi0/hi0_guest/session_supervisor.py", text)
        self.assertIn("HI0_AUTH_PROXY_SHUTDOWN_FD=5", text)
        self.assertIn("export HI0_AUTH_PROXY_WATCH_FD=4", text)
        # UID 1000 PID 1 exec setpriv lines MUST NOT set --no-new-privs (so sudo works)
        for line in text.splitlines():
            if "exec setpriv --reuid=1000" in line:
                self.assertNotIn("--no-new-privs", line)
        # UID 1001 auth proxy MUST enforce --no-new-privs and launch standalone auth_proxy.py
        self.assertIn(
            "setpriv --reuid=1001 --regid=1001 --clear-groups --no-new-privs "
            "--inh-caps=-all --bounding-set=-all -- env "
            "HI0_LAUNCHER_TOKEN_FILE=/run/hi0-launcher.token HI0_LAUNCHER_TOKEN_UNLINK=1",
            text,
        )
        self.assertIn("python3 /usr/local/lib/hi0/hi0_guest/auth_proxy.py", text)

        # Root-on-reboot symlink hardening preserved in boot_setup.py
        self.assertIn("def path_has_no_symlinks(", boot_text)
        self.assertIn("safe_ensure_user_file(0o600", boot_text)
        self.assertIn("os.replace(tmp_path, gpu_json)", boot_text)

    def test_launcher_token_isolated_under_hi0launcher_and_unset_before_tini(
        self,
    ) -> None:
        with open(CONTAINERFILE, encoding="utf-8") as f:
            cf_text = f.read()
        self.assertIn("groupadd --gid 1001 hi0launcher", cf_text)
        self.assertIn(
            "useradd --uid 1001 --gid 1001 --no-create-home --shell /usr/sbin/nologin hi0launcher",
            cf_text,
        )
        self.assertIn("/run/hi0-launcher", cf_text)
        self.assertIn("chown guiuser:hi0launcher /run/hi0-launcher", cf_text)
        self.assertIn("chmod 2750 /run/hi0-launcher", cf_text)

        with open(ENTRYPOINT_SH, encoding="utf-8") as f:
            ep_text = f.read()
        with open(BOOT_SETUP_PY, encoding="utf-8") as f:
            boot_text = f.read()

        # Token ingested from read-only host secret file, WSL stdin, or fallback env into 0600 UID 1001 file
        self.assertIn("/run/hi0-launcher-secrets/token", ep_text)
        self.assertIn("/run/hi0-launcher-secrets/token", boot_text)
        self.assertIn("HI0_LAUNCHER_TOKEN_STDIN", ep_text)
        self.assertIn("/run/hi0-launcher.token", ep_text)
        self.assertIn("/run/hi0-launcher.token", boot_text)
        self.assertIn("os.fchown(fd, LAUNCHER_UID, LAUNCHER_GID)", boot_text)
        self.assertIn("os.fchmod(fd, 0o600)", boot_text)

        # HI0_LAUNCHER_TOKEN MUST be unset BEFORE launching auth proxy and BEFORE exec setpriv --reuid=1000 tini
        unset_idx = ep_text.index("unset HI0_LAUNCHER_TOKEN")
        auth_proxy_idx = ep_text.index(
            "setpriv --reuid=1001 --regid=1001 --clear-groups --no-new-privs"
        )
        tini_idx = ep_text.index("exec setpriv --reuid=1000")
        self.assertLess(unset_idx, auth_proxy_idx)
        self.assertLess(unset_idx, tini_idx)

        # Auth proxy drops all caps, sets --no-new-privs, loads token from file with unlink, and backend enforces SO_PEERCRED UID 1001
        self.assertIn(
            "--no-new-privs --inh-caps=-all --bounding-set=-all -- env HI0_LAUNCHER_TOKEN_FILE=/run/hi0-launcher.token HI0_LAUNCHER_TOKEN_UNLINK=1",
            ep_text,
        )
        self.assertIn("/usr/local/lib/hi0/hi0_guest/auth_proxy.py", ep_text)
        self.assertIn(
            "--unix-socket /run/hi0-launcher/backend.sock --allowed-peer-uid 1001",
            ep_text,
        )

        # Live behavioral test of stage_launcher_token: refuses symlink secret, unlinks symlink dest, atomic 0600 write
        with tempfile.TemporaryDirectory() as tmp:
            secret_target = os.path.join(tmp, "real-secret")
            with open(secret_target, "w", encoding="utf-8") as sf:
                sf.write("evil-symlink-secret\n")
            secret_link = os.path.join(tmp, "secret-link")
            os.symlink(secret_target, secret_link)

            victim = os.path.join(tmp, "victim")
            with open(victim, "w", encoding="utf-8") as vf:
                vf.write("UNTOUCHED")
            dest_token = os.path.join(tmp, "hi0-launcher.token")
            os.symlink(victim, dest_token)

            launcher_dir = os.path.join(tmp, "hi0-launcher")
            with (
                mock.patch.object(os, "geteuid", return_value=0),
                mock.patch.object(os, "fchown") as mock_fchown,
                mock.patch.object(os, "lchown"),
            ):
                written = boot_setup.stage_launcher_token(
                    secret_file=secret_link,
                    stdin_token="stdin-secret-token",
                    dest=dest_token,
                    env_token="env-fallback-token",
                    launcher_dir=launcher_dir,
                    ensure_user=False,
                )
            self.assertTrue(written)
            self.assertFalse(os.path.islink(dest_token))
            self.assertEqual(stat.S_IMODE(os.lstat(dest_token).st_mode), 0o600)
            with open(dest_token, encoding="utf-8") as tf:
                self.assertEqual(tf.read(), "stdin-secret-token\n")
            with open(victim, encoding="utf-8") as vf:
                self.assertEqual(vf.read(), "UNTOUCHED")
            mock_fchown.assert_called_once()
            self.assertEqual(mock_fchown.call_args[0][1:], (1001, 1001))

    def test_entrypoint_symlink_helpers_refuse_leaf_and_parent_symlinks(self) -> None:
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

            symlinked_file = os.path.join(dotfiles_dir, "gitconfig")
            os.symlink(victim, symlinked_file)
            symlinked_parent = os.path.join(user_root, "npm-global")
            os.symlink(outside, symlinked_parent)
            normal_dir = os.path.join(user_root, "python", "bin")
            normal_file = os.path.join(dotfiles_dir, "npmrc")
            valid_link_dst = os.path.join(user_root, "linked-python-bin")

            boot_setup.safe_mkdir(
                f"{symlinked_parent}/newdir",
                f"{symlinked_parent}/trailing_dir/",
                normal_dir,
            )
            boot_setup.safe_chmod(0o755, f"{symlinked_parent}/bin", normal_dir)
            boot_setup.safe_ensure_user_file(0o600, symlinked_file, normal_file)
            boot_setup.safe_chmod(0o600, symlinked_file)

            # Trailing and repeated slashes must not bypass symlink detection
            self.assertFalse(boot_setup.path_has_no_symlinks(f"{symlinked_parent}/"))
            self.assertFalse(boot_setup.path_has_no_symlinks(f"{symlinked_parent}///"))
            self.assertFalse(
                boot_setup.path_has_no_symlinks(f"{symlinked_parent}//newdir/")
            )
            self.assertTrue(boot_setup.path_has_no_symlinks(f"{normal_dir}/"))

            # Root-level paths resolve parent to "/" and terminate cleanly
            self.assertTrue(boot_setup.path_has_no_symlinks("/"))
            self.assertTrue(boot_setup.path_has_no_symlinks("///"))
            self.assertTrue(
                boot_setup.path_has_no_symlinks("/hi0_nonexistent_root_probe")
            )
            self.assertEqual(boot_setup.resolve_parent_dir("/foo"), "/")
            self.assertEqual(boot_setup.resolve_parent_dir("/foo/"), "/")
            self.assertEqual(boot_setup.resolve_parent_dir("/"), "/")

            # Relative paths without slashes must terminate cleanly and still reject symlinks
            prev_cwd = os.getcwd()
            try:
                os.chdir(user_root)
                self.assertFalse(boot_setup.path_has_no_symlinks("npm-global"))
                self.assertFalse(boot_setup.path_has_no_symlinks("npm-global/"))
                self.assertTrue(boot_setup.path_has_no_symlinks("dotfiles"))
                self.assertTrue(boot_setup.path_has_no_symlinks("."))
                self.assertEqual(boot_setup.resolve_parent_dir("dotfiles"), ".")
            finally:
                os.chdir(prev_cwd)

            # link_persist_dir must refuse symlinked parent dirs and allow valid parent dirs
            boot_setup.link_persist_dir(
                normal_dir, f"{symlinked_parent}/persisted_escape"
            )
            boot_setup.link_persist_dir(normal_dir, valid_link_dst)

            # ensure_gtk_bookmark must refuse symlinks and append missing bookmark safely
            symlink_bm = os.path.join(dotfiles_dir, "bookmarks-link")
            os.symlink(victim, symlink_bm)
            self.assertFalse(boot_setup.ensure_gtk_bookmark(symlink_bm))
            real_bm = os.path.join(dotfiles_dir, "bookmarks")
            with open(real_bm, "w", encoding="utf-8") as bf:
                bf.write("file:///workspace Workspace\n")
            self.assertTrue(boot_setup.ensure_gtk_bookmark(real_bm))
            self.assertFalse(boot_setup.ensure_gtk_bookmark(real_bm))
            with open(real_bm, encoding="utf-8") as bf:
                bm_lines = bf.read().splitlines()
            self.assertEqual(
                bm_lines,
                ["file:///workspace Workspace", "file:///host Host Workspace"],
            )

            with open(victim, encoding="utf-8") as f:
                self.assertEqual(f.read(), "DO_NOT_TOUCH")
            self.assertEqual(stat.S_IMODE(os.lstat(victim).st_mode), 0o700)
            self.assertEqual(stat.S_IMODE(os.lstat(outside_bin).st_mode), 0o700)
            self.assertFalse(os.path.exists(os.path.join(outside, "newdir")))
            self.assertFalse(os.path.exists(os.path.join(outside, "trailing_dir")))
            self.assertFalse(os.path.exists(os.path.join(outside, "persisted_escape")))
            self.assertTrue(os.path.islink(valid_link_dst))
            self.assertEqual(os.readlink(valid_link_dst), normal_dir)
            self.assertTrue(
                os.path.isdir(normal_dir) and not os.path.islink(normal_dir)
            )
            self.assertEqual(stat.S_IMODE(os.lstat(normal_dir).st_mode), 0o755)
            self.assertTrue(
                os.path.isfile(normal_file) and not os.path.islink(normal_file)
            )
            self.assertEqual(stat.S_IMODE(os.lstat(normal_file).st_mode), 0o600)

    def test_entrypoint_wsl2_ldconfig_guarded_async_nvidia_smi_and_setpriv_checks(
        self,
    ) -> None:
        res = subprocess.run(
            ["sh", "-n", ENTRYPOINT_SH],
            check=False,
            capture_output=True,
            text=True,
            timeout=10,
        )
        self.assertEqual(
            res.returncode, 0, f"entrypoint.sh syntax check failed: {res.stderr}"
        )

        with open(ENTRYPOINT_SH, encoding="utf-8") as f:
            text = f.read()
        with open(BOOT_SETUP_PY, encoding="utf-8") as f:
            boot_text = f.read()

        # 1. Workspace permission checks & /dev/dxg probe use setpriv instead of PAM su
        self.assertNotIn('"su"', boot_text)
        self.assertNotIn("su -s /bin/sh", boot_text)
        self.assertIn('"setpriv"', boot_text)
        self.assertIn('f"--reuid={GUI_UID}"', boot_text)
        self.assertIn('f"--regid={GUI_GID}"', boot_text)
        self.assertIn('"--init-groups"', boot_text)
        self.assertIn('"runuser"', boot_text)

        # 2. ensure_host_groups skips primary GID 1000, invalid/0 GIDs, and duplicate GIDs
        with (
            mock.patch.object(os, "getgrouplist", return_value=[1000, 44]),
            mock.patch.object(boot_setup.grp, "getgrgid") as mock_getgrgid,
            mock.patch.object(boot_setup.subprocess, "run") as mock_sub_run,
        ):
            mock_sub_run.return_value = subprocess.CompletedProcess([], 0)
            mock_getgrgid.return_value = mock.Mock(gr_name="hi0host_2000")
            added = boot_setup.ensure_host_groups(
                ["", None, "0", "-5", "abc", 1000, "1000", 44, "2000", 2000]
            )
            self.assertEqual(added, [2000])
            self.assertEqual(mock_sub_run.call_count, 1)
            self.assertEqual(
                mock_sub_run.call_args[0][0],
                ["usermod", "-aG", "hi0host_2000", "guiuser"],
            )

        # 3. Live behavioral test of guarded ldconfig in boot_setup.ensure_wsl_ldconfig
        with tempfile.TemporaryDirectory() as tmp:
            real_tmp = os.path.realpath(tmp)
            wsl_lib = os.path.join(real_tmp, "wsl-lib")
            conf_file = os.path.join(real_tmp, "hi0-wsl-gpu.conf")
            cache_file = os.path.join(real_tmp, "ld.so.cache")
            marker_file = os.path.join(real_tmp, "ldconfig.calls")
            os.makedirs(wsl_lib, exist_ok=True)
            stub_cmd = [
                "/bin/sh",
                "-c",
                f'printf "1\\n" >> "{marker_file}"; printf "cache" > "{cache_file}"',
            ]

            def _run_ld_guard() -> int:
                if os.path.exists(marker_file):
                    os.unlink(marker_file)
                boot_setup.ensure_wsl_ldconfig(
                    wsl_lib=wsl_lib,
                    conf_file=conf_file,
                    cache_file=cache_file,
                    ldconfig_cmd=stub_cmd,
                )
                if not os.path.exists(marker_file):
                    return 0
                with open(marker_file, encoding="utf-8") as mf:
                    return len(mf.readlines())

            # First run: conf and cache missing -> ldconfig must run
            self.assertEqual(_run_ld_guard(), 1)

            # Set cache mtime newer than both conf and wsl_lib -> ldconfig must be skipped
            os.utime(wsl_lib, (1_700_000_000, 1_700_000_000))
            os.utime(conf_file, (1_700_000_000, 1_700_000_000))
            os.utime(cache_file, (1_700_000_100, 1_700_000_100))
            self.assertEqual(_run_ld_guard(), 0)

            # Update wsl_lib mtime newer than cache (driver update) -> ldconfig must run
            os.utime(wsl_lib, (1_700_000_200, 1_700_000_200))
            self.assertEqual(_run_ld_guard(), 1)

            # Empty cache file -> ldconfig must run
            with open(cache_file, "w", encoding="utf-8") as cf:
                cf.write("")
            os.utime(cache_file, (1_700_000_300, 1_700_000_300))
            self.assertEqual(_run_ld_guard(), 1)

        # 4. detect_gpu_and_write_json writes software fallback atomically without calling nvidia-smi
        self.assertNotIn("nvidia-smi", boot_text)
        with tempfile.TemporaryDirectory() as tmp:
            real_tmp = os.path.realpath(tmp)
            payload = boot_setup.detect_gpu_and_write_json(
                "auto",
                gpu_dir=real_tmp,
                dxg_path=os.path.join(real_tmp, "no-dxg"),
                wsl_lib_dir=os.path.join(real_tmp, "no-wsl-lib"),
            )
            self.assertEqual(payload["backend"], "software")
            self.assertFalse(payload["active"])
            self.assertIsNone(payload["adapter"])
            with open(os.path.join(real_tmp, "gpu.json"), encoding="utf-8") as gf:
                self.assertEqual(json.load(gf), payload)

        # 5. nvidia-smi runs asynchronously in a detached capability-dropped helper with atomic replace
        self.assertIn(
            "setpriv --reuid=1000 --regid=1000 --init-groups --inh-caps=-all --bounding-set=-all --",
            text,
        )
        self.assertIn("env -u HI0_LAUNCHER_TOKEN -u _HI0_STDIN_LAUNCHER_TOKEN", text)
        self.assertIn('"--query-gpu=name"', text)
        self.assertIn('"--format=csv,noheader"', text)
        self.assertIn("timeout=2.0", text)
        self.assertIn("os.replace(tmp_path, gpu_json)", text)
        self.assertIn("</dev/null >/dev/null 2>&1 &", text)

        # Live behavioral test of the async nvidia-smi helper Python body
        helper_match = re.search(
            r"python3 -c '\n(.*?)\n' /usr/lib/wsl/lib/nvidia-smi",
            text,
            re.DOTALL,
        )
        self.assertIsNotNone(helper_match)
        assert helper_match is not None
        helper_code = helper_match.group(1)

        with tempfile.TemporaryDirectory() as tmp:
            gpu_json = os.path.join(tmp, "gpu.json")
            base_payload = {
                "mode": "auto",
                "available": True,
                "active": True,
                "backend": "d3d12",
                "device": "/dev/dxg",
                "wslLibDir": "/usr/lib/wsl/lib",
                "cudaAvailable": True,
                "adapter": None,
                "reason": None,
            }
            with open(gpu_json, "w", encoding="utf-8") as gf:
                json.dump(base_payload, gf, indent=2)

            # Case A: mock nvidia-smi returns a >120 char adapter name -> truncated and atomically replaced
            long_name = "NVIDIA GeForce RTX 4090 " + ("X" * 130)
            mock_smi = os.path.join(tmp, "nvidia-smi")
            with open(mock_smi, "w", encoding="utf-8") as mf:
                mf.write(f"#!/bin/sh\nprintf '%s\\n' '{long_name}'\n")
            os.chmod(mock_smi, 0o755)

            run_ok = subprocess.run(
                ["python3", "-c", helper_code, mock_smi, gpu_json],
                check=False,
                capture_output=True,
                text=True,
                timeout=10,
            )
            self.assertEqual(run_ok.returncode, 0, run_ok.stderr)
            with open(gpu_json, encoding="utf-8") as gf:
                updated = json.load(gf)
            self.assertEqual(updated["adapter"], long_name[:120])
            self.assertEqual(len(updated["adapter"]), 120)
            for key in (
                "mode",
                "available",
                "active",
                "backend",
                "device",
                "wslLibDir",
                "cudaAvailable",
                "reason",
            ):
                self.assertEqual(updated[key], base_payload[key])

            # Case B: failing nvidia-smi leaves gpu.json intact with adapter=None
            with open(gpu_json, "w", encoding="utf-8") as gf:
                json.dump(base_payload, gf, indent=2)
            with open(mock_smi, "w", encoding="utf-8") as mf:
                mf.write("#!/bin/sh\nexit 1\n")
            os.chmod(mock_smi, 0o755)

            run_fail = subprocess.run(
                ["python3", "-c", helper_code, mock_smi, gpu_json],
                check=False,
                capture_output=True,
                text=True,
                timeout=10,
            )
            self.assertEqual(run_fail.returncode, 0, run_fail.stderr)
            with open(gpu_json, encoding="utf-8") as gf:
                unchanged = json.load(gf)
            self.assertIsNone(unchanged["adapter"])
            self.assertEqual(unchanged, base_payload)

        # 6. seed_and_link_persist_dir preserves guiuser ownership across root copytree seeding
        with tempfile.TemporaryDirectory() as tmp:
            real_tmp = os.path.realpath(tmp)
            src_dir = os.path.join(real_tmp, "persist-gtk3")
            dst_dir = os.path.join(real_tmp, "home-gtk3")
            os.makedirs(dst_dir, exist_ok=True)
            seeded_ini = os.path.join(dst_dir, "settings.ini")
            with open(seeded_ini, "w", encoding="utf-8") as sf:
                sf.write("[Settings]\ngtk-application-prefer-dark-theme=0\n")
            chowned: list[tuple[str, int, int]] = []
            with (
                mock.patch.object(os, "geteuid", return_value=0),
                mock.patch.object(
                    os,
                    "lchown",
                    side_effect=lambda p, u, g: chowned.append((p, u, g)),
                ),
            ):
                boot_setup.seed_and_link_persist_dir(src_dir, dst_dir, 1000, 1000)
            self.assertTrue(os.path.islink(dst_dir))
            self.assertIn(
                (os.path.join(src_dir, "settings.ini"), 1000, 1000),
                chowned,
            )

    def test_gsk_renderer_gated_on_gpu_json_in_entrypoint_and_profile(self) -> None:
        with open(ENTRYPOINT_SH, encoding="utf-8") as f:
            entry_text = f.read()
        with open(PROFILE_SH, encoding="utf-8") as f:
            profile_text = f.read()

        self.assertNotIn("/usr/lib/*/dri", entry_text)
        self.assertNotIn("/usr/lib/*/dri", profile_text)
        self.assertNotIn("python3", profile_text)

        entry_block = re.search(
            r"(_hi0_gpu_active=0\n.*?unset _hi0_gpu_active)",
            entry_text,
            re.DOTALL,
        )
        profile_block = re.search(
            r"(_hi0_gpu_active=0\n.*?unset _hi0_gpu_active)",
            profile_text,
            re.DOTALL,
        )
        self.assertIsNotNone(entry_block)
        self.assertIsNotNone(profile_block)
        assert entry_block is not None
        assert profile_block is not None

        def _eval_snippet(
            snippet: str,
            gpu_json_path: str,
            extra_env: dict[str, str] | None = None,
        ) -> str:
            patched = snippet.replace("/run/hi0-gui/gpu.json", gpu_json_path)
            env = {"PATH": os.environ.get("PATH", "/usr/bin:/bin"), "HOME": "/tmp"}
            if extra_env:
                env.update(extra_env)
            proc = subprocess.run(
                [
                    "sh",
                    "-eu",
                    "-c",
                    f'{patched}\nprintf "%s|%s" "${{GSK_RENDERER-UNSET}}" "${{_hi0_gpu_active-UNSET}}"',
                ],
                check=False,
                env=env,
                capture_output=True,
                text=True,
                timeout=10,
            )
            self.assertEqual(proc.returncode, 0, proc.stderr)
            return proc.stdout

        with tempfile.TemporaryDirectory() as tmp:
            gpu_json = os.path.join(tmp, "gpu.json")

            for label, snippet in (
                ("entrypoint", entry_block.group(1)),
                ("profile", profile_block.group(1)),
            ):
                # Missing gpu.json -> cairo
                self.assertEqual(
                    _eval_snippet(snippet, gpu_json),
                    "cairo|UNSET",
                    f"{label}: missing gpu.json",
                )

                # active: false -> cairo
                with open(gpu_json, "w", encoding="utf-8") as gf:
                    json.dump({"active": False, "backend": "software"}, gf, indent=2)
                self.assertEqual(
                    _eval_snippet(snippet, gpu_json),
                    "cairo|UNSET",
                    f"{label}: active=false",
                )

                # Malformed gpu.json -> cairo
                with open(gpu_json, "w", encoding="utf-8") as gf:
                    gf.write("{broken")
                self.assertEqual(
                    _eval_snippet(snippet, gpu_json),
                    "cairo|UNSET",
                    f"{label}: malformed gpu.json",
                )

                # Symlinked gpu.json pointing to active=true -> cairo
                target = os.path.join(tmp, "real-gpu.json")
                with open(target, "w", encoding="utf-8") as gf:
                    json.dump({"active": True, "backend": "d3d12"}, gf, indent=2)
                os.unlink(gpu_json)
                os.symlink(target, gpu_json)
                self.assertEqual(
                    _eval_snippet(snippet, gpu_json),
                    "cairo|UNSET",
                    f"{label}: symlinked gpu.json",
                )
                os.unlink(gpu_json)

                # Regular file with active: true -> GSK_RENDERER left unset
                with open(gpu_json, "w", encoding="utf-8") as gf:
                    json.dump(
                        {"available": True, "active": True, "backend": "d3d12"},
                        gf,
                        indent=2,
                    )
                self.assertEqual(
                    _eval_snippet(snippet, gpu_json, {"HI0_GPU": "auto"}),
                    "UNSET|UNSET",
                    f"{label}: active=true",
                )

                # HI0_GPU overrides -> cairo
                for mode in ("software", "off", "0", "false", "SOFTWARE"):
                    self.assertEqual(
                        _eval_snippet(snippet, gpu_json, {"HI0_GPU": mode}),
                        "cairo|UNSET",
                        f"{label}: HI0_GPU={mode}",
                    )
                os.unlink(gpu_json)

            # Interactive profile preserves explicit user GSK_RENDERER override
            self.assertEqual(
                _eval_snippet(
                    profile_block.group(1),
                    gpu_json,
                    {"GSK_RENDERER": "gl"},
                ),
                "gl|UNSET",
            )

    def test_containerfile_preseeds_wsl_ldconfig_and_guard_refuses_symlinks(
        self,
    ) -> None:
        with open(CONTAINERFILE, encoding="utf-8") as f:
            content = f.read()

        conf_path = "/etc/ld.so.conf.d/hi0-wsl-gpu.conf"
        self.assertIn(conf_path, content)
        self.assertIn(f"printf '%s\\n' '/usr/lib/wsl/lib' > {conf_path}", content)
        self.assertIn(f"chown root:root {conf_path}", content)
        self.assertIn(f"chmod 0644 {conf_path}", content)
        conf_idx = content.index(f"chmod 0644 {conf_path}")
        ldconfig_match = re.search(r"&&\s+ldconfig\b", content[conf_idx:])
        self.assertIsNotNone(
            ldconfig_match,
            "Containerfile must run ldconfig after pre-seeding hi0-wsl-gpu.conf",
        )

        # Fresh pre-seeded conf + newer cache skips ldconfig; symlink conf is refused
        with tempfile.TemporaryDirectory() as tmp:
            real_tmp = os.path.realpath(tmp)
            wsl_lib = os.path.join(real_tmp, "wsl-lib")
            conf_file = os.path.join(real_tmp, "hi0-wsl-gpu.conf")
            cache_file = os.path.join(real_tmp, "ld.so.cache")
            os.makedirs(wsl_lib, exist_ok=True)
            with open(conf_file, "w", encoding="utf-8") as cf:
                cf.write(f"{wsl_lib}\n")
            with open(cache_file, "wb") as caf:
                caf.write(b"preseeded-cache")
            os.utime(wsl_lib, (1_700_000_000, 1_700_000_000))
            os.utime(conf_file, (1_700_000_000, 1_700_000_000))
            os.utime(cache_file, (1_700_000_100, 1_700_000_100))

            with mock.patch.object(boot_setup.subprocess, "run") as mock_run:
                ran = boot_setup.ensure_wsl_ldconfig(
                    wsl_lib=wsl_lib,
                    conf_file=conf_file,
                    cache_file=cache_file,
                )
                self.assertFalse(ran)
                mock_run.assert_not_called()

            # Symlinked conf_file must never overwrite its target
            victim = os.path.join(real_tmp, "victim.txt")
            with open(victim, "w", encoding="utf-8") as vf:
                vf.write("DO_NOT_TOUCH")
            sym_conf = os.path.join(real_tmp, "sym-gpu.conf")
            os.symlink(victim, sym_conf)
            with mock.patch.object(boot_setup.subprocess, "run") as mock_run:
                mock_run.return_value = subprocess.CompletedProcess([], 0)
                boot_setup.ensure_wsl_ldconfig(
                    wsl_lib=wsl_lib,
                    conf_file=sym_conf,
                    cache_file=cache_file,
                )
            with open(victim, encoding="utf-8") as vf:
                self.assertEqual(vf.read(), "DO_NOT_TOUCH")

    def test_boot_setup_main_skips_ldconfig_and_entrypoint_detaches_it(self) -> None:
        # boot_setup.main() must not invoke ensure_wsl_ldconfig() or expose join timeout knobs
        self.assertFalse(hasattr(boot_setup, "_LDCONFIG_JOIN_TIMEOUT_SEC"))
        with (
            mock.patch.object(boot_setup, "ensure_wsl_ldconfig") as mock_ldconfig,
            mock.patch.object(boot_setup, "setup_wsl_mounts") as mock_mounts,
            mock.patch.object(boot_setup, "setup_filesystem") as mock_fs,
            mock.patch.object(
                boot_setup, "align_workspace_groups_and_permissions"
            ) as mock_align,
            mock.patch.object(boot_setup, "detect_gpu_and_write_json") as mock_gpu,
            mock.patch.object(boot_setup, "stage_launcher_token") as mock_token,
        ):
            boot_setup.main()

        mock_ldconfig.assert_not_called()
        mock_mounts.assert_called_once_with()
        mock_fs.assert_called_once_with()
        mock_align.assert_called_once_with()
        mock_gpu.assert_called_once_with()
        mock_token.assert_called_once_with()

        # entrypoint.sh launches ensure_wsl_ldconfig() asynchronously after token scrubbing,
        # guarded by [ -d /usr/lib/wsl/lib ], with setpriv --no-new-privs, capability drops,
        # token env scrubbing, and a bounded outer timeout, before auth proxy FIFO / UID 1000 drop.
        with open(ENTRYPOINT_SH, encoding="utf-8") as f:
            ep_text = f.read()

        ldconfig_block = re.search(
            r"if \[ -d /usr/lib/wsl/lib \]; then\n(?P<body>.*?)\nfi(?:\n|$)",
            ep_text,
            re.DOTALL,
        )
        self.assertIsNotNone(ldconfig_block)
        assert ldconfig_block is not None
        block_text = ldconfig_block.group("body")

        self.assertIn(
            "setpriv --no-new-privs --inh-caps=-net_admin,-net_raw,-sys_admin "
            "--bounding-set=-net_admin,-net_raw,-sys_admin --",
            block_text,
        )
        self.assertIn(
            "env -u HI0_LAUNCHER_TOKEN -u _HI0_STDIN_LAUNCHER_TOKEN",
            block_text,
        )
        self.assertIn("timeout -k 3 15 python3 -I -c", block_text)
        self.assertIn("import boot_setup; boot_setup.ensure_wsl_ldconfig()", block_text)
        self.assertIn("</dev/null >/dev/null 2>&1 &", block_text)

        scrub_idx = ep_text.index("unset HI0_LAUNCHER_TOKEN _HI0_STDIN_LAUNCHER_TOKEN")
        rc_unset_idx = ep_text.index("unset _boot_setup_rc")
        ldconfig_idx = ldconfig_block.start()
        fifo_idx = ep_text.index("_AUTH_PROXY_PIPE=")
        setpriv_uid1000_idx = ep_text.index("exec setpriv --reuid=1000")
        self.assertLess(scrub_idx, ldconfig_idx)
        self.assertLess(rc_unset_idx, ldconfig_idx)
        self.assertLess(ldconfig_idx, fifo_idx)
        self.assertLess(ldconfig_idx, setpriv_uid1000_idx)

    def test_wsl_mountinfo_parsing_and_umount_skip_or_fallback(self) -> None:
        self.assertEqual(
            boot_setup._unescape_mountinfo_path(r"/mnt/my\040dir\011tab\134040"),
            "/mnt/my dir\ttab\\040",
        )
        self.assertEqual(
            boot_setup._normalize_windows_mount_source(
                r"C:\134work\134my\040dir\134", unescape_procfs=True
            ),
            "C:/work/my dir",
        )
        self.assertEqual(
            boot_setup._normalize_windows_mount_source(r"C:\work\ws\\"),
            "C:/work/ws",
        )
        self.assertEqual(
            boot_setup._normalize_windows_mount_source(r"C:\\"),
            "C:/",
        )
        self.assertEqual(
            boot_setup._normalize_windows_mount_source(r"\\server\share\dir\\"),
            "//server/share/dir",
        )
        self.assertEqual(
            boot_setup._normalize_windows_mount_source("/"),
            "/",
        )

        with tempfile.TemporaryDirectory() as tmp:
            real_tmp = os.path.realpath(tmp)
            ws_dir = os.path.join(real_tmp, "workspace")
            proj_dir = os.path.join(real_tmp, "projects")
            mountinfo = os.path.join(real_tmp, "mountinfo")
            escaped_dir = os.path.join(proj_dir, "my proj").replace(" ", r"\040")
            malformed_dir = os.path.join(proj_dir, "malformed")
            stacked_dir = os.path.join(proj_dir, "stacked")

            # Clean mountinfo: neither workspace nor projects mounted -> 0 umount calls
            with open(mountinfo, "w", encoding="utf-8") as mf:
                mf.write(
                    "22 1 8:1 / / rw,relatime shared:1 - ext4 /dev/sda1 rw\n"
                    f"23 22 0:9 / {escaped_dir} rw,noatime shared:2 - drvfs "
                    r"C:\134my\040work\134x rw,metadata,uid=1000,gid=1000,umask=022"
                    "\n"
                    f"24 22 0:10 / {malformed_dir} rw missing_separator drvfs C:\\x rw\n"
                    f"25 22 0:11 / {stacked_dir} rw - drvfs C:\\134a rw,metadata,uid=1000,gid=1000\n"
                    f"26 22 0:12 / {stacked_dir} rw - drvfs C:\\134b rw,metadata,uid=1000,gid=1000\n"
                )
            parsed = boot_setup._read_mounted_targets(mountinfo)
            self.assertIsNotNone(parsed)
            assert parsed is not None
            self.assertIn("/", parsed)
            root_entry = parsed["/"]
            self.assertIsNotNone(root_entry)
            assert root_entry is not None
            self.assertEqual(root_entry.fs_type, "ext4")
            self.assertEqual(root_entry.mount_source, "/dev/sda1")
            self.assertIn("rw", root_entry.vfs_options)
            self.assertIn("rw", root_entry.super_options)

            proj_entry = parsed[os.path.join(proj_dir, "my proj")]
            self.assertIsNotNone(proj_entry)
            assert proj_entry is not None
            self.assertEqual(proj_entry.fs_type, "drvfs")
            self.assertEqual(proj_entry.mount_source, r"C:\my work\x")
            self.assertIn("metadata", proj_entry.super_options)
            self.assertIn("uid=1000", proj_entry.super_options)
            self.assertIn("gid=1000", proj_entry.super_options)

            # Malformed and stacked entries stay present with unknown (None) metadata
            self.assertIn(malformed_dir, parsed)
            self.assertIsNone(parsed[malformed_dir])
            self.assertIn(stacked_dir, parsed)
            self.assertIsNone(parsed[stacked_dir])

            projects_payload = json.dumps(
                [
                    {"winPath": r"C:\work\alpha", "mountName": "alpha"},
                    {"winPath": r"C:\work\beta", "mountName": "beta", "readOnly": True},
                ]
            ).encode("utf-8")
            env = {
                "HI0_WSL_MODE": "1",
                "HI0_MOUNT_WORKSPACE_B64": base64.b64encode(rb"C:\work\ws").decode(
                    "ascii"
                ),
                "HI0_MOUNT_PROJECTS_B64": base64.b64encode(projects_payload).decode(
                    "ascii"
                ),
            }

            cmds: list[list[str]] = []

            def _record_run(
                cmd: list[str], **_kwargs: object
            ) -> subprocess.CompletedProcess[bytes]:
                cmds.append(list(cmd))
                return subprocess.CompletedProcess(cmd, 0)

            with (
                mock.patch.dict(os.environ, env, clear=False),
                mock.patch.object(
                    boot_setup.subprocess, "run", side_effect=_record_run
                ),
            ):
                boot_setup.setup_wsl_mounts(
                    mountinfo_path=mountinfo,
                    workspace_dir=ws_dir,
                    projects_dir=proj_dir,
                )

            umount_cmds = [c for c in cmds if c[0] == "umount"]
            mount_cmds = [c for c in cmds if c[0] == "mount"]
            self.assertEqual(umount_cmds, [])
            self.assertEqual(len(mount_cmds), 3)

            alpha_target = os.path.join(proj_dir, "alpha")
            beta_target = os.path.join(proj_dir, "beta")

            # Matching active drvfs mounts skip both umount and mount
            with open(mountinfo, "w", encoding="utf-8") as mf:
                mf.write(
                    f"30 22 0:10 / {ws_dir} rw,relatime shared:1 - drvfs "
                    r"C:\134work\134ws\134 rw,metadata,uid=1000,gid=1000,umask=022"
                    "\n"
                    f"31 22 0:11 / {alpha_target} rw - drvfs "
                    "C:/work/alpha/ rw,metadata,uid=1000,gid=1000,umask=022\n"
                    f"32 22 0:12 / {beta_target} ro,noatime - drvfs "
                    r"C:\134work\134beta ro,metadata,uid=1000,gid=1000,umask=022"
                    "\n"
                )
            cmds.clear()
            with (
                mock.patch.dict(os.environ, env, clear=False),
                mock.patch.object(
                    boot_setup.subprocess, "run", side_effect=_record_run
                ),
            ):
                boot_setup.setup_wsl_mounts(
                    mountinfo_path=mountinfo,
                    workspace_dir=ws_dir,
                    projects_dir=proj_dir,
                )
            self.assertEqual(cmds, [])

            # Mismatched active mounts still trigger umount + mount; matching target skips
            with open(mountinfo, "w", encoding="utf-8") as mf:
                mf.write(
                    # ws_dir matches -> skipped
                    f"30 22 0:10 / {ws_dir} rw - drvfs "
                    r"C:\134work\134ws rw,metadata,uid=1000,gid=1000,umask=022"
                    "\n"
                    # alpha_target missing metadata -> umount + mount
                    f"31 22 0:11 / {alpha_target} rw - drvfs "
                    r"C:\134work\134alpha rw,uid=1000,gid=1000"
                    "\n"
                    # beta_target mounted rw instead of ro -> umount + mount
                    f"32 22 0:12 / {beta_target} rw - drvfs "
                    r"C:\134work\134beta rw,metadata,uid=1000,gid=1000"
                    "\n"
                )
            cmds.clear()
            with (
                mock.patch.dict(os.environ, env, clear=False),
                mock.patch.object(
                    boot_setup.subprocess, "run", side_effect=_record_run
                ),
            ):
                boot_setup.setup_wsl_mounts(
                    mountinfo_path=mountinfo,
                    workspace_dir=ws_dir,
                    projects_dir=proj_dir,
                )

            umount_targets = {c[1] for c in cmds if c[0] == "umount"}
            mount_targets = {c[4] for c in cmds if c[0] == "mount"}
            self.assertEqual(umount_targets, {alpha_target, beta_target})
            self.assertEqual(mount_targets, {alpha_target, beta_target})

            # Unreadable/missing mountinfo falls back to unconditional umount + mount
            cmds.clear()
            missing_mountinfo = os.path.join(real_tmp, "no-such-mountinfo")
            self.assertIsNone(boot_setup._read_mounted_targets(missing_mountinfo))
            with (
                mock.patch.dict(os.environ, env, clear=False),
                mock.patch.object(
                    boot_setup.subprocess, "run", side_effect=_record_run
                ),
            ):
                boot_setup.setup_wsl_mounts(
                    mountinfo_path=missing_mountinfo,
                    workspace_dir=ws_dir,
                    projects_dir=proj_dir,
                )

            fallback_umounts = {c[1] for c in cmds if c[0] == "umount"}
            self.assertEqual(fallback_umounts, {ws_dir, alpha_target, beta_target})

            # Direct _mount_drvfs_target mismatch matrix and symlink rejection
            mismatch_cases: list[
                tuple[str, boot_setup._MountInfoEntry | None, bool]
            ] = [
                (
                    "wrong source",
                    boot_setup._MountInfoEntry(
                        "drvfs",
                        r"C:\work\other",
                        frozenset({"rw"}),
                        frozenset({"rw", "metadata", "uid=1000", "gid=1000"}),
                    ),
                    False,
                ),
                (
                    "ro vfs bind for rw target",
                    boot_setup._MountInfoEntry(
                        "drvfs",
                        r"C:\work\ws",
                        frozenset({"ro"}),
                        frozenset({"rw", "metadata", "uid=1000", "gid=1000"}),
                    ),
                    False,
                ),
                (
                    "ro superblock for rw target",
                    boot_setup._MountInfoEntry(
                        "drvfs",
                        r"C:\work\ws",
                        frozenset({"rw"}),
                        frozenset({"ro", "metadata", "uid=1000", "gid=1000"}),
                    ),
                    False,
                ),
                (
                    "rw superblock for ro target",
                    boot_setup._MountInfoEntry(
                        "drvfs",
                        r"C:\work\ws",
                        frozenset({"ro"}),
                        frozenset({"rw", "metadata", "uid=1000", "gid=1000"}),
                    ),
                    True,
                ),
                (
                    "missing uid=1000",
                    boot_setup._MountInfoEntry(
                        "drvfs",
                        r"C:\work\ws",
                        frozenset({"rw"}),
                        frozenset({"rw", "metadata", "uid=0", "gid=1000"}),
                    ),
                    False,
                ),
                (
                    "missing gid=1000",
                    boot_setup._MountInfoEntry(
                        "drvfs",
                        r"C:\work\ws",
                        frozenset({"rw"}),
                        frozenset({"rw", "metadata", "uid=1000", "gid=0"}),
                    ),
                    False,
                ),
                (
                    "missing metadata",
                    boot_setup._MountInfoEntry(
                        "drvfs",
                        r"C:\work\ws",
                        frozenset({"rw"}),
                        frozenset({"rw", "uid=1000", "gid=1000"}),
                    ),
                    False,
                ),
                (
                    "non-drvfs fs_type",
                    boot_setup._MountInfoEntry(
                        "ext4",
                        r"C:\work\ws",
                        frozenset({"rw"}),
                        frozenset({"rw", "metadata", "uid=1000", "gid=1000"}),
                    ),
                    False,
                ),
                ("unknown/stacked entry", None, False),
            ]
            for label, entry, ro in mismatch_cases:
                with self.subTest(case=label):
                    cmds.clear()
                    with mock.patch.object(
                        boot_setup.subprocess, "run", side_effect=_record_run
                    ):
                        rc = boot_setup._mount_drvfs_target(
                            r"C:\work\ws",
                            ws_dir,
                            read_only=ro,
                            mounted_targets={ws_dir: entry},
                        )
                    self.assertEqual(rc, 0)
                    self.assertEqual([c[0] for c in cmds], ["umount", "mount"])

            # Symlinked target is rejected even when mounted_targets has a matching entry
            outside = os.path.join(real_tmp, "outside")
            os.makedirs(outside, exist_ok=True)
            sym_target = os.path.join(real_tmp, "sym-target")
            os.symlink(outside, sym_target)
            matching_entry = boot_setup._MountInfoEntry(
                "drvfs",
                r"C:\work\ws",
                frozenset({"rw"}),
                frozenset({"rw", "metadata", "uid=1000", "gid=1000"}),
            )
            cmds.clear()
            with mock.patch.object(
                boot_setup.subprocess, "run", side_effect=_record_run
            ):
                rc = boot_setup._mount_drvfs_target(
                    r"C:\work\ws",
                    sym_target,
                    read_only=False,
                    mounted_targets={sym_target: matching_entry},
                )
            self.assertEqual(rc, 1)
            self.assertEqual(cmds, [])

    def test_wsl_mounts_bounded_parallel_dedup_fallback_and_error_semantics(
        self,
    ) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            real_tmp = os.path.realpath(tmp)
            ws_dir = os.path.join(real_tmp, "workspace")
            proj_dir = os.path.join(real_tmp, "projects")
            mountinfo = os.path.join(real_tmp, "mountinfo")
            with open(mountinfo, "w", encoding="utf-8") as mf:
                mf.write("22 1 8:1 / / rw - ext4 /dev/sda1 rw\n")

            os.makedirs(proj_dir, exist_ok=True)
            outside = os.path.join(real_tmp, "outside")
            os.makedirs(outside, exist_ok=True)
            os.symlink(outside, os.path.join(proj_dir, "symlinked"))

            projects_payload = json.dumps(
                [
                    {"winPath": r"C:\p\one", "mountName": "one"},
                    {"winPath": r"C:\p\one-dup", "mountName": "one"},
                    {"winPath": r"C:\p\two", "mountName": "two", "readOnly": True},
                    {"winPath": r"C:\p\three", "mountName": "three"},
                    {"winPath": r"C:\p\four", "mountName": "four"},
                    {"winPath": r"C:\p\five", "mountName": "five"},
                    {"winPath": r"C:\p\bad1", "mountName": "../escape"},
                    {"winPath": r"C:\p\bad2", "mountName": ".."},
                    {"winPath": r"C:\p\sym", "mountName": "symlinked"},
                ]
            ).encode("utf-8")
            env = {
                "HI0_WSL_MODE": "1",
                "HI0_MOUNT_WORKSPACE_WIN": r"C:\p\workspace",
                "HI0_MOUNT_PROJECTS_B64": base64.b64encode(projects_payload).decode(
                    "ascii"
                ),
            }

            lock = threading.Lock()
            active = 0
            peak = 0
            mount_calls: list[list[str]] = []

            def _parallel_run(
                cmd: list[str], **_kwargs: object
            ) -> subprocess.CompletedProcess[bytes]:
                nonlocal active, peak
                with lock:
                    mount_calls.append(list(cmd))
                    active += 1
                    peak = max(peak, active)
                try:
                    time.sleep(0.04)
                    # Project "two" fails metadata mount, succeeds on fallback
                    if (
                        cmd[0] == "mount"
                        and cmd[4].endswith("two")
                        and "metadata," in cmd[6]
                    ):
                        return subprocess.CompletedProcess(cmd, 32)
                    # Project "five" fails both metadata and fallback (non-fatal)
                    if cmd[0] == "mount" and cmd[4].endswith("five"):
                        return subprocess.CompletedProcess(cmd, 32)
                    return subprocess.CompletedProcess(cmd, 0)
                finally:
                    with lock:
                        active -= 1

            with (
                mock.patch.dict(os.environ, env, clear=False),
                mock.patch.object(
                    boot_setup.subprocess, "run", side_effect=_parallel_run
                ),
            ):
                boot_setup.setup_wsl_mounts(
                    mountinfo_path=mountinfo,
                    workspace_dir=ws_dir,
                    projects_dir=proj_dir,
                    max_workers=3,
                )

            self.assertGreater(peak, 1, "drvfs mounts must execute concurrently")
            self.assertLessEqual(peak, 3, "drvfs mount concurrency must be bounded")

            # Verify deduplication (only C:\p\one, never C:\p\one-dup), no invalid/symlink targets
            mounted_sources = [c[3] for c in mount_calls if c[0] == "mount"]
            self.assertIn(r"C:\p\one", mounted_sources)
            self.assertNotIn(r"C:\p\one-dup", mounted_sources)
            self.assertNotIn(r"C:\p\bad1", mounted_sources)
            self.assertNotIn(r"C:\p\bad2", mounted_sources)
            self.assertNotIn(r"C:\p\sym", mounted_sources)

            # Verify fallback options preserved for readOnly project "two"
            two_opts = [
                c[6] for c in mount_calls if c[0] == "mount" and c[4].endswith("two")
            ]
            self.assertEqual(
                two_opts,
                [
                    "metadata,uid=1000,gid=1000,umask=022,ro",
                    "uid=1000,gid=1000,umask=022,ro",
                ],
            )

            # Workspace mount failure remains fatal (SystemExit)
            def _ws_fail(
                cmd: list[str], **_kwargs: object
            ) -> subprocess.CompletedProcess[bytes]:
                if cmd[0] == "mount" and cmd[4] == ws_dir:
                    return subprocess.CompletedProcess(cmd, 32)
                return subprocess.CompletedProcess(cmd, 0)

            with (
                mock.patch.dict(os.environ, env, clear=False),
                mock.patch.object(boot_setup.subprocess, "run", side_effect=_ws_fail),
            ):
                with self.assertRaises(SystemExit) as ctx:
                    boot_setup.setup_wsl_mounts(
                        mountinfo_path=mountinfo,
                        workspace_dir=ws_dir,
                        projects_dir=proj_dir,
                    )
                self.assertEqual(ctx.exception.code, 32)

            # Symlinked workspace_dir is rejected before any mount/umount call
            sym_ws = os.path.join(real_tmp, "sym-workspace")
            os.symlink(outside, sym_ws)
            with (
                mock.patch.dict(os.environ, env, clear=False),
                mock.patch.object(boot_setup.subprocess, "run") as mock_run,
            ):
                with self.assertRaises(SystemExit) as ctx:
                    boot_setup.setup_wsl_mounts(
                        mountinfo_path=mountinfo,
                        workspace_dir=sym_ws,
                        projects_dir=proj_dir,
                    )
                self.assertEqual(ctx.exception.code, 1)
                mock_run.assert_not_called()

    def test_boot_setup_routes_all_subprocesses_through_bounded_helper_and_logs_timeouts(
        self,
    ) -> None:
        with open(BOOT_SETUP_PY, encoding="utf-8") as f:
            boot_text = f.read()

        # Every subprocess.run call in boot_setup.py must go through _run_bounded
        self.assertEqual(boot_text.count("subprocess.run("), 1)
        self.assertIn("def _run_bounded(", boot_text)

        # 1. Direct _run_bounded timeout logs command, context, and duration to stderr
        stderr_buf = io.StringIO()
        with (
            mock.patch.object(
                boot_setup.subprocess,
                "run",
                side_effect=subprocess.TimeoutExpired(["mount", "/ws"], 6.0),
            ) as mock_run,
            contextlib.redirect_stderr(stderr_buf),
        ):
            rc, timed_out = boot_setup._run_bounded(
                ["mount", "/ws"],
                timeout=6.0,
                context="target=/ws",
            )
        self.assertEqual(rc, boot_setup._TIMEOUT_EXIT_CODE)
        self.assertTrue(timed_out)
        self.assertEqual(mock_run.call_args.kwargs.get("timeout"), 6.0)
        err_text = stderr_buf.getvalue()
        self.assertIn("[hi0-boot]", err_text)
        self.assertIn("6s", err_text)
        self.assertIn("target=/ws", err_text)
        self.assertIn("mount /ws", err_text)

        # 2. _mount_drvfs_target: umount timeout returns 124 without running mount
        with tempfile.TemporaryDirectory() as tmp:
            target = os.path.join(os.path.realpath(tmp), "ws")
            os.makedirs(target, exist_ok=True)
            seen_cmds: list[list[str]] = []

            def _umount_timeout(
                cmd: list[str], **kwargs: object
            ) -> subprocess.CompletedProcess[bytes]:
                seen_cmds.append(list(cmd))
                self.assertIsNotNone(kwargs.get("timeout"))
                raise subprocess.TimeoutExpired(cmd, float(kwargs["timeout"]))  # type: ignore[arg-type]

            stderr_buf = io.StringIO()
            with (
                mock.patch.object(
                    boot_setup.subprocess, "run", side_effect=_umount_timeout
                ),
                contextlib.redirect_stderr(stderr_buf),
            ):
                rc = boot_setup._mount_drvfs_target(
                    r"C:\work\ws",
                    target,
                    read_only=False,
                    mounted_targets={target: None},
                )
            self.assertEqual(rc, boot_setup._TIMEOUT_EXIT_CODE)
            self.assertEqual([c[0] for c in seen_cmds], ["umount"])
            self.assertIn("umount", stderr_buf.getvalue())

            # 3. _mount_drvfs_target: primary mount timeout skips fallback mount
            seen_cmds.clear()

            def _primary_mount_timeout(
                cmd: list[str], **kwargs: object
            ) -> subprocess.CompletedProcess[bytes]:
                seen_cmds.append(list(cmd))
                self.assertIsNotNone(kwargs.get("timeout"))
                raise subprocess.TimeoutExpired(cmd, float(kwargs["timeout"]))  # type: ignore[arg-type]

            stderr_buf = io.StringIO()
            with (
                mock.patch.object(
                    boot_setup.subprocess, "run", side_effect=_primary_mount_timeout
                ),
                contextlib.redirect_stderr(stderr_buf),
            ):
                rc = boot_setup._mount_drvfs_target(
                    r"C:\work\ws",
                    target,
                    read_only=False,
                    mounted_targets={},
                )
            self.assertEqual(rc, boot_setup._TIMEOUT_EXIT_CODE)
            self.assertEqual(len(seen_cmds), 1)
            self.assertEqual(seen_cmds[0][0], "mount")
            self.assertIn("metadata,", seen_cmds[0][6])
            self.assertIn("mount -t drvfs", stderr_buf.getvalue())

        # 4. ensure_host_groups handles groupadd & usermod timeouts cleanly
        stderr_buf = io.StringIO()
        with (
            mock.patch.object(os, "getgrouplist", return_value=[1000]),
            mock.patch.object(
                boot_setup.grp,
                "getgrgid",
                side_effect=[KeyError(2001), mock.Mock(gr_name="hi0host_2001")],
            ),
            mock.patch.object(
                boot_setup.subprocess,
                "run",
                side_effect=lambda cmd, **kw: (_ for _ in ()).throw(
                    subprocess.TimeoutExpired(cmd, float(kw["timeout"]))
                ),
            ) as mock_run,
            contextlib.redirect_stderr(stderr_buf),
        ):
            added = boot_setup.ensure_host_groups([2001])
        self.assertEqual(added, [])
        self.assertEqual(mock_run.call_count, 2)
        for call in mock_run.call_args_list:
            self.assertEqual(
                call.kwargs.get("timeout"), boot_setup._USER_GROUP_TIMEOUT_SEC
            )
        self.assertIn("groupadd", stderr_buf.getvalue())
        self.assertIn("usermod", stderr_buf.getvalue())

        # 5. _run_as_guiuser returns timeout exit code and logs diagnostic
        stderr_buf = io.StringIO()
        with (
            mock.patch.object(
                boot_setup.shutil, "which", return_value="/usr/bin/setpriv"
            ),
            mock.patch.object(
                boot_setup.subprocess,
                "run",
                side_effect=subprocess.TimeoutExpired(["setpriv"], 3.0),
            ) as mock_run,
            contextlib.redirect_stderr(stderr_buf),
        ):
            rc = boot_setup._run_as_guiuser(["/bin/true"])
        self.assertEqual(rc, boot_setup._TIMEOUT_EXIT_CODE)
        self.assertEqual(
            mock_run.call_args.kwargs.get("timeout"), boot_setup._PROBE_TIMEOUT_SEC
        )
        self.assertIn("setpriv", stderr_buf.getvalue())

        # 6. ensure_wsl_ldconfig returns False and logs diagnostic on timeout
        with tempfile.TemporaryDirectory() as tmp:
            real_tmp = os.path.realpath(tmp)
            wsl_lib = os.path.join(real_tmp, "wsl-lib")
            conf_file = os.path.join(real_tmp, "hi0-wsl-gpu.conf")
            cache_file = os.path.join(real_tmp, "ld.so.cache")
            os.makedirs(wsl_lib, exist_ok=True)
            stderr_buf = io.StringIO()
            with (
                mock.patch.object(
                    boot_setup.subprocess,
                    "run",
                    side_effect=subprocess.TimeoutExpired(["ldconfig"], 10.0),
                ) as mock_run,
                contextlib.redirect_stderr(stderr_buf),
            ):
                ran = boot_setup.ensure_wsl_ldconfig(
                    wsl_lib=wsl_lib,
                    conf_file=conf_file,
                    cache_file=cache_file,
                )
            self.assertFalse(ran)
            self.assertEqual(
                mock_run.call_args.kwargs.get("timeout"),
                boot_setup._LDCONFIG_TIMEOUT_SEC,
            )
            self.assertIn("ldconfig", stderr_buf.getvalue())

        # 7. _ensure_hi0launcher_user bounds groupadd & useradd and logs timeouts
        stderr_buf = io.StringIO()
        with (
            mock.patch.object(
                boot_setup.pwd, "getpwnam", side_effect=KeyError("hi0launcher")
            ),
            mock.patch.object(
                boot_setup.subprocess,
                "run",
                side_effect=lambda cmd, **kw: (_ for _ in ()).throw(
                    subprocess.TimeoutExpired(cmd, float(kw["timeout"]))
                ),
            ) as mock_run,
            contextlib.redirect_stderr(stderr_buf),
        ):
            boot_setup._ensure_hi0launcher_user()
        self.assertEqual(mock_run.call_count, 2)
        self.assertIn("groupadd", stderr_buf.getvalue())
        self.assertIn("useradd", stderr_buf.getvalue())

        # 8. setfacl timeout in align_workspace_groups_and_permissions does not abort boot
        stderr_buf = io.StringIO()
        with (
            mock.patch.object(
                boot_setup, "_is_safe_dir", side_effect=[True, False, False]
            ),
            mock.patch.object(boot_setup, "ensure_host_groups"),
            mock.patch.object(boot_setup, "_run_as_guiuser", return_value=1),
            mock.patch.object(
                boot_setup.shutil, "which", return_value="/usr/bin/setfacl"
            ),
            mock.patch.object(
                os, "lstat", return_value=mock.Mock(st_gid=1000, st_mode=0o040755)
            ),
            mock.patch.object(os, "chmod"),
            mock.patch.object(os, "geteuid", return_value=1000),
            mock.patch.object(
                boot_setup.subprocess,
                "run",
                side_effect=subprocess.TimeoutExpired(["setfacl"], 5.0),
            ) as mock_run,
            contextlib.redirect_stderr(stderr_buf),
        ):
            boot_setup.align_workspace_groups_and_permissions()
        self.assertEqual(mock_run.call_count, 1)
        self.assertEqual(
            mock_run.call_args.kwargs.get("timeout"), boot_setup._SETFACL_TIMEOUT_SEC
        )
        self.assertIn("setfacl", stderr_buf.getvalue())

    def test_wsl_mounts_timeout_isolation_fatal_vs_non_fatal(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            real_tmp = os.path.realpath(tmp)
            ws_dir = os.path.join(real_tmp, "workspace")
            proj_dir = os.path.join(real_tmp, "projects")
            mountinfo = os.path.join(real_tmp, "mountinfo")
            with open(mountinfo, "w", encoding="utf-8") as mf:
                mf.write("22 1 8:1 / / rw - ext4 /dev/sda1 rw\n")

            projects_payload = json.dumps(
                [
                    {"winPath": r"C:\work\stalled", "mountName": "stalled"},
                    {"winPath": r"C:\work\healthy", "mountName": "healthy"},
                ]
            ).encode("utf-8")
            env = {
                "HI0_WSL_MODE": "1",
                "HI0_SHM_SIZE": "1g",
                "HI0_MOUNT_WORKSPACE_WIN": r"C:\work\ws",
                "HI0_MOUNT_PROJECTS_B64": base64.b64encode(projects_payload).decode(
                    "ascii"
                ),
            }

            # Case A: non-fatal project stalls on subprocess.TimeoutExpired -> skipped, /workspace succeeds
            mounted_targets: list[str] = []

            def _stalled_project_timeout(
                cmd: list[str], **kwargs: object
            ) -> subprocess.CompletedProcess[bytes]:
                self.assertIsNotNone(kwargs.get("timeout"))
                if cmd[0] == "mount" and "/dev/shm" in cmd:
                    raise subprocess.TimeoutExpired(cmd, float(kwargs["timeout"]))  # type: ignore[arg-type]
                if cmd[0] == "mount" and cmd[4].endswith("stalled"):
                    raise subprocess.TimeoutExpired(cmd, float(kwargs["timeout"]))  # type: ignore[arg-type]
                if cmd[0] == "mount":
                    mounted_targets.append(cmd[4])
                return subprocess.CompletedProcess(cmd, 0)

            stderr_buf = io.StringIO()
            with (
                mock.patch.dict(os.environ, env, clear=False),
                mock.patch.object(
                    boot_setup.subprocess, "run", side_effect=_stalled_project_timeout
                ),
                contextlib.redirect_stderr(stderr_buf),
            ):
                boot_setup.setup_wsl_mounts(
                    mountinfo_path=mountinfo,
                    workspace_dir=ws_dir,
                    projects_dir=proj_dir,
                )

            self.assertIn(ws_dir, mounted_targets)
            self.assertIn(os.path.join(proj_dir, "healthy"), mounted_targets)
            err_text = stderr_buf.getvalue()
            self.assertIn("stalled", err_text)
            self.assertIn("skipping timed-out non-fatal mount", err_text)

            # Case B: non-fatal project worker hangs past mount_timeout -> pool returns promptly (wait=False)
            release_worker = threading.Event()
            try:

                def _hung_project_worker(
                    cmd: list[str], **_kwargs: object
                ) -> subprocess.CompletedProcess[bytes]:
                    if (
                        cmd[0] == "mount"
                        and len(cmd) > 4
                        and cmd[4].endswith("stalled")
                    ):
                        release_worker.wait(timeout=5.0)
                    return subprocess.CompletedProcess(cmd, 0)

                stderr_buf = io.StringIO()
                start = time.monotonic()
                with (
                    mock.patch.dict(os.environ, env, clear=False),
                    mock.patch.object(
                        boot_setup.subprocess, "run", side_effect=_hung_project_worker
                    ),
                    contextlib.redirect_stderr(stderr_buf),
                ):
                    boot_setup.setup_wsl_mounts(
                        mountinfo_path=mountinfo,
                        workspace_dir=ws_dir,
                        projects_dir=proj_dir,
                        mount_timeout=0.15,
                    )
                elapsed = time.monotonic() - start
                self.assertLess(
                    elapsed,
                    1.5,
                    "setup_wsl_mounts must not block in executor.shutdown() on hung non-fatal mount",
                )
                self.assertIn("non-fatal, skipping", stderr_buf.getvalue())
            finally:
                release_worker.set()

            # Case C: fatal /workspace mount stalls -> raises SystemExit(124) with diagnostic stderr
            release_ws_worker = threading.Event()
            try:

                def _hung_ws_worker(
                    cmd: list[str], **_kwargs: object
                ) -> subprocess.CompletedProcess[bytes]:
                    if cmd[0] == "mount" and len(cmd) > 4 and cmd[4] == ws_dir:
                        release_ws_worker.wait(timeout=5.0)
                    return subprocess.CompletedProcess(cmd, 0)

                stderr_buf = io.StringIO()
                start = time.monotonic()
                with (
                    mock.patch.dict(os.environ, env, clear=False),
                    mock.patch.object(
                        boot_setup.subprocess, "run", side_effect=_hung_ws_worker
                    ),
                    contextlib.redirect_stderr(stderr_buf),
                    self.assertRaises(SystemExit) as ctx,
                ):
                    boot_setup.setup_wsl_mounts(
                        mountinfo_path=mountinfo,
                        workspace_dir=ws_dir,
                        projects_dir=proj_dir,
                        mount_timeout=0.15,
                    )
                elapsed = time.monotonic() - start
                self.assertEqual(ctx.exception.code, boot_setup._TIMEOUT_EXIT_CODE)
                self.assertLess(elapsed, 1.5)
                self.assertIn(ws_dir, stderr_buf.getvalue())
                self.assertIn("fatal", stderr_buf.getvalue())
            finally:
                release_ws_worker.set()

    def test_boot_setup_main_does_not_block_on_ldconfig_normal_and_system_exit(
        self,
    ) -> None:
        # Case A: normal main() returns immediately without calling ensure_wsl_ldconfig
        def _would_block_ldconfig() -> bool:
            raise AssertionError("boot_setup.main() must not call ensure_wsl_ldconfig")

        start = time.monotonic()
        with (
            mock.patch.object(
                boot_setup, "ensure_wsl_ldconfig", side_effect=_would_block_ldconfig
            ) as mock_ldconfig,
            mock.patch.object(boot_setup, "setup_wsl_mounts"),
            mock.patch.object(boot_setup, "setup_filesystem"),
            mock.patch.object(boot_setup, "align_workspace_groups_and_permissions"),
            mock.patch.object(boot_setup, "detect_gpu_and_write_json"),
            mock.patch.object(boot_setup, "stage_launcher_token"),
        ):
            boot_setup.main()
        elapsed = time.monotonic() - start
        self.assertLess(elapsed, 1.0)
        mock_ldconfig.assert_not_called()

        # Case B: SystemExit from setup_wsl_mounts propagates immediately without calling ldconfig
        start = time.monotonic()
        with (
            mock.patch.object(
                boot_setup, "ensure_wsl_ldconfig", side_effect=_would_block_ldconfig
            ) as mock_ldconfig_exit,
            mock.patch.object(
                boot_setup, "setup_wsl_mounts", side_effect=SystemExit(124)
            ),
            mock.patch.object(boot_setup, "setup_filesystem"),
            mock.patch.object(boot_setup, "align_workspace_groups_and_permissions"),
            mock.patch.object(boot_setup, "detect_gpu_and_write_json"),
            mock.patch.object(boot_setup, "stage_launcher_token"),
            self.assertRaises(SystemExit) as ctx,
        ):
            boot_setup.main()
        elapsed = time.monotonic() - start
        self.assertEqual(ctx.exception.code, 124)
        self.assertLess(elapsed, 1.0)
        mock_ldconfig_exit.assert_not_called()

    def test_entrypoint_outer_timeout_guards_boot_setup_main(self) -> None:
        with open(ENTRYPOINT_SH, encoding="utf-8") as f:
            ep_text = f.read()

        self.assertIn("timeout -k 3 20 python3 -I -c", ep_text)
        self.assertIn("[hi0-entrypoint] boot_setup.main() timed out after 20s", ep_text)
        self.assertIn('exit "$_boot_setup_rc"', ep_text)

        # Live shell test of the exact POSIX sh timeout wrapper pattern
        timeout_script = """
set -eu
_boot_setup_rc=0
timeout -k 1 0.2 sh -c 'sleep 5' || _boot_setup_rc=$?
if [ "$_boot_setup_rc" -ne 0 ]; then
  if [ "$_boot_setup_rc" -eq 124 ] || [ "$_boot_setup_rc" -eq 137 ]; then
    printf '[hi0-entrypoint] boot_setup.main() timed out after 20s (exit %s)\\n' "$_boot_setup_rc" >&2
  fi
  exit "$_boot_setup_rc"
fi
"""
        proc = subprocess.run(
            ["sh", "-c", timeout_script],
            check=False,
            capture_output=True,
            text=True,
            timeout=5,
        )
        self.assertEqual(proc.returncode, 124)
        self.assertIn("[hi0-entrypoint] boot_setup.main() timed out", proc.stderr)

        # Non-timeout failure code is propagated unchanged without timeout message
        fail_script = """
set -eu
_boot_setup_rc=0
timeout -k 1 2 sh -c 'exit 32' || _boot_setup_rc=$?
if [ "$_boot_setup_rc" -ne 0 ]; then
  if [ "$_boot_setup_rc" -eq 124 ] || [ "$_boot_setup_rc" -eq 137 ]; then
    printf '[hi0-entrypoint] boot_setup.main() timed out after 20s (exit %s)\\n' "$_boot_setup_rc" >&2
  fi
  exit "$_boot_setup_rc"
fi
"""
        proc_fail = subprocess.run(
            ["sh", "-c", fail_script],
            check=False,
            capture_output=True,
            text=True,
            timeout=5,
        )
        self.assertEqual(proc_fail.returncode, 32)
        self.assertEqual(proc_fail.stderr, "")

    def test_boot_setup_stat_cache_reduces_warm_boot_lstat_and_preserves_symlink_rejection(
        self,
    ) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = os.path.realpath(tmp)
            lstat_calls: list[str] = []
            real_lstat = os.lstat
            real_makedirs = os.makedirs
            real_open = os.open
            real_listdir = os.listdir
            real_symlink = os.symlink
            real_readlink = os.readlink
            real_unlink = os.unlink
            real_replace = os.replace
            real_chmod = os.chmod
            real_rmdir = os.rmdir
            real_isfile = os.path.isfile
            real_isdir = os.path.isdir

            def _map(path: str) -> str:
                if path == "/":
                    return root
                if path.startswith("/") and not path.startswith(root):
                    return os.path.join(root, path.lstrip("/"))
                return path

            def _counting_lstat(
                path: str, *args: object, **kwargs: object
            ) -> os.stat_result:
                lstat_calls.append(path)
                return real_lstat(_map(path), *args, **kwargs)  # type: ignore[arg-type]

            def _mapped_makedirs(name: str, *args: object, **kwargs: object) -> None:
                real_makedirs(_map(name), *args, **kwargs)  # type: ignore[arg-type]

            def _mapped_open(path: str, *args: object, **kwargs: object) -> int:
                return real_open(_map(path), *args, **kwargs)  # type: ignore[arg-type]

            def _mapped_listdir(path: str = ".") -> list[str]:
                return real_listdir(_map(path))

            def _mapped_symlink(
                src: str, dst: str, *args: object, **kwargs: object
            ) -> None:
                real_symlink(src, _map(dst), *args, **kwargs)  # type: ignore[arg-type]

            def _mapped_readlink(path: str, *args: object, **kwargs: object) -> str:
                return real_readlink(_map(path), *args, **kwargs)  # type: ignore[arg-type]

            def _mapped_unlink(path: str, *args: object, **kwargs: object) -> None:
                real_unlink(_map(path), *args, **kwargs)  # type: ignore[arg-type]

            def _mapped_replace(
                src: str, dst: str, *args: object, **kwargs: object
            ) -> None:
                real_replace(_map(src), _map(dst), *args, **kwargs)  # type: ignore[arg-type]

            def _mapped_chmod(
                path: str, mode: int, *args: object, **kwargs: object
            ) -> None:
                real_chmod(_map(path), mode, *args, **kwargs)  # type: ignore[arg-type]

            def _mapped_rmdir(path: str, *args: object, **kwargs: object) -> None:
                real_rmdir(_map(path), *args, **kwargs)  # type: ignore[arg-type]

            def _mapped_isfile(path: str) -> bool:
                return real_isfile(_map(path))

            def _mapped_isdir(path: str) -> bool:
                return real_isdir(_map(path))

            # Pre-create /home/guiuser so setup_filesystem populates the warm-boot tree
            real_makedirs(os.path.join(root, "home/guiuser"), exist_ok=True)
            real_makedirs(os.path.join(root, "dev/shm"), exist_ok=True)

            with (
                mock.patch.object(os, "lstat", side_effect=_counting_lstat),
                mock.patch.object(os, "makedirs", side_effect=_mapped_makedirs),
                mock.patch.object(os, "open", side_effect=_mapped_open),
                mock.patch.object(os, "listdir", side_effect=_mapped_listdir),
                mock.patch.object(os, "symlink", side_effect=_mapped_symlink),
                mock.patch.object(os, "readlink", side_effect=_mapped_readlink),
                mock.patch.object(os, "unlink", side_effect=_mapped_unlink),
                mock.patch.object(os, "replace", side_effect=_mapped_replace),
                mock.patch.object(os, "chmod", side_effect=_mapped_chmod),
                mock.patch.object(os, "rmdir", side_effect=_mapped_rmdir),
                mock.patch.object(os.path, "isfile", side_effect=_mapped_isfile),
                mock.patch.object(os.path, "isdir", side_effect=_mapped_isdir),
                mock.patch.object(os, "geteuid", return_value=1000),
            ):
                # Cold boot creates dirs, stamp, dotfiles, bookmarks, and symlinks
                boot_setup.setup_filesystem()
                # Warm boot should reuse stat_cache and stay well below the uncached 1,122 lstat calls
                lstat_calls.clear()
                boot_setup.setup_filesystem()

            self.assertLess(
                len(lstat_calls),
                200,
                f"Expected warm-boot setup_filesystem() to run < 200 lstat() calls, got {len(lstat_calls)}",
            )

            # Verify symlink-escape rejection is preserved with stat_cache, including after mutation
            outside = os.path.join(root, "outside_escape")
            os.makedirs(outside, exist_ok=True)
            victim = os.path.join(outside, "secret")
            with open(victim, "w", encoding="utf-8") as vf:
                vf.write("KEEP")
            os.chmod(victim, 0o700)

            parent_dir = os.path.join(root, "cached_parent")
            os.makedirs(parent_dir, exist_ok=True)
            cache: dict[str, os.stat_result] = {}
            self.assertTrue(
                boot_setup.path_has_no_symlinks(parent_dir, stat_cache=cache)
            )
            self.assertIn(parent_dir, cache)

            # Replacing a cached path via _replace_symlink invalidates the cache so escape is rejected
            os.rmdir(parent_dir)
            boot_setup._replace_symlink(outside, parent_dir, stat_cache=cache)
            self.assertNotIn(parent_dir, cache)
            self.assertFalse(
                boot_setup.path_has_no_symlinks(
                    os.path.join(parent_dir, "secret"), stat_cache=cache
                )
            )
            boot_setup.safe_chmod(
                0o755, os.path.join(parent_dir, "secret"), stat_cache=cache
            )
            self.assertEqual(stat.S_IMODE(os.lstat(victim).st_mode), 0o700)

            # _unlink_if_symlink invalidates cached entries and unlinks symlinks
            boot_setup._unlink_if_symlink(parent_dir, stat_cache=cache)
            self.assertFalse(os.path.lexists(parent_dir))

    def test_persist_linkers_skip_lchown_on_unchanged_symlinks_and_update_on_mismatch(
        self,
    ) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            base = os.path.realpath(tmp)
            src_dir = os.path.join(base, "src-dir")
            os.makedirs(src_dir, exist_ok=True)
            src_file = os.path.join(base, "src-file")
            with open(src_file, "w", encoding="utf-8") as sf:
                sf.write("data")
            seed_src = os.path.join(base, "seed-src")
            os.makedirs(seed_src, exist_ok=True)

            dst_dir = os.path.join(base, "links", "dst-dir")
            dst_file = os.path.join(base, "links", "dst-file")
            dst_seed = os.path.join(base, "links", "dst-seed")
            os.makedirs(os.path.dirname(dst_dir), exist_ok=True)
            os.symlink(src_dir, dst_dir)
            os.symlink(src_file, dst_file)
            os.symlink(seed_src, dst_seed)

            st_dir = os.lstat(dst_dir)
            uid, gid = st_dir.st_uid, st_dir.st_gid
            cache: dict[str, os.stat_result] = {}

            # Matching target and owner -> os.lchown must be skipped for all three linkers
            with (
                mock.patch.object(os, "geteuid", return_value=0),
                mock.patch.object(os, "lchown") as mock_lchown,
            ):
                boot_setup.link_persist_dir(
                    src_dir, dst_dir, uid=uid, gid=gid, stat_cache=cache
                )
                boot_setup.link_persist_file(
                    src_file, dst_file, uid=uid, gid=gid, stat_cache=cache
                )
                boot_setup.seed_and_link_persist_dir(
                    seed_src, dst_seed, uid=uid, gid=gid, stat_cache=cache
                )
                mock_lchown.assert_not_called()

            # Owner mismatch -> os.lchown must run
            with (
                mock.patch.object(os, "geteuid", return_value=0),
                mock.patch.object(os, "lchown") as mock_lchown,
            ):
                boot_setup.link_persist_dir(
                    src_dir, dst_dir, uid=uid + 1, gid=gid, stat_cache=cache
                )
                mock_lchown.assert_called_once_with(dst_dir, uid + 1, gid)

            # Target mismatch -> symlink is replaced and os.lchown must run
            other_src = os.path.join(base, "other-src")
            os.makedirs(other_src, exist_ok=True)
            with (
                mock.patch.object(os, "geteuid", return_value=0),
                mock.patch.object(os, "lchown") as mock_lchown,
            ):
                boot_setup.link_persist_dir(
                    other_src, dst_dir, uid=uid, gid=gid, stat_cache=cache
                )
                self.assertEqual(os.readlink(dst_dir), other_src)
                mock_lchown.assert_called_once_with(dst_dir, uid, gid)

    def test_posix_permission_fast_path_bypasses_setpriv_and_falls_back_on_acl_ro_or_denial(
        self,
    ) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            base = os.path.realpath(tmp)
            os.chmod(base, 0o755)
            target_dir = os.path.join(base, "ws")
            os.makedirs(target_dir, mode=0o755, exist_ok=True)
            os.chmod(target_dir, 0o755)
            dxg_file = os.path.join(base, "dxg")
            with open(dxg_file, "w", encoding="utf-8") as df:
                df.write("")
            os.chmod(dxg_file, 0o660)

            real_lstat = os.lstat

            def _make_stat(mode: int, uid: int, gid: int) -> os.stat_result:
                return os.stat_result((mode, 1, 1, 1, uid, gid, 0, 0, 0, 0))

            def _fake_lstat_factory(
                overrides: dict[str, os.stat_result],
            ) -> object:
                def _inner(path: str) -> os.stat_result:
                    if path in overrides:
                        return overrides[path]
                    return real_lstat(path)

                return _inner

            # 1. Owner/group POSIX bits clearly grant access (including ENOTSUP from listxattr)
            rw_vfs = mock.Mock(f_flag=0)
            ro_vfs = mock.Mock(f_flag=getattr(os, "ST_RDONLY", 1))
            enotsup_err = OSError(errno.ENOTSUP, "Operation not supported")
            eio_err = OSError(errno.EIO, "I/O error")

            with (
                mock.patch.object(os, "getgrouplist", return_value=[1000, 44]),
                mock.patch.object(
                    os,
                    "lstat",
                    side_effect=_fake_lstat_factory(
                        {
                            "/": _make_stat(stat.S_IFDIR | 0o755, 0, 0),
                            "/workspace": _make_stat(stat.S_IFDIR | 0o755, 0, 0),
                            "/workspace/downloads": _make_stat(
                                stat.S_IFDIR | 0o755, 1000, 1000
                            ),
                            "/workspace/out": _make_stat(stat.S_IFDIR | 0o775, 0, 44),
                            "/workspace/input": _make_stat(stat.S_IFDIR | 0o555, 0, 0),
                        }
                    ),
                ),
                mock.patch.object(
                    os, "listxattr", side_effect=enotsup_err, create=True
                ),
                mock.patch.object(os, "statvfs", return_value=rw_vfs),
                mock.patch.object(boot_setup, "ensure_host_groups"),
                mock.patch.object(boot_setup, "_run_as_guiuser") as mock_run_gui,
            ):
                boot_setup.align_workspace_groups_and_permissions()
                mock_run_gui.assert_not_called()

            # 2. POSIX ACL xattr present -> must fall back to _run_as_guiuser()
            with (
                mock.patch.object(os, "getgrouplist", return_value=[1000, 44]),
                mock.patch.object(
                    os,
                    "lstat",
                    side_effect=_fake_lstat_factory(
                        {
                            "/": _make_stat(stat.S_IFDIR | 0o755, 0, 0),
                            "/workspace": _make_stat(stat.S_IFDIR | 0o755, 0, 0),
                            "/workspace/downloads": _make_stat(
                                stat.S_IFDIR | 0o755, 1000, 1000
                            ),
                            "/workspace/out": _make_stat(stat.S_IFDIR | 0o775, 0, 44),
                            "/workspace/input": _make_stat(stat.S_IFDIR | 0o555, 0, 0),
                        }
                    ),
                ),
                mock.patch.object(
                    os,
                    "listxattr",
                    return_value=["system.posix_acl_access"],
                    create=True,
                ),
                mock.patch.object(os, "statvfs", return_value=rw_vfs),
                mock.patch.object(boot_setup, "ensure_host_groups"),
                mock.patch.object(
                    boot_setup, "_run_as_guiuser", return_value=0
                ) as mock_run_gui,
            ):
                boot_setup.align_workspace_groups_and_permissions()
                mock_run_gui.assert_called_once()

            # 3. Denied POSIX mode or ST_RDONLY or unexpected listxattr error -> must fall back
            for desc, target_stat, xattr_effect, vfs_ret in (
                (
                    "denied mode",
                    _make_stat(stat.S_IFDIR | 0o700, 0, 0),
                    [],
                    rw_vfs,
                ),
                (
                    "read-only mount",
                    _make_stat(stat.S_IFDIR | 0o755, 1000, 1000),
                    [],
                    ro_vfs,
                ),
                (
                    "unexpected listxattr error",
                    _make_stat(stat.S_IFDIR | 0o755, 1000, 1000),
                    eio_err,
                    rw_vfs,
                ),
            ):
                with self.subTest(case=desc):
                    listxattr_patch = (
                        mock.patch.object(
                            os, "listxattr", side_effect=xattr_effect, create=True
                        )
                        if isinstance(xattr_effect, Exception)
                        else mock.patch.object(
                            os, "listxattr", return_value=xattr_effect, create=True
                        )
                    )
                    with (
                        mock.patch.object(os, "getgrouplist", return_value=[1000]),
                        mock.patch.object(
                            os,
                            "lstat",
                            side_effect=_fake_lstat_factory(
                                {
                                    "/": _make_stat(stat.S_IFDIR | 0o755, 0, 0),
                                    "/workspace": _make_stat(
                                        stat.S_IFDIR | 0o755, 0, 0
                                    ),
                                    "/workspace/downloads": target_stat,
                                    "/workspace/out": _make_stat(
                                        stat.S_IFDIR | 0o755, 1000, 1000
                                    ),
                                    "/workspace/input": _make_stat(
                                        stat.S_IFDIR | 0o555, 0, 0
                                    ),
                                }
                            ),
                        ),
                        listxattr_patch,
                        mock.patch.object(os, "statvfs", return_value=vfs_ret),
                        mock.patch.object(boot_setup, "ensure_host_groups"),
                        mock.patch.object(
                            boot_setup, "_run_as_guiuser", return_value=0
                        ) as mock_run_gui,
                    ):
                        boot_setup.align_workspace_groups_and_permissions()
                        mock_run_gui.assert_called_once()

            # 4. detect_gpu_and_write_json skips _run_as_guiuser when /dev/dxg POSIX bits grant rw,
            #    and falls back to _run_as_guiuser when denied
            dxg_stat_ok = _make_stat(stat.S_IFCHR | 0o660, 0, 44)
            dxg_stat_denied = _make_stat(stat.S_IFCHR | 0o600, 0, 0)
            dxg_ancestors: dict[str, os.stat_result] = {}
            cur_anc = os.path.dirname(dxg_file)
            while cur_anc:
                dxg_ancestors[cur_anc] = _make_stat(stat.S_IFDIR | 0o755, 0, 0)
                if cur_anc == "/":
                    break
                cur_anc = os.path.dirname(cur_anc)
            with (
                mock.patch.object(os, "getgrouplist", return_value=[1000, 44]),
                mock.patch.object(
                    os,
                    "lstat",
                    side_effect=_fake_lstat_factory(
                        {**dxg_ancestors, dxg_file: dxg_stat_ok}
                    ),
                ),
                mock.patch.object(os, "listxattr", return_value=[], create=True),
                mock.patch.object(os, "statvfs", return_value=rw_vfs),
                mock.patch.object(boot_setup, "_run_as_guiuser") as mock_run_gui,
            ):
                payload = boot_setup.detect_gpu_and_write_json(
                    "auto",
                    gpu_dir=base,
                    dxg_path=dxg_file,
                    wsl_lib_dir=os.path.join(base, "no-wsl-lib"),
                )
                mock_run_gui.assert_not_called()
                self.assertEqual(payload["device"], dxg_file)

            with (
                mock.patch.object(os, "getgrouplist", return_value=[1000, 44]),
                mock.patch.object(
                    os,
                    "lstat",
                    side_effect=_fake_lstat_factory(
                        {**dxg_ancestors, dxg_file: dxg_stat_denied}
                    ),
                ),
                mock.patch.object(os, "listxattr", return_value=[], create=True),
                mock.patch.object(os, "statvfs", return_value=rw_vfs),
                mock.patch.object(
                    boot_setup, "_run_as_guiuser", return_value=1
                ) as mock_run_gui,
            ):
                payload = boot_setup.detect_gpu_and_write_json(
                    "auto",
                    gpu_dir=base,
                    dxg_path=dxg_file,
                    wsl_lib_dir=os.path.join(base, "no-wsl-lib"),
                )
                mock_run_gui.assert_called_once()
                self.assertFalse(payload["available"])


if __name__ == "__main__":
    unittest.main()
