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
ENTRYPOINT_SH = os.path.join(CONTAINER_DIR, "entrypoint.sh")
INSTALL_APP_SH = os.path.join(CONTAINER_DIR, "hi0-install-app")
UNINSTALL_APP_SH = os.path.join(CONTAINER_DIR, "hi0-uninstall-app")
CAPABILITY_PY = os.path.join(CONTAINER_DIR, "hi0-capability")
CANVAS_HTML = os.path.join(CONTAINER_DIR, "canvas.html")


def _load_capability_module():
    loader = importlib.machinery.SourceFileLoader("hi0_capability_test", CAPABILITY_PY)
    spec = importlib.util.spec_from_loader("hi0_capability_test", loader)
    mod = importlib.util.module_from_spec(spec)
    loader.exec_module(mod)
    return mod


class TestContainerScriptsAndCanvas(unittest.TestCase):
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

    def test_entrypoint_removes_shelluser_write_access_from_guiuser_path_dirs(self) -> None:
        with open(ENTRYPOINT_SH, "r", encoding="utf-8") as f:
            text = f.read()

        # Extract guiuser PATH from entrypoint.sh
        m = re.search(r'export PATH="([^"]+)"', text)
        self.assertIsNotNone(m, "Could not find guiuser PATH export in entrypoint.sh")
        gui_path_entries = [p for p in m.group(1).split(":") if p.startswith(("/opt/hi0-apps/user", "/home/guiuser"))]
        self.assertGreater(len(gui_path_entries), 0)

        # Find all `chmod 2775 ...` lines in entrypoint.sh and verify NO guiuser PATH dir or its parent /opt/hi0-apps/user is 2775
        group_writable_tokens: set[str] = set()
        for line in text.splitlines():
            stripped = line.strip()
            if stripped.startswith("chmod 2775 ") or stripped.startswith("chmod 0775 ") or stripped.startswith("chmod 775 "):
                cleaned = stripped.split("||", 1)[0]
                for tok in cleaned.split()[2:]:
                    group_writable_tokens.add(tok.strip())

        self.assertNotIn("/opt/hi0-apps/user", group_writable_tokens)
        # P0-4c: applications, apps, and rustup MUST NOT be group-writable (2775)
        for hardened_dir in (
            "/opt/hi0-apps/user/applications",
            "/opt/hi0-apps/user/apps",
            "/opt/hi0-apps/user/rustup",
        ):
            self.assertNotIn(
                hardened_dir,
                group_writable_tokens,
                f"{hardened_dir} must be guiuser:root 0755, NOT group-writable (2775)",
            )
            self.assertRegex(text, rf"GUI_PROTECTED_PATH_DIRS=\"[^\"]*{re.escape(hardened_dir)}")
            self.assertRegex(text, rf"chmod -R go-w[^\n]*{re.escape(hardened_dir)}")

        # P0-4c: guiuser's .gitconfig, .npmrc, and .ssh MUST be isolated from shelluser writes
        self.assertIn("chown -R guiuser:root /opt/hi0-apps/user/gui-dotfiles", text)
        self.assertIn("chmod 0700 /opt/hi0-apps/user/gui-dotfiles /opt/hi0-apps/user/gui-dotfiles/ssh", text)
        self.assertIn("chmod 0600 /opt/hi0-apps/user/gui-dotfiles/gitconfig /opt/hi0-apps/user/gui-dotfiles/npmrc", text)
        self.assertIn("link_persist_dir /opt/hi0-apps/user/gui-dotfiles/ssh /home/guiuser/.ssh", text)
        self.assertIn("link_persist_file /opt/hi0-apps/user/gui-dotfiles/gitconfig /home/guiuser/.gitconfig", text)
        self.assertIn("link_persist_file /opt/hi0-apps/user/gui-dotfiles/npmrc /home/guiuser/.npmrc", text)
        self.assertNotIn('link_persist_dir /opt/hi0-apps/user/dotfiles/ssh "$dev_home/.ssh"', text)
        self.assertNotIn('link_persist_file /opt/hi0-apps/user/dotfiles/gitconfig "$dev_home/.gitconfig"', text)
        self.assertNotIn('link_persist_file /opt/hi0-apps/user/dotfiles/npmrc "$dev_home/.npmrc"', text)
        for entry in gui_path_entries:
            self.assertNotIn(entry, group_writable_tokens, f"guiuser PATH dir {entry} must NOT be group-writable (2775)")
            parent = os.path.dirname(entry)
            if parent.startswith("/opt/hi0-apps/user"):
                self.assertNotIn(parent, group_writable_tokens, f"Parent {parent} of guiuser PATH dir {entry} must NOT be 2775")

        # Containerfile defines guiuser with primary gid=2000 (hi0ws) and NO 'guiuser' group in /etc/group,
        # so root helpers & entrypoint MUST use guiuser:root (never invalid guiuser:guiuser),
        # strip group/world write bits on bin/shims dirs, and set umask 0022 in guiuser session.
        self.assertNotIn("guiuser:guiuser", text)
        self.assertIn("chown guiuser:root", text)
        self.assertIn("chown -R guiuser:root /home/guiuser/.local", text)
        self.assertIn("/opt/hi0-apps ", text)
        self.assertIn("chmod -R go-w", text)
        for bin_dir in (
            "/opt/hi0-apps/user/bin",
            "/opt/hi0-apps/user/python/bin",
            "/opt/hi0-apps/user/py-tools/bin",
            "/opt/hi0-apps/user/npm-global/bin",
            "/opt/hi0-apps/user/pnpm",
            "/opt/hi0-apps/user/bun/bin",
            "/opt/hi0-apps/user/cargo/bin",
            "/opt/hi0-apps/user/go/bin",
            "/opt/hi0-apps/user/mise/shims",
            "/home/guiuser/.local",
        ):
            self.assertRegex(text, rf"chmod -R go-w[^\n]*{re.escape(bin_dir)}")
        self.assertRegex(
            text,
            r"(?:exec su -s /bin/sh guiuser -c '|<<'HI0_GUI_SESSION_EOF')\s*set -eu\s+umask 0022\b",
        )
        self.assertIn("chmod 0755 /run/hi0-gui-session.sh", text)

        with open(INSTALL_APP_SH, "r", encoding="utf-8") as f:
            install_text = f.read()
        self.assertNotIn("guiuser:guiuser", install_text)
        self.assertIn("chown guiuser:root", install_text)

    def test_hi0_install_app_stages_deb_in_0700_dir_before_sha256_and_blocks_apps_json_symlinks(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            bin_dir = os.path.join(tmp, "bin")
            run_dir = os.path.join(tmp, "run")
            ws_dir = os.path.join(tmp, "workspace")
            apps_root = os.path.join(tmp, "opt-hi0-apps")
            os.makedirs(bin_dir, exist_ok=True)
            os.makedirs(run_dir, exist_ok=True)
            os.makedirs(ws_dir, exist_ok=True)
            os.makedirs(os.path.join(apps_root, "user", "debs"), exist_ok=True)

            apt_log = os.path.join(tmp, "apt.log")
            flock_log = os.path.join(tmp, "flock.log")

            # Fake flock that records when lock was acquired
            fake_flock = os.path.join(bin_dir, "flock")
            with open(fake_flock, "w", encoding="utf-8") as f:
                f.write(
                    f"#!/usr/bin/env python3\n"
                    f"import sys\n"
                    f"with open({flock_log!r}, 'a', encoding='utf-8') as f:\n"
                    f"    f.write(' '.join(sys.argv[1:]) + '\\n')\n"
                )
            os.chmod(fake_flock, 0o755)

            # Fake apt-get that records arguments AND inspects the staged .deb mode/location at install time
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
                "HI0_SKIP_APT_LISTS_CLEAN": "1",
            }

            # 1. Valid .deb is staged into 0700 run_dir/hi0-deb.* BEFORE apt-get, and staging dir is cleaned up on exit
            res_ok = subprocess.run([INSTALL_APP_SH, src_deb], env=base_env, capture_output=True, text=True, timeout=15)
            self.assertEqual(res_ok.returncode, 0, res_ok.stderr)
            with open(apt_log, "r", encoding="utf-8") as f:
                entries = [json.loads(line) for line in f if line.strip()]
            install_call = next(e for e in entries if "install" in e["args"])
            self.assertIsNotNone(install_call["debArg"])
            self.assertTrue(
                os.path.dirname(install_call["debArg"]).startswith(os.path.join(run_dir, "hi0-deb.")),
                f"apt-get must receive private /run/hi0-deb.* copy, got: {install_call['debArg']}",
            )
            self.assertEqual(install_call["parentMode"], 0o700)
            # Temp staging dir must be removed after completion
            leftover_stage = [n for n in os.listdir(run_dir) if n.startswith("hi0-deb.")]
            self.assertEqual(leftover_stage, [])

            manifest_file = os.path.join(ws_dir, ".hi0", "apps.json")
            with open(manifest_file, "r", encoding="utf-8") as f:
                manifest = json.load(f)
            self.assertEqual(manifest["installedDebs"], ["demo_1.0_arm64.deb"])

            # 2. Unverified .deb fails SHA-256 check, never calls apt-get, and leaves zero hi0-deb.* temp dirs
            bad_deb = os.path.join(ws_dir, "evil_1.0_arm64.deb")
            with open(bad_deb, "wb") as f:
                f.write(b"tampered-deb-payload")
            before_apt_lines = len(entries)
            res_bad = subprocess.run([INSTALL_APP_SH, bad_deb], env=base_env, capture_output=True, text=True, timeout=15)
            self.assertNotEqual(res_bad.returncode, 0)
            with open(apt_log, "r", encoding="utf-8") as f:
                after_entries = [json.loads(line) for line in f if line.strip()]
            self.assertEqual(len(after_entries), before_apt_lines)
            self.assertEqual([n for n in os.listdir(run_dir) if n.startswith("hi0-deb.")], [])

            # 3. Symlink guard: if /workspace/.hi0/apps.json is a symlink to a victim file, victim MUST NOT be overwritten
            victim = os.path.join(tmp, "victim-secret.txt")
            with open(victim, "w", encoding="utf-8") as f:
                f.write("DO_NOT_CLOBBER")
            os.unlink(manifest_file)
            os.symlink(victim, manifest_file)

            subprocess.run([INSTALL_APP_SH, "ripgrep"], env=base_env, capture_output=True, text=True, timeout=15)
            with open(victim, "r", encoding="utf-8") as f:
                self.assertEqual(f.read(), "DO_NOT_CLOBBER")
            self.assertTrue(os.path.islink(manifest_file))

            # 4. Symlink guard: if /workspace/.hi0 itself is a symlink to another directory, target dir MUST NOT be written
            outside_dir = os.path.join(tmp, "outside-dir")
            os.makedirs(outside_dir, exist_ok=True)
            shutil.rmtree(os.path.join(ws_dir, ".hi0"))
            os.symlink(outside_dir, os.path.join(ws_dir, ".hi0"))

            subprocess.run([INSTALL_APP_SH, "jq"], env=base_env, capture_output=True, text=True, timeout=15)
            self.assertFalse(os.path.exists(os.path.join(outside_dir, "apps.json")))

    def test_canvas_html_cloud_abyss_tokens_and_bilingual_convergence(self) -> None:
        with open(CANVAS_HTML, "r", encoding="utf-8") as f:
            html = f.read()

        # Cloud & Abyss v2.2 canonical fallback surfaces (#F9F9FA / #05070A), no legacy cold-blue #F2F5F9
        self.assertIn("--hi0-canvas: #F9F9FA;", html)
        self.assertIn("--hi0-canvas: #05070A;", html)
        self.assertNotIn("#F2F5F9", html)
        self.assertNotIn("#EBF0F6", html)

        # Fallback tokens must appear BEFORE <link rel="stylesheet" href="/sdk/hi0-app.css" />
        sdk_idx = html.index('<link rel="stylesheet" href="/sdk/hi0-app.css"')
        self.assertLess(html.index("--hi0-canvas: #F9F9FA;"), sdk_idx)
        self.assertNotIn("--hi0-canvas:", html[sdk_idx:])

        # Strict bilingual convergence: only zh-Hans and en locales remain
        for removed_locale in ("zh-Hant", "pt-BR", ":root:lang(ja)", ":root:lang(ko)", "pageTitle: 'キャンバス", "pageTitle: '캔버스", "pageTitle: 'Canevas", "pageTitle: 'Холст"):
            self.assertNotIn(removed_locale, html)
        self.assertIn("'zh-Hans':", html)
        self.assertIn("en:", html)

    def test_containerfile_copies_hi0_guest_package_alongside_guest_launcher(self) -> None:
        containerfile_path = os.path.join(CONTAINER_DIR, "Containerfile")
        with open(containerfile_path, "r", encoding="utf-8") as f:
            content = f.read()
        self.assertIn("COPY guest_launcher.py /usr/local/lib/hi0/guest_launcher.py", content)
        self.assertIn("COPY hi0_guest /usr/local/lib/hi0/hi0_guest", content)

    def test_entrypoint_wraps_session_with_pid1_zombie_reaper(self) -> None:
        entrypoint_path = os.path.join(CONTAINER_DIR, "entrypoint.sh")
        res = subprocess.run(["sh", "-n", entrypoint_path], capture_output=True, text=True, timeout=10)
        self.assertEqual(res.returncode, 0, f"entrypoint.sh syntax check failed: {res.stderr}")
        with open(entrypoint_path, "r", encoding="utf-8") as f:
            script = f.read()
        self.assertIn("os.waitpid(-1, 0)", script)
        self.assertIn("/run/hi0-gui-session.sh", script)


if __name__ == "__main__":
    unittest.main()
