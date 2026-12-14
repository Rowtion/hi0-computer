import hashlib
import importlib.machinery
import importlib.util
import json
import os
import re
import shutil
import stat
import subprocess
import tempfile
import unittest

CONTAINER_DIR = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
CONTAINERFILE = os.path.join(CONTAINER_DIR, "Containerfile")
ENTRYPOINT_SH = os.path.join(CONTAINER_DIR, "entrypoint.sh")
PROFILE_SH = os.path.join(CONTAINER_DIR, "configs", "hi0-profile.sh")
MIMEAPPS = os.path.join(CONTAINER_DIR, "configs", "mimeapps.list")
INSTALL_APP_SH = os.path.join(CONTAINER_DIR, "hi0-install-app")
UNINSTALL_APP_SH = os.path.join(CONTAINER_DIR, "hi0-uninstall-app")
CAPABILITY_PY = os.path.join(CONTAINER_DIR, "hi0-capability")


def _load_capability_module():
    loader = importlib.machinery.SourceFileLoader("hi0_capability_test", CAPABILITY_PY)
    spec = importlib.util.spec_from_loader("hi0_capability_test", loader)
    mod = importlib.util.module_from_spec(spec)
    loader.exec_module(mod)
    return mod


class TestContainerScriptsHardening(unittest.TestCase):
    def test_apt_lock_migrated_to_run_across_all_root_helpers(self) -> None:
        old_lock = os.environ.pop("HI0_APT_LOCK", None)
        try:
            cap = _load_capability_module()
            self.assertEqual(cap.LOCK_PATH, "/run/hi0-apt.lock")
        finally:
            if old_lock is not None:
                os.environ["HI0_APT_LOCK"] = old_lock

        for script_path in (INSTALL_APP_SH, UNINSTALL_APP_SH):
            with open(script_path, "r", encoding="utf-8") as f:
                body = f.read()
            self.assertNotIn("/tmp/hi0-apt.lock", body, f"Legacy /tmp lock still in {script_path}")
            self.assertIn("/run/hi0-apt.lock", body, f"Missing /run/hi0-apt.lock in {script_path}")

    def test_containerfile_zero_nopasswd_sudo_unified_guiuser_and_legacy_cut(self) -> None:
        with open(CONTAINERFILE, "r", encoding="utf-8") as f:
            content = f.read()

        # Zero NOPASSWD sudoers and zero sudo package in Containerfile
        self.assertNotIn("NOPASSWD", content)
        self.assertNotIn("/etc/sudoers", content)
        self.assertNotRegex(content, r"(?m)^\s+sudo\s*\\?$")

        # Unified unprivileged user guiuser (UID 1000, private primary group guiuser GID 1000)
        self.assertIn("groupadd --gid 1000 guiuser", content)
        self.assertIn("useradd --uid 1000 --gid 1000 --create-home --shell /bin/bash guiuser", content)
        self.assertNotIn("shelluser", content)
        self.assertNotIn("hi0ws", content)

        # /opt/hi0-apps and /opt/hi0-apps/user/debs strictly root-owned
        self.assertIn("chown root:root /opt/hi0-apps", content)
        self.assertIn("/opt/hi0-apps/user/debs", content)

        # Zero pre-installed chromium, nautilus, xwayland-satellite, pcmanfm, canvas.html, git-credential-hi0
        for removed in (
            "chromium",
            "nautilus",
            "xwayland-satellite",
            "pcmanfm",
            "canvas.html",
            "git-credential-hi0",
        ):
            self.assertNotIn(removed, content.lower(), f"Removed legacy item still in Containerfile: {removed}")

        # Required runtime files still copied
        self.assertIn("COPY guest_launcher.py /usr/local/lib/hi0/guest_launcher.py", content)
        self.assertIn("COPY hi0_guest /usr/local/lib/hi0/hi0_guest", content)
        self.assertIn("COPY configs/hi0-app.css /usr/local/lib/hi0/themes/hi0-app.css", content)

        # Deleted legacy files must not exist on disk
        for deleted_rel in (
            "canvas.html",
            "git-credential-hi0",
            os.path.join("hi0_guest", "browser_tabs.py"),
            os.path.join("configs", "pcmanfm.conf"),
        ):
            self.assertFalse(
                os.path.exists(os.path.join(CONTAINER_DIR, deleted_rel)),
                f"Legacy file should be deleted: {deleted_rel}",
            )

        with open(PROFILE_SH, "r", encoding="utf-8") as f:
            profile_text = f.read()
        self.assertIn("umask 0022", profile_text)
        self.assertNotIn("umask 0002", profile_text)
        self.assertNotIn("shelluser", profile_text)

        with open(MIMEAPPS, "r", encoding="utf-8") as f:
            mime_text = f.read()
        self.assertNotIn("Nautilus", mime_text)

    def test_entrypoint_unified_guiuser_root_owned_system_dirs_and_safe_replay(self) -> None:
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

        # System trees under /opt/hi0-apps stay root-owned (never chown guiuser on /opt/hi0-apps or user/debs)
        self.assertIn("safe_chown root:root", text)
        self.assertIn("/opt/hi0-apps/user/debs", text)
        self.assertIn("chown -hRP root:root /opt/hi0-apps/user/debs", text)

        # Root-on-reboot symlink hardening: zero unguarded touch/chmod/chgrp/bookmarks writes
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
        self.assertIn("su -s /bin/sh guiuser -c 'printf \"file:///host Host Workspace\\n\" >> /home/guiuser/.config/gtk-3.0/bookmarks'", text)
        self.assertIn("os.replace(tmp_path, gpu_json)", text)
        self.assertNotIn("/tmp/hi0-app-replay.log", text)
        self.assertNotIn("/tmp/hi0-capability-replay.log", text)
        self.assertIn("/run/hi0-app-replay.log", text)
        self.assertIn("/run/hi0-capability-replay.log", text)

        # Replay of apps.json must NOT use unquoted shell word-splitting `for target in $missing_targets`
        self.assertNotIn("for target in $missing_targets", text)
        self.assertIn('subprocess.run(["/usr/local/sbin/hi0-install-app", target]', text)

        # Session sets umask 0022 and wraps PID 1 zombie reaper
        self.assertRegex(
            text,
            r"(?:exec su -s /bin/sh guiuser -c '|<<'HI0_GUI_SESSION_EOF')\s*set -eu\s+umask 0022\b",
        )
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

    def test_hi0_install_app_stages_deb_blocks_symlinks_and_keeps_debs_root_owned(self) -> None:
        with open(INSTALL_APP_SH, "r", encoding="utf-8") as f:
            install_text = f.read()
        self.assertNotIn("chown guiuser:", install_text)
        self.assertNotIn("hi0ws", install_text)
        self.assertNotRegex(install_text, r"\bchown\s+(?!-h)\S+")

        with tempfile.TemporaryDirectory() as tmp:
            bin_dir = os.path.join(tmp, "bin")
            run_dir = os.path.join(tmp, "run")
            ws_dir = os.path.join(tmp, "workspace")
            apps_root = os.path.join(tmp, "opt-hi0-apps")
            opt_link_dir = os.path.join(tmp, "opt-links")
            os.makedirs(bin_dir, exist_ok=True)
            os.makedirs(run_dir, exist_ok=True)
            os.makedirs(ws_dir, exist_ok=True)
            os.makedirs(os.path.join(apps_root, "user", "debs"), exist_ok=True)
            os.makedirs(opt_link_dir, exist_ok=True)

            apt_log = os.path.join(tmp, "apt.log")
            flock_log = os.path.join(tmp, "flock.log")

            fake_flock = os.path.join(bin_dir, "flock")
            with open(fake_flock, "w", encoding="utf-8") as f:
                f.write(
                    f"#!/usr/bin/env python3\n"
                    f"import sys\n"
                    f"with open({flock_log!r}, 'a', encoding='utf-8') as f:\n"
                    f"    f.write(' '.join(sys.argv[1:]) + '\\n')\n"
                )
            os.chmod(fake_flock, 0o755)

            fake_apt = os.path.join(bin_dir, "apt-get")
            with open(fake_apt, "w", encoding="utf-8") as f:
                f.write(
                    f"#!/usr/bin/env python3\n"
                    f"import json, os, stat, sys\n"
                    f"args = sys.argv[1:]\n"
                    f"deb_arg = next((a for a in args if a.endswith('.deb')), None)\n"
                    f"parent_mode = None\n"
                    f"if deb_arg and os.path.exists(deb_arg):\n"
                    f"    parent_mode = stat.S_IMODE(os.lstat(os.path.dirname(deb_arg)).st_mode)\n"
                    f"with open({apt_log!r}, 'a', encoding='utf-8') as f:\n"
                    f"    f.write(json.dumps({{'args': args, 'debArg': deb_arg, 'parentMode': parent_mode}}) + '\\n')\n"
                )
            os.chmod(fake_apt, 0o755)

            deb_bytes = b"!<arch>\ndebian-binary-verified-payload\n"
            good_sha = hashlib.sha256(deb_bytes).hexdigest()
            catalog_path = os.path.join(tmp, "app-catalog.json")
            with open(catalog_path, "w", encoding="utf-8") as f:
                json.dump({"catalog": [{"id": "demo", "artifactSha256": good_sha}]}, f)

            src_deb = os.path.join(ws_dir, "demo_1.0_arm64.deb")
            with open(src_deb, "wb") as f:
                f.write(deb_bytes)

            base_env = {
                **os.environ,
                "PATH": f"{bin_dir}:{os.environ.get('PATH', '')}",
                "PYTHONDONTWRITEBYTECODE": "1",
                "HI0_APT_LOCK": os.path.join(run_dir, "hi0-apt.lock"),
                "HI0_DEB_STAGE_DIR": run_dir,
                "HI0_APP_CATALOG_PATH": catalog_path,
                "HI0_WORKSPACE_DIR": ws_dir,
                "HI0_APPS_ROOT": apps_root,
                "HI0_OPT_LINK_DIR": opt_link_dir,
                "HI0_SKIP_APT_LISTS_CLEAN": "1",
            }

            # 1. Valid .deb is staged into 0700 run_dir/hi0-deb.* BEFORE apt-get, saved safely, and cleaned up
            res_ok = subprocess.run([INSTALL_APP_SH, src_deb], env=base_env, capture_output=True, text=True, timeout=15)
            self.assertEqual(res_ok.returncode, 0, res_ok.stderr)
            with open(apt_log, "r", encoding="utf-8") as f:
                entries = [json.loads(line) for line in f if line.strip()]
            install_call = next(e for e in entries if "install" in e["args"])
            self.assertIsNotNone(install_call["debArg"])
            self.assertTrue(os.path.dirname(install_call["debArg"]).startswith(os.path.join(run_dir, "hi0-deb.")))
            self.assertEqual(install_call["parentMode"], 0o700)
            self.assertEqual([n for n in os.listdir(run_dir) if n.startswith("hi0-deb.")], [])

            saved_deb = os.path.join(apps_root, "user", "debs", "demo_1.0_arm64.deb")
            self.assertTrue(os.path.isfile(saved_deb) and not os.path.islink(saved_deb))
            self.assertEqual(stat.S_IMODE(os.lstat(saved_deb).st_mode), 0o644)

            manifest_file = os.path.join(ws_dir, ".hi0", "apps.json")
            with open(manifest_file, "r", encoding="utf-8") as f:
                manifest = json.load(f)
            self.assertEqual(manifest["installedDebs"], ["demo_1.0_arm64.deb"])

            # 2. P0-2 Symlink guard on /opt/hi0-apps/user/debs/<name>.deb -> victim MUST NOT be overwritten or chmodded!
            deb_victim = os.path.join(tmp, "hi0-uninstall-victim")
            with open(deb_victim, "w", encoding="utf-8") as f:
                f.write("ORIGINAL_PRIVILEGED_HELPER")
            os.chmod(deb_victim, 0o700)
            os.unlink(saved_deb)
            os.symlink(deb_victim, saved_deb)

            res_symlink_deb = subprocess.run([INSTALL_APP_SH, src_deb], env=base_env, capture_output=True, text=True, timeout=15)
            self.assertNotEqual(res_symlink_deb.returncode, 0, "Symlinked destination in user/debs MUST be rejected")
            with open(deb_victim, "r", encoding="utf-8") as f:
                self.assertEqual(f.read(), "ORIGINAL_PRIVILEGED_HELPER")
            self.assertEqual(stat.S_IMODE(os.lstat(deb_victim).st_mode), 0o700)
            self.assertTrue(os.path.islink(saved_deb))
            os.unlink(saved_deb)

            # 3. Symlinked user/debs directory itself MUST be rejected immediately
            outside_debs = os.path.join(tmp, "outside-debs")
            os.makedirs(outside_debs, exist_ok=True)
            shutil.rmtree(os.path.join(apps_root, "user", "debs"))
            os.symlink(outside_debs, os.path.join(apps_root, "user", "debs"))
            res_symlink_dir = subprocess.run([INSTALL_APP_SH, src_deb], env=base_env, capture_output=True, text=True, timeout=15)
            self.assertNotEqual(res_symlink_dir.returncode, 0)
            self.assertEqual(os.listdir(outside_debs), [])
            os.unlink(os.path.join(apps_root, "user", "debs"))
            os.makedirs(os.path.join(apps_root, "user", "debs"), exist_ok=True)

            # 4. Unverified .deb fails SHA-256 check, never calls apt-get, and leaves zero hi0-deb.* temp dirs
            bad_deb = os.path.join(ws_dir, "evil_1.0_arm64.deb")
            with open(bad_deb, "wb") as f:
                f.write(b"tampered-deb-payload")
            with open(apt_log, "r", encoding="utf-8") as f:
                before_apt_lines = len([ln for ln in f if ln.strip()])
            res_bad = subprocess.run([INSTALL_APP_SH, bad_deb], env=base_env, capture_output=True, text=True, timeout=15)
            self.assertNotEqual(res_bad.returncode, 0)
            with open(apt_log, "r", encoding="utf-8") as f:
                after_apt_lines = len([ln for ln in f if ln.strip()])
            self.assertEqual(after_apt_lines, before_apt_lines)
            self.assertEqual([n for n in os.listdir(run_dir) if n.startswith("hi0-deb.")], [])

            # 5. Symlink guard on /workspace/.hi0/apps.json
            victim = os.path.join(tmp, "victim-secret.txt")
            with open(victim, "w", encoding="utf-8") as f:
                f.write("DO_NOT_CLOBBER")
            os.unlink(manifest_file)
            os.symlink(victim, manifest_file)

            subprocess.run([INSTALL_APP_SH, "ripgrep"], env=base_env, capture_output=True, text=True, timeout=15)
            with open(victim, "r", encoding="utf-8") as f:
                self.assertEqual(f.read(), "DO_NOT_CLOBBER")
            self.assertTrue(os.path.islink(manifest_file))

            # 6. Symlink guard on /workspace/.hi0 directory
            outside_dir = os.path.join(tmp, "outside-dir")
            os.makedirs(outside_dir, exist_ok=True)
            shutil.rmtree(os.path.join(ws_dir, ".hi0"))
            os.symlink(outside_dir, os.path.join(ws_dir, ".hi0"))

            subprocess.run([INSTALL_APP_SH, "jq"], env=base_env, capture_output=True, text=True, timeout=15)
            self.assertFalse(os.path.exists(os.path.join(outside_dir, "apps.json")))

            # 7. hi0-uninstall-app safely cleans marker & manifest without following symlinks
            os.unlink(os.path.join(ws_dir, ".hi0"))
            os.makedirs(os.path.join(ws_dir, ".hi0"), exist_ok=True)
            with open(manifest_file, "w", encoding="utf-8") as f:
                json.dump({"installedPackages": ["ripgrep", "jq"], "installedDebs": []}, f)
            res_rm = subprocess.run([UNINSTALL_APP_SH, "apt", "ripgrep"], env=base_env, capture_output=True, text=True, timeout=15)
            self.assertEqual(res_rm.returncode, 0, res_rm.stderr)
            self.assertFalse(os.path.exists(os.path.join(apps_root, ".installed-ripgrep")))
            with open(manifest_file, "r", encoding="utf-8") as f:
                after_rm = json.load(f)
            self.assertEqual(after_rm["installedPackages"], ["jq"])

            # 8. Host root exec subcommands (--deb-url, --tarball-url, --link-opt) enforce HTTPS & symlink checks
            res_http_deb = subprocess.run(
                [INSTALL_APP_SH, "--deb-url", "http://example.com/evil.deb"],
                env=base_env,
                capture_output=True,
                text=True,
                timeout=15,
            )
            self.assertNotEqual(res_http_deb.returncode, 0)
            self.assertIn("HTTPS", res_http_deb.stderr)

            res_http_tar = subprocess.run(
                [INSTALL_APP_SH, "--tarball-url", "http://example.com/evil.tar.gz", "--app", "demo"],
                env=base_env,
                capture_output=True,
                text=True,
                timeout=15,
            )
            self.assertNotEqual(res_http_tar.returncode, 0)
            self.assertIn("HTTPS", res_http_tar.stderr)

            res_bad_id = subprocess.run(
                [INSTALL_APP_SH, "--link-opt", "../escape"],
                env=base_env,
                capture_output=True,
                text=True,
                timeout=15,
            )
            self.assertNotEqual(res_bad_id.returncode, 0)

            opt_dir = os.path.join(apps_root, "opt")
            os.makedirs(opt_dir, exist_ok=True)
            fake_opt_target = os.path.join(tmp, "evil-opt")
            os.makedirs(fake_opt_target, exist_ok=True)
            os.symlink(fake_opt_target, os.path.join(opt_dir, "evilapp"))
            res_symlink_opt = subprocess.run(
                [INSTALL_APP_SH, "--link-opt", "evilapp"],
                env=base_env,
                capture_output=True,
                text=True,
                timeout=15,
            )
            self.assertNotEqual(res_symlink_opt.returncode, 0)
            self.assertFalse(os.path.lexists(os.path.join(opt_link_dir, "evilapp")))


if __name__ == "__main__":
    unittest.main()
