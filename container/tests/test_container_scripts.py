import json
import os
import re
import stat
import subprocess
import sys
import tempfile
import unittest
from unittest import mock

CONTAINER_DIR = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
if CONTAINER_DIR not in sys.path:
    sys.path.insert(0, CONTAINER_DIR)

from hi0_guest import boot_setup

CONTAINERFILE = os.path.join(CONTAINER_DIR, "Containerfile")
ENTRYPOINT_SH = os.path.join(CONTAINER_DIR, "entrypoint.sh")
BOOT_SETUP_PY = os.path.join(CONTAINER_DIR, "hi0_guest", "boot_setup.py")
FIREWALL_SH = os.path.join(CONTAINER_DIR, "firewall.sh")
PROFILE_SH = os.path.join(CONTAINER_DIR, "configs", "hi0-profile.sh")
GUI_SESSION_SH = os.path.join(CONTAINER_DIR, "configs", "hi0-gui-session.sh")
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
        self.assertIn("'file:///host Host Workspace'", content)
        copy_scripts = "COPY guest_launcher.py hi0_app.py /usr/local/lib/hi0/"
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

        # GTK settings must not reference removed Adwaita icon theme and must disable animations & cursor blink
        for ini_path in (GTK3_INI, GTK4_INI):
            with open(ini_path, encoding="utf-8") as f:
                ini_text = f.read()
            self.assertIn("gtk-icon-theme-name=hicolor", ini_text)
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

        res_session = subprocess.run(
            ["sh", "-n", GUI_SESSION_SH],
            check=False,
            capture_output=True,
            text=True,
            timeout=10,
        )
        self.assertEqual(
            res_session.returncode,
            0,
            f"hi0-gui-session.sh syntax check failed: {res_session.stderr}",
        )

        with open(ENTRYPOINT_SH, encoding="utf-8") as f:
            text = f.read()
        with open(GUI_SESSION_SH, encoding="utf-8") as f:
            session_text = f.read()
        with open(CONTAINERFILE, encoding="utf-8") as f:
            cf_text = f.read()
        with open(BOOT_SETUP_PY, encoding="utf-8") as f:
            boot_text = f.read()
        with open(FIREWALL_SH, encoding="utf-8") as f:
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

        # Thin entrypoint wrapper: one python3 -I boot_setup call, --refresh-if-changed firewall call,
        # zero su calls, zero per-path shell fork helpers, and no duplicate proxy env Python block
        self.assertEqual(text.count("python3 -I"), 1)
        self.assertIn("import boot_setup; boot_setup.main()", text)
        self.assertIn("/usr/local/bin/hi0-firewall.sh --refresh-if-changed", text)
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

        # Pre-baked /run/hi0-gui-session.sh in Containerfile with tmpfs-only restore in entrypoint.sh
        self.assertNotIn("HI0_GUI_SESSION_EOF", text)
        self.assertIn(
            "if [ ! -f /run/hi0-gui-session.sh ] || [ -L /run/hi0-gui-session.sh ]; then",
            text,
        )
        self.assertIn(
            "cp /usr/local/lib/hi0/hi0-gui-session.sh /run/hi0-gui-session.sh", text
        )
        self.assertIn(
            "COPY configs/hi0-gui-session.sh /usr/local/lib/hi0/hi0-gui-session.sh",
            cf_text,
        )
        self.assertIn(
            "install -D -m 0755 /usr/local/lib/hi0/hi0-gui-session.sh /run/hi0-gui-session.sh",
            cf_text,
        )
        self.assertNotIn("ls -A /usr/lib/*/dri", session_text)
        self.assertIn("for _hi0_dri_entry in /usr/lib/*/dri/*; do", session_text)

        # Unified PYTHONUSERBASE=/opt/hi0-apps/user/python
        self.assertIn("export PYTHONUSERBASE=/opt/hi0-apps/user/python", session_text)
        self.assertIn("/opt/hi0-apps/user/python/bin", session_text)

        # Proxy propagation owned by firewall.sh and sourced in /run/hi0-gui-session.sh
        self.assertIn("/run/hi0-proxy.env", session_text)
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
        self.assertIn(
            "/usr/local/lib/hi0/hi0_guest/session_supervisor.py", session_text
        )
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
        with open(GUI_SESSION_SH, encoding="utf-8") as f:
            session_text = f.read()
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
            session_text,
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
            mock.patch.object(subprocess, "run") as mock_sub_run,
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
            wsl_lib = os.path.join(tmp, "wsl-lib")
            conf_file = os.path.join(tmp, "hi0-wsl-gpu.conf")
            cache_file = os.path.join(tmp, "ld.so.cache")
            marker_file = os.path.join(tmp, "ldconfig.calls")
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

    def test_boot_setup_cold_import_defers_heavy_stdlib_modules(self) -> None:
        code = (
            "import sys\n"
            f"sys.path.insert(0, {CONTAINER_DIR!r})\n"
            "import hi0_guest.boot_setup\n"
            "heavy = ['re', 'shutil', 'subprocess', 'typing', 'base64', 'glob', 'json']\n"
            "loaded = [m for m in heavy if m in sys.modules]\n"
            "print(','.join(loaded))\n"
        )
        res = subprocess.run(
            [sys.executable, "-I", "-c", code],
            check=True,
            capture_output=True,
            text=True,
            timeout=10.0,
        )
        self.assertEqual(res.stdout.strip(), "")

    def test_boot_setup_posix_fast_path_and_acl_fallback(self) -> None:
        def _fake_stat(mode: int, uid: int, gid: int) -> os.stat_result:
            return os.stat_result((mode, 0, 0, 1, uid, gid, 0, 0, 0, 0))

        rw_vfs = mock.Mock(f_flag=0)
        ro_vfs = mock.Mock(f_flag=getattr(os, "ST_RDONLY", 1))

        # 1. Unit tests for _guiuser_posix_has_access across owner/group/other/parent/symlink/ro-mount
        stat_map = {
            "/": _fake_stat(stat.S_IFDIR | 0o755, 0, 0),
            "/workspace": _fake_stat(stat.S_IFDIR | 0o755, 0, 0),
            "/workspace/owner": _fake_stat(stat.S_IFDIR | 0o700, 1000, 1000),
            "/workspace/group": _fake_stat(stat.S_IFDIR | 0o770, 0, 2000),
            "/workspace/other_rx": _fake_stat(stat.S_IFDIR | 0o755, 0, 0),
            "/workspace/acl_only": _fake_stat(stat.S_IFDIR | 0o700, 0, 0),
            "/workspace/link": _fake_stat(stat.S_IFLNK | 0o777, 1000, 1000),
            "/locked": _fake_stat(stat.S_IFDIR | 0o700, 0, 0),
            "/locked/child": _fake_stat(stat.S_IFDIR | 0o777, 1000, 1000),
        }

        def _mock_lstat(path: str) -> os.stat_result:
            if path in stat_map:
                return stat_map[path]
            raise FileNotFoundError(path)

        with (
            mock.patch.object(os, "lstat", side_effect=_mock_lstat),
            mock.patch.object(os, "statvfs", return_value=rw_vfs),
        ):
            gids = {1000, 2000}
            self.assertTrue(
                boot_setup._guiuser_posix_has_access(
                    "/workspace/owner",
                    read=True,
                    write=True,
                    execute=True,
                    gui_gids=gids,
                )
            )
            self.assertTrue(
                boot_setup._guiuser_posix_has_access(
                    "/workspace/group",
                    read=True,
                    write=True,
                    execute=True,
                    gui_gids=gids,
                )
            )
            self.assertTrue(
                boot_setup._guiuser_posix_has_access(
                    "/workspace/other_rx",
                    read=True,
                    execute=True,
                    gui_gids=gids,
                )
            )
            self.assertFalse(
                boot_setup._guiuser_posix_has_access(
                    "/workspace/other_rx",
                    read=True,
                    write=True,
                    execute=True,
                    gui_gids=gids,
                )
            )
            # ACL-only root-owned 0700 dir fails POSIX fast path so caller falls back to setpriv
            self.assertFalse(
                boot_setup._guiuser_posix_has_access(
                    "/workspace/acl_only",
                    read=True,
                    write=True,
                    execute=True,
                    gui_gids=gids,
                )
            )
            # Symlink leaf rejected
            self.assertFalse(
                boot_setup._guiuser_posix_has_access(
                    "/workspace/link",
                    read=True,
                    write=True,
                    execute=True,
                    gui_gids=gids,
                )
            )
            # Non-traversable ancestor directory rejected
            self.assertFalse(
                boot_setup._guiuser_posix_has_access(
                    "/locked/child",
                    read=True,
                    write=True,
                    execute=True,
                    gui_gids=gids,
                )
            )

        # Read-only mount rejects write fast path while still permitting read+execute
        with (
            mock.patch.object(os, "lstat", side_effect=_mock_lstat),
            mock.patch.object(os, "statvfs", return_value=ro_vfs),
        ):
            self.assertFalse(
                boot_setup._guiuser_posix_has_access(
                    "/workspace/owner",
                    read=True,
                    write=True,
                    execute=True,
                    gui_gids={1000},
                )
            )
            self.assertTrue(
                boot_setup._guiuser_posix_has_access(
                    "/workspace/owner",
                    read=True,
                    execute=True,
                    gui_gids={1000},
                )
            )

        # 2. align_workspace_groups_and_permissions skips _run_as_guiuser when POSIX fast path succeeds
        ws_ok_map = {
            "/": _fake_stat(stat.S_IFDIR | 0o755, 0, 0),
            "/workspace": _fake_stat(stat.S_IFDIR | 0o755, 0, 0),
            "/workspace/downloads": _fake_stat(stat.S_IFDIR | 0o755, 1000, 1000),
            "/workspace/out": _fake_stat(stat.S_IFDIR | 0o775, 0, 2000),
            "/workspace/input": _fake_stat(stat.S_IFDIR | 0o755, 0, 0),
        }
        with (
            mock.patch.object(
                os,
                "lstat",
                side_effect=lambda p: (
                    ws_ok_map[p]
                    if p in ws_ok_map
                    else (_ for _ in ()).throw(FileNotFoundError(p))
                ),
            ),
            mock.patch.object(os, "statvfs", return_value=rw_vfs),
            mock.patch.object(os, "getgrouplist", return_value=[1000, 2000]),
            mock.patch.object(boot_setup, "ensure_host_groups", return_value=[]),
            mock.patch.object(boot_setup, "_run_as_guiuser") as mock_run_as,
        ):
            boot_setup.align_workspace_groups_and_permissions()
            mock_run_as.assert_not_called()

        # 3. align_workspace_groups_and_permissions falls back to _run_as_guiuser on ACL-backed dirs
        ws_acl_map = dict(ws_ok_map)
        ws_acl_map["/workspace/downloads"] = _fake_stat(stat.S_IFDIR | 0o700, 0, 0)
        with (
            mock.patch.object(
                os,
                "lstat",
                side_effect=lambda p: (
                    ws_acl_map[p]
                    if p in ws_acl_map
                    else (_ for _ in ()).throw(FileNotFoundError(p))
                ),
            ),
            mock.patch.object(os, "statvfs", return_value=rw_vfs),
            mock.patch.object(os, "getgrouplist", return_value=[1000, 2000]),
            mock.patch.object(boot_setup, "ensure_host_groups", return_value=[]),
            mock.patch.object(
                boot_setup, "_run_as_guiuser", return_value=0
            ) as mock_run_as,
        ):
            boot_setup.align_workspace_groups_and_permissions()
            mock_run_as.assert_called_once()

        # 4. detect_gpu_and_write_json skips _run_as_guiuser when /dev/dxg POSIX mode grants rw,
        #    and falls back to _run_as_guiuser when mode bits do not confirm access (e.g. ACL).
        with tempfile.TemporaryDirectory() as tmp:
            real_tmp = os.path.realpath(tmp)
            fake_dxg = os.path.join(real_tmp, "dxg")
            with open(fake_dxg, "w", encoding="utf-8") as df:
                df.write("")
            os.chmod(fake_dxg, 0o666)
            wsl_lib = os.path.join(real_tmp, "wsl-lib")
            os.makedirs(wsl_lib, exist_ok=True)
            with open(
                os.path.join(wsl_lib, "libd3d12.so"), "w", encoding="utf-8"
            ) as lf:
                lf.write("")

            with (
                mock.patch.object(
                    boot_setup, "_guiuser_posix_has_access", return_value=True
                ),
                mock.patch.object(boot_setup, "_run_as_guiuser") as mock_run_as,
                mock.patch(
                    "glob.glob", return_value=["/usr/lib/x86_64/dri/d3d12_dri.so"]
                ),
            ):
                payload_fast = boot_setup.detect_gpu_and_write_json(
                    "auto",
                    gpu_dir=real_tmp,
                    dxg_path=fake_dxg,
                    wsl_lib_dir=wsl_lib,
                )
                self.assertTrue(payload_fast["available"])
                self.assertTrue(payload_fast["active"])
                mock_run_as.assert_not_called()

            with (
                mock.patch.object(
                    boot_setup, "_guiuser_posix_has_access", return_value=False
                ),
                mock.patch.object(
                    boot_setup, "_run_as_guiuser", return_value=0
                ) as mock_run_as,
                mock.patch(
                    "glob.glob", return_value=["/usr/lib/x86_64/dri/d3d12_dri.so"]
                ),
            ):
                payload_acl = boot_setup.detect_gpu_and_write_json(
                    "auto",
                    gpu_dir=real_tmp,
                    dxg_path=fake_dxg,
                    wsl_lib_dir=wsl_lib,
                )
                self.assertTrue(payload_acl["available"])
                self.assertTrue(payload_acl["active"])
                mock_run_as.assert_called_once()

    def test_prebaked_gui_session_script_dri_glob_check(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            dri_dir = os.path.join(tmp, "x86_64-linux-gnu", "dri")
            os.makedirs(dri_dir, exist_ok=True)
            glob_expr = os.path.join(tmp, "*", "dri", "*")
            snippet = (
                "set -eu\n"
                "_hi0_has_dri=0\n"
                f"for _hi0_dri_entry in {glob_expr}; do\n"
                '  if [ -e "$_hi0_dri_entry" ]; then\n'
                "    _hi0_has_dri=1\n"
                "    break\n"
                "  fi\n"
                "done\n"
                'if [ "$_hi0_has_dri" -eq 0 ]; then\n'
                "  export GSK_RENDERER=cairo\n"
                "fi\n"
                'printf "%s" "${GSK_RENDERER:-}"\n'
            )
            empty_res = subprocess.run(
                ["sh", "-c", snippet],
                check=True,
                capture_output=True,
                text=True,
                env={"PATH": os.environ.get("PATH", "/usr/bin:/bin")},
                timeout=10,
            )
            self.assertEqual(empty_res.stdout, "cairo")

            with open(
                os.path.join(dri_dir, "d3d12_dri.so"), "w", encoding="utf-8"
            ) as f:
                f.write("")
            present_res = subprocess.run(
                ["sh", "-c", snippet],
                check=True,
                capture_output=True,
                text=True,
                env={"PATH": os.environ.get("PATH", "/usr/bin:/bin")},
                timeout=10,
            )
            self.assertEqual(present_res.stdout, "")


if __name__ == "__main__":
    unittest.main()
