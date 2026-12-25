import json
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

        # Required runtime files still copied, hi0-app linked, and bytecode precompiled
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

        with open(ENTRYPOINT_SH, encoding="utf-8") as f:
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

        # Root-on-reboot symlink hardening preserved
        self.assertIn("path_has_no_symlinks()", text)
        self.assertIn("safe_ensure_user_file 0600", text)
        self.assertIn("os.replace(tmp_path, gpu_json)", text)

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

        # Token ingested from read-only host secret file, WSL stdin, or fallback env into 0600 UID 1001 file
        self.assertIn("/run/hi0-launcher-secrets/token", ep_text)
        self.assertIn("HI0_LAUNCHER_TOKEN_STDIN", ep_text)
        self.assertIn("/run/hi0-launcher.token", ep_text)
        self.assertIn("os.fchown(fd, 1001, 1001)", ep_text)
        self.assertIn("os.fchmod(fd, 0o600)", ep_text)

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

    def test_entrypoint_symlink_helpers_refuse_leaf_and_parent_symlinks(self) -> None:
        with open(ENTRYPOINT_SH, encoding="utf-8") as f:
            text = f.read()
        start_idx = text.index("# Symlink-safe helpers for root boot operations")
        end_idx = text.index("# WSL2 mode:")
        helpers_src = text[start_idx:end_idx]

        persist_start_idx = text.index("link_persist_dir() {")
        persist_end_idx = text.index("link_persist_dir /workspace/downloads")
        persist_helpers_src = text[persist_start_idx:persist_end_idx]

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

            script = (
                "set -eu\n"
                + helpers_src
                + "\n"
                + persist_helpers_src
                + f'\nsafe_mkdir "{symlinked_parent}/newdir" "{symlinked_parent}/trailing_dir/" "{normal_dir}"\n'
                + f'safe_chmod 0755 "{symlinked_parent}/bin" "{normal_dir}"\n'
                + f'safe_ensure_user_file 0600 "{symlinked_file}" "{normal_file}"\n'
                + f'safe_chmod 0600 "{symlinked_file}"\n'
                # Trailing and repeated slashes must not bypass symlink detection
                + f'if path_has_no_symlinks "{symlinked_parent}/"; then exit 11; fi\n'
                + f'if path_has_no_symlinks "{symlinked_parent}///"; then exit 12; fi\n'
                + f'if path_has_no_symlinks "{symlinked_parent}//newdir/"; then exit 13; fi\n'
                + f'path_has_no_symlinks "{normal_dir}/"\n'
                # Root-level paths resolve parent to "/" and terminate cleanly
                + 'path_has_no_symlinks "/"\n'
                + 'path_has_no_symlinks "///"\n'
                + 'path_has_no_symlinks "/hi0_nonexistent_root_probe"\n'
                + '_resolve_parent_dir "/foo"; [ "$_parent_dir" = "/" ]\n'
                + '_resolve_parent_dir "/foo/"; [ "$_parent_dir" = "/" ]\n'
                + '_resolve_parent_dir "/"; [ "$_parent_dir" = "/" ]\n'
                # Relative paths without slashes must terminate cleanly and still reject symlinks
                + f'cd "{user_root}"\n'
                + 'if path_has_no_symlinks "npm-global"; then exit 14; fi\n'
                + 'if path_has_no_symlinks "npm-global/"; then exit 15; fi\n'
                + 'path_has_no_symlinks "dotfiles"\n'
                + 'path_has_no_symlinks "."\n'
                + '_resolve_parent_dir "dotfiles"; [ "$_parent_dir" = "." ]\n'
                # link_persist_dir must refuse symlinked parent dirs and allow valid parent dirs
                + f'link_persist_dir "{normal_dir}" "{symlinked_parent}/persisted_escape"\n'
                + f'link_persist_dir "{normal_dir}" "{valid_link_dst}"\n'
            )
            res = subprocess.run(
                ["sh", "-c", script],
                check=False,
                capture_output=True,
                text=True,
                timeout=10,
            )
            self.assertEqual(res.returncode, 0, res.stderr)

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

        # 1. Workspace permission checks & /dev/dxg probe use setpriv instead of PAM su
        ws_start = text.index("run_as_user_check()")
        ws_end = text.index("# Keep /dev/shm generous")
        ws_block = text[ws_start:ws_end]
        self.assertIn("setpriv --reuid=1000 --regid=1000 --init-groups --", ws_block)
        self.assertIn("runuser -u", ws_block)
        self.assertIn("can_rw_dir()", ws_block)
        self.assertIn("can_rx_dir()", ws_block)
        self.assertIn("_ws_fast_ok=", ws_block)
        self.assertNotIn("su -s /bin/sh", ws_block)

        gpu_start = text.index("# WSL2 DirectX 12 vGPU")
        gpu_end = text.index("# Propagate Host Egress Proxy env")
        gpu_block = text[gpu_start:gpu_end]
        self.assertNotIn('"su"', gpu_block)
        self.assertNotIn("su -s /bin/sh", gpu_block)
        self.assertIn('"setpriv"', gpu_block)
        self.assertIn('"--reuid=1000"', gpu_block)
        self.assertIn('"--regid=1000"', gpu_block)
        self.assertIn('"--init-groups"', gpu_block)

        # 2. ldconfig is guarded by config change, cache presence/non-emptiness, and mtime checks
        self.assertIn("_wsl_ldconf_changed=0", gpu_block)
        self.assertIn("_wsl_ldconf_changed=1", gpu_block)
        self.assertIn("[ ! -s /etc/ld.so.cache ]", gpu_block)
        self.assertIn(
            '[ -n "$(find /etc/ld.so.conf.d/hi0-wsl-gpu.conf -prune -newer /etc/ld.so.cache 2>/dev/null)" ]',
            gpu_block,
        )
        self.assertIn(
            '[ -n "$(find /usr/lib/wsl/lib -prune -newer /etc/ld.so.cache 2>/dev/null)" ]',
            gpu_block,
        )

        # Live behavioral test of the guarded ldconfig snippet
        ld_start = gpu_block.index("if [ -d /usr/lib/wsl/lib ]; then")
        ld_end = gpu_block.index("if [ -c /dev/dxg ]; then")
        ld_snippet = gpu_block[ld_start:ld_end]

        with tempfile.TemporaryDirectory() as tmp:
            wsl_lib = os.path.join(tmp, "wsl-lib")
            conf_file = os.path.join(tmp, "hi0-wsl-gpu.conf")
            cache_file = os.path.join(tmp, "ld.so.cache")
            marker_file = os.path.join(tmp, "ldconfig.calls")
            os.makedirs(wsl_lib, exist_ok=True)

            rewritten = (
                ld_snippet.replace("/usr/lib/wsl/lib", wsl_lib)
                .replace("/etc/ld.so.conf.d/hi0-wsl-gpu.conf", conf_file)
                .replace("/etc/ld.so.cache", cache_file)
            )
            stub_ldconfig = (
                f'ldconfig() {{ printf "1\\n" >> "{marker_file}"; '
                f'printf "cache" > "{cache_file}"; }}\n'
            )

            def _run_ld_guard() -> int:
                if os.path.exists(marker_file):
                    os.unlink(marker_file)
                proc = subprocess.run(
                    ["sh", "-eu", "-c", stub_ldconfig + rewritten],
                    check=False,
                    capture_output=True,
                    text=True,
                    timeout=10,
                )
                self.assertEqual(proc.returncode, 0, proc.stderr)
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

        # 3. nvidia-smi runs asynchronously in a detached capability-dropped helper with atomic replace
        probe_py_end = gpu_block.index("\nPY\n")
        probe_py = gpu_block[:probe_py_end]
        async_block = gpu_block[probe_py_end:]

        self.assertNotIn("nvidia-smi", probe_py)
        self.assertIn("adapter = None", probe_py)
        self.assertIn("os.replace(tmp_path, gpu_json)", probe_py)

        self.assertIn(
            "setpriv --reuid=1000 --regid=1000 --init-groups --inh-caps=-all --bounding-set=-all --",
            async_block,
        )
        self.assertIn(
            "env -u HI0_LAUNCHER_TOKEN -u _HI0_STDIN_LAUNCHER_TOKEN", async_block
        )
        self.assertIn('"--query-gpu=name"', async_block)
        self.assertIn('"--format=csv,noheader"', async_block)
        self.assertIn("timeout=2.0", async_block)
        self.assertIn("os.replace(tmp_path, gpu_json)", async_block)
        self.assertIn("</dev/null >/dev/null 2>&1 &", async_block)

        # Live behavioral test of the async nvidia-smi helper Python body
        helper_match = re.search(
            r"python3 -c '\n(.*?)\n' /usr/lib/wsl/lib/nvidia-smi",
            async_block,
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


if __name__ == "__main__":
    unittest.main()
