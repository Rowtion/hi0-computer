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
GTK3_INI = os.path.join(CONTAINER_DIR, "configs", "gtk-settings.ini")
GTK4_INI = os.path.join(CONTAINER_DIR, "configs", "gtk-4.0-settings.ini")


class TestContainerScriptsHardening(unittest.TestCase):
    def test_containerfile_plan_a_tini_slimming_uv_sudo_and_dead_files_removed(
        self,
    ) -> None:
        with open(CONTAINERFILE, "r", encoding="utf-8") as f:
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

        # Default dark configs copied directly from -dark variants
        self.assertIn("COPY configs/foot-dark.ini /etc/xdg/foot/foot.ini", content)
        self.assertIn(
            "COPY configs/foot-dark.ini /home/guiuser/.config/foot/foot.ini", content
        )
        self.assertIn("COPY configs/gtk-dark.css /etc/gtk-3.0/gtk.css", content)
        self.assertIn(
            "COPY configs/gtk-dark.css /home/guiuser/.config/gtk-3.0/gtk.css", content
        )
        self.assertIn("COPY configs/gtk-4.0-dark.css /etc/gtk-4.0/gtk.css", content)
        self.assertIn(
            "COPY configs/gtk-4.0-dark.css /home/guiuser/.config/gtk-4.0/gtk.css",
            content,
        )

        # Required runtime files still copied & hi0-app linked
        self.assertIn(
            "COPY guest_launcher.py /usr/local/lib/hi0/guest_launcher.py", content
        )
        self.assertIn("COPY hi0_guest /usr/local/lib/hi0/hi0_guest", content)
        self.assertIn("COPY hi0_app.py /usr/local/lib/hi0/hi0_app.py", content)
        self.assertIn(
            "ln -sfn /usr/local/lib/hi0/hi0_app.py /usr/local/bin/hi0-app", content
        )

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

        # GTK settings must not reference removed Adwaita icon theme
        for ini_path in (GTK3_INI, GTK4_INI):
            with open(ini_path, "r", encoding="utf-8") as f:
                ini_text = f.read()
            self.assertIn("gtk-icon-theme-name=hicolor", ini_text)
            self.assertNotIn("gtk-icon-theme-name=Adwaita", ini_text)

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

        with open(PROFILE_SH, "r", encoding="utf-8") as f:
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

        with open(ENTRYPOINT_SH, "r", encoding="utf-8") as f:
            text = f.read()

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

        # Persistent host-backed user state bound via symlink-safe helpers
        self.assertIn("/var/lib/hi0-state", text)
        self.assertIn(
            "seed_and_link_persist_dir /var/lib/hi0-state/browser-profile /var/lib/hi0-browser-profile",
            text,
        )
        self.assertIn(
            "seed_and_link_persist_dir /var/lib/hi0-state/config/chromium /home/guiuser/.config/chromium",
            text,
        )
        self.assertIn(
            "seed_and_link_persist_dir /var/lib/hi0-state/config/foot /home/guiuser/.config/foot",
            text,
        )

        # Unified PYTHONUSERBASE=/opt/hi0-apps/user/python
        self.assertIn("export PYTHONUSERBASE=/opt/hi0-apps/user/python", text)
        self.assertIn("/opt/hi0-apps/user/python/bin", text)

        # Proxy propagation into /etc/environment, /run/hi0-proxy.env, and /run/hi0-gui-session.sh
        self.assertIn("HI0_EGRESS_PROXY_URL", text)
        self.assertIn("/etc/environment", text)
        self.assertIn("/run/hi0-proxy.env", text)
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
            self.assertIn(pvar, text)

        # WSL2 cgroupv2 confinement BEFORE exec setpriv
        self.assertIn("/sys/fs/cgroup/cgroup.controllers", text)
        self.assertIn(
            'HI0_WSL_CGROUP_PATH="${HI0_WSL_CGROUP_PATH:-/hi0-computer}"', text
        )
        cg_write_idx = text.index("cgroup.procs")
        fw_idx = text.index("/usr/local/bin/hi0-firewall.sh")
        setpriv_idx = text.index("exec setpriv --reuid=1000")
        self.assertLess(fw_idx, cg_write_idx)
        self.assertLess(cg_write_idx, setpriv_idx)

        # Plan A: `exec setpriv` drops CAP_NET_ADMIN, CAP_NET_RAW & CAP_SYS_ADMIN ON PID 1 ITSELF
        # WITHOUT `--no-new-privs`, using tini -s (with python fallback only if tini is missing)
        expected_setpriv_prefix = (
            "exec setpriv --reuid=1000 --regid=1000 --init-groups "
            "--inh-caps=-net_admin,-net_raw,-sys_admin "
            "--bounding-set=-net_admin,-net_raw,-sys_admin -- "
        )
        self.assertIn(
            f"{expected_setpriv_prefix}tini -s -- /bin/sh /run/hi0-gui-session.sh", text
        )
        self.assertIn(f"{expected_setpriv_prefix}python3 -c '", text)
        self.assertNotIn("--no-new-privs", text)

        # Root-on-reboot symlink hardening preserved
        self.assertIn("path_has_no_symlinks()", text)
        self.assertIn("safe_ensure_user_file 0600", text)
        self.assertIn("os.replace(tmp_path, gpu_json)", text)

    def test_launcher_token_isolated_under_hi0launcher_and_unset_before_tini(
        self,
    ) -> None:
        with open(CONTAINERFILE, "r", encoding="utf-8") as f:
            cf_text = f.read()
        self.assertIn("groupadd --gid 1001 hi0launcher", cf_text)
        self.assertIn(
            "useradd --uid 1001 --gid 1001 --no-create-home --shell /usr/sbin/nologin hi0launcher",
            cf_text,
        )
        self.assertIn("/run/hi0-launcher", cf_text)
        self.assertIn("chown guiuser:hi0launcher /run/hi0-launcher", cf_text)
        self.assertIn("chmod 2750 /run/hi0-launcher", cf_text)

        with open(ENTRYPOINT_SH, "r", encoding="utf-8") as f:
            ep_text = f.read()

        # Token ingested from read-only host secret file, WSL stdin, or fallback env into 0600 UID 1001 file
        self.assertIn("/run/hi0-launcher-secrets/token", ep_text)
        self.assertIn("HI0_LAUNCHER_TOKEN_STDIN", ep_text)
        self.assertIn("/run/hi0-launcher.token", ep_text)
        self.assertIn("os.fchown(fd, 1001, 1001)", ep_text)
        self.assertIn("os.fchmod(fd, 0o600)", ep_text)

        # HI0_LAUNCHER_TOKEN MUST be unset BEFORE launching auth proxy and BEFORE exec setpriv --reuid=1000 tini
        unset_idx = ep_text.index("unset HI0_LAUNCHER_TOKEN")
        auth_proxy_idx = ep_text.index(
            "setpriv --reuid=1001 --regid=1001 --clear-groups"
        )
        tini_idx = ep_text.index("exec setpriv --reuid=1000")
        self.assertLess(unset_idx, auth_proxy_idx)
        self.assertLess(unset_idx, tini_idx)

        # Auth proxy drops all caps, loads token from file with unlink, and backend enforces SO_PEERCRED UID 1001
        self.assertIn(
            "--inh-caps=-all --bounding-set=-all -- env HI0_LAUNCHER_TOKEN_FILE=/run/hi0-launcher.token HI0_LAUNCHER_TOKEN_UNLINK=1",
            ep_text,
        )
        self.assertIn("--auth-proxy", ep_text)
        self.assertIn(
            "--unix-socket /run/hi0-launcher/backend.sock --allowed-peer-uid 1001",
            ep_text,
        )

    def test_entrypoint_symlink_helpers_refuse_leaf_and_parent_symlinks(self) -> None:
        with open(ENTRYPOINT_SH, "r", encoding="utf-8") as f:
            text = f.read()
        start_idx = text.index("# Symlink-safe helpers for root boot operations")
        end_idx = text.index("# WSL2 mode:")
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

            symlinked_file = os.path.join(dotfiles_dir, "gitconfig")
            os.symlink(victim, symlinked_file)
            symlinked_parent = os.path.join(user_root, "npm-global")
            os.symlink(outside, symlinked_parent)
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
            res = subprocess.run(
                ["sh", "-c", script],
                check=False,
                capture_output=True,
                text=True,
                timeout=10,
            )
            self.assertEqual(res.returncode, 0, res.stderr)

            with open(victim, "r", encoding="utf-8") as f:
                self.assertEqual(f.read(), "DO_NOT_TOUCH")
            self.assertEqual(stat.S_IMODE(os.lstat(victim).st_mode), 0o700)
            self.assertEqual(stat.S_IMODE(os.lstat(outside_bin).st_mode), 0o700)
            self.assertFalse(os.path.exists(os.path.join(outside, "newdir")))
            self.assertTrue(
                os.path.isdir(normal_dir) and not os.path.islink(normal_dir)
            )
            self.assertEqual(stat.S_IMODE(os.lstat(normal_dir).st_mode), 0o755)
            self.assertTrue(
                os.path.isfile(normal_file) and not os.path.islink(normal_file)
            )
            self.assertEqual(stat.S_IMODE(os.lstat(normal_file).st_mode), 0o600)

    def test_gui_session_parallelizes_wlandr_atspi_and_guest_launcher(self) -> None:
        with open(ENTRYPOINT_SH, "r", encoding="utf-8") as f:
            ep_text = f.read()

        session_match = re.search(
            r"cat >/run/hi0-gui-session\.sh <<'HI0_GUI_SESSION_EOF'\n(.*?)\nHI0_GUI_SESSION_EOF",
            ep_text,
            re.DOTALL,
        )
        self.assertIsNotNone(
            session_match, "Missing /run/hi0-gui-session.sh heredoc in entrypoint.sh"
        )
        assert session_match is not None
        session_script = session_match.group(1)

        dbus_match = re.search(
            r"exec dbus-run-session -- sh -c '\n(.*?)\n'",
            session_script,
            re.DOTALL,
        )
        self.assertIsNotNone(
            dbus_match,
            "Missing dbus-run-session sh -c block in /run/hi0-gui-session.sh",
        )
        assert dbus_match is not None
        dbus_body = dbus_match.group(1)

        # Both the generated session script and the inner dbus-run-session body must be valid POSIX sh
        for label, script_body in (
            ("hi0-gui-session.sh", session_script),
            ("dbus-run-session body", dbus_body),
        ):
            res = subprocess.run(
                ["sh", "-n"],
                input=script_body,
                check=False,
                capture_output=True,
                text=True,
                timeout=10,
            )
            self.assertEqual(
                res.returncode, 0, f"{label} syntax check failed: {res.stderr}"
            )

        # Hardcoded 200ms sleep and blocking Wayland polling loop must be removed
        self.assertNotIn("sleep 0.2", dbus_body)
        self.assertNotIn("while [ ! -S /run/hi0-gui/wayland-0 ]", dbus_body)

        # wlandr starts immediately in the background before AT-SPI setup and guest_launcher.py
        wlandr_idx = dbus_body.index("wlandr --profile session")
        atspi_idx = dbus_body.index("/usr/libexec/at-spi-bus-launcher")
        launcher_idx = dbus_body.index("exec env HI0_GUEST_LAUNCHER_PORT=")
        self.assertLess(wlandr_idx, atspi_idx)
        self.assertLess(atspi_idx, launcher_idx)
        self.assertRegex(
            dbus_body,
            r"wlandr --profile session[^\n]*>/tmp/hi0-wlandr\.log 2>&1 &",
        )

        # AT-SPI launcher and dbus-send property setup run in a background subshell with a bounded retry loop
        self.assertRegex(
            dbus_body,
            r"\(\s*\n\s*/usr/libexec/at-spi-bus-launcher --launch-immediately >/tmp/hi0-atspi\.log 2>&1 &",
        )
        self.assertIn("sleep 0.025", dbus_body)
        self.assertIn(
            "string:org.a11y.Status string:IsEnabled variant:boolean:true", dbus_body
        )
        self.assertIn(
            "string:org.a11y.Status string:ScreenReaderEnabled variant:boolean:true",
            dbus_body,
        )
        self.assertRegex(dbus_body, r"\)\s*&")

        # Security and UID isolation boundaries remain intact
        self.assertIn("umask 0022", session_script)
        self.assertIn(
            "--unix-socket /run/hi0-launcher/backend.sock --allowed-peer-uid 1001",
            dbus_body,
        )
        self.assertIn(
            "setpriv --reuid=1001 --regid=1001 --clear-groups --inh-caps=-all --bounding-set=-all",
            ep_text,
        )
        self.assertIn(
            "exec setpriv --reuid=1000 --regid=1000 --init-groups "
            "--inh-caps=-net_admin,-net_raw,-sys_admin "
            "--bounding-set=-net_admin,-net_raw,-sys_admin -- "
            "tini -s -- /bin/sh /run/hi0-gui-session.sh",
            ep_text,
        )

        # Behavioral check: verify the AT-SPI retry subshell retries until org.a11y.Bus responds
        atspi_block_match = re.search(
            r"if \[ -x /usr/libexec/at-spi-bus-launcher \]; then\n(.*?)\n  fi",
            dbus_body,
            re.DOTALL,
        )
        self.assertIsNotNone(atspi_block_match)
        assert atspi_block_match is not None
        with tempfile.TemporaryDirectory() as tmp:
            fake_bin = os.path.join(tmp, "bin")
            os.makedirs(fake_bin, exist_ok=True)
            fake_launcher = os.path.join(fake_bin, "at-spi-bus-launcher")
            fake_dbus_send = os.path.join(fake_bin, "dbus-send")
            attempts_file = os.path.join(tmp, "attempts")
            log_file = os.path.join(tmp, "dbus.log")
            atspi_log = os.path.join(tmp, "atspi.log")

            with open(fake_launcher, "w", encoding="utf-8") as f:
                f.write("#!/bin/sh\necho launched\n")
            os.chmod(fake_launcher, 0o755)

            with open(fake_dbus_send, "w", encoding="utf-8") as f:
                f.write(
                    "#!/bin/sh\n"
                    f'count=0; [ -f "{attempts_file}" ] && count=$(cat "{attempts_file}")\n'
                    "count=$((count + 1))\n"
                    f'printf "%s" "$count" > "{attempts_file}"\n'
                    f'printf "%s\\n" "$*" >> "{log_file}"\n'
                    'if [ "$count" -lt 3 ]; then exit 1; fi\n'
                    "exit 0\n"
                )
            os.chmod(fake_dbus_send, 0o755)

            test_block = (
                atspi_block_match.group(1)
                .replace("/usr/libexec/at-spi-bus-launcher", fake_launcher)
                .replace("/tmp/hi0-atspi.log", atspi_log)
            )
            env = {
                "PATH": f"{fake_bin}:{os.environ.get('PATH', '/usr/bin:/bin')}",
            }
            probe = subprocess.run(
                ["sh", "-c", f"set -eu\n{test_block}\nwait\n"],
                check=False,
                env=env,
                capture_output=True,
                text=True,
                timeout=10,
            )
            self.assertEqual(probe.returncode, 0, probe.stderr)
            with open(log_file, "r", encoding="utf-8") as f:
                calls = [line.strip() for line in f if line.strip()]
            # 2 failed IsEnabled attempts + 1 succeeded IsEnabled + 1 ScreenReaderEnabled
            self.assertEqual(len(calls), 4)
            self.assertIn("string:IsEnabled", calls[0])
            self.assertIn("string:IsEnabled", calls[1])
            self.assertIn("string:IsEnabled", calls[2])
            self.assertIn("string:ScreenReaderEnabled", calls[3])


if __name__ == "__main__":
    unittest.main()
