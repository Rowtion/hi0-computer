import os
import tarfile
import tempfile
import unittest

import sys

sys.path.insert(0, os.path.abspath(os.path.join(os.path.dirname(__file__), "..")))
import guest_launcher
import hi0_app


class Hi0AppUniversalPathTests(unittest.TestCase):
    def test_install_electron_tar_gz_generates_wayland_wrapper_desktop_and_icon(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            src_root = os.path.join(tmp, "src", "DemoIDE-arm64")
            os.makedirs(os.path.join(src_root, "resources", "linux"), exist_ok=True)
            # Fake ELF binary
            main_bin = os.path.join(src_root, "demoide")
            with open(main_bin, "wb") as f:
                f.write(b"\x7fELF" + b"\x00" * 64)
            os.chmod(main_bin, 0o755)
            # Electron markers + helper binary that must be skipped
            with open(os.path.join(src_root, "resources.pak"), "wb") as f:
                f.write(b"pak")
            sandbox = os.path.join(src_root, "chrome-sandbox")
            with open(sandbox, "wb") as f:
                f.write(b"\x7fELF" + b"\x00" * 32)
            os.chmod(sandbox, 0o755)
            # Icon PNG (> 200 bytes)
            icon_file = os.path.join(src_root, "resources", "linux", "demoide.png")
            with open(icon_file, "wb") as f:
                f.write(b"\x89PNG\r\n\x1a\n" + b"\x00" * 512)

            archive_path = os.path.join(tmp, "DemoIDE-linux-arm64.tar.gz")
            with tarfile.open(archive_path, "w:gz") as tf:
                tf.add(src_root, arcname="DemoIDE-arm64")

            user_root = os.path.join(tmp, "user")
            res = hi0_app.install_archive(archive_path, root=user_root)
            self.assertTrue(res["ok"], res)
            self.assertEqual(res["id"], "demoide")
            self.assertTrue(res["electron"])
            self.assertTrue(os.path.isfile(res["wrapper"]))
            self.assertTrue(os.path.isfile(res["desktopPath"]))
            self.assertEqual(os.stat(res["wrapper"]).st_mode & 0o777, 0o755)
            self.assertEqual(os.stat(res["desktopPath"]).st_mode & 0o777, 0o644)
            self.assertIsNotNone(res["icon"])
            self.assertTrue(os.path.isfile(res["icon"]))

            with open(res["wrapper"], "r", encoding="utf-8") as wf:
                wrapper_text = wf.read()
            self.assertIn("--no-sandbox", wrapper_text)
            self.assertIn("--ozone-platform=wayland", wrapper_text)

            # Must be parseable by guest_launcher for Hi0 App Launcher discovery
            parsed = guest_launcher.parse_desktop_file(res["desktopPath"])
            self.assertIsNotNone(parsed)
            self.assertEqual(parsed["id"], "demoide")
            self.assertEqual(parsed["cwd"], res["installDir"])

            # Clean removal
            rm_res = hi0_app.remove_user_app("demoide", root=user_root)
            self.assertTrue(rm_res["ok"], rm_res)
            self.assertFalse(os.path.exists(res["desktopPath"]))
            self.assertFalse(os.path.exists(res["wrapper"]))
            self.assertFalse(os.path.exists(res["installDir"]))

    def test_install_appimage_wraps_extract_and_run(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            src = os.path.join(tmp, "MyTool-1.2.3-arm64.AppImage")
            with open(src, "wb") as f:
                f.write(b"\x7fELF" + b"\x00" * 64)
            user_root = os.path.join(tmp, "user")
            res = hi0_app.install_appimage(src, root=user_root)
            self.assertTrue(res["ok"], res)
            self.assertEqual(res["id"], "mytool")
            with open(res["wrapper"], "r", encoding="utf-8") as wf:
                wrapper_text = wf.read()
            self.assertIn("APPIMAGE_EXTRACT_AND_RUN", wrapper_text)
            self.assertIn("--no-sandbox", wrapper_text)

    def test_register_agent_built_python_gui_app(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            proj = os.path.join(tmp, "workspace", "my-board")
            os.makedirs(proj, exist_ok=True)
            script = os.path.join(proj, "app.py")
            with open(script, "w", encoding="utf-8") as f:
                f.write("#!/usr/bin/env python3\nprint('hello')\n")

            user_root = os.path.join(tmp, "user")
            res = hi0_app.register_native_app(
                name="My Board",
                exec_spec=script,
                description="Agent-built whiteboard",
                root=user_root,
            )
            self.assertTrue(res["ok"], res)
            self.assertEqual(res["id"], "my-board")
            with open(res["wrapper"], "r", encoding="utf-8") as wf:
                wrapper_text = wf.read()
            self.assertIn("python3", wrapper_text)
            self.assertIn(script, wrapper_text)

            parsed = guest_launcher.parse_desktop_file(res["desktopPath"])
            self.assertIsNotNone(parsed)
            self.assertEqual(parsed["title"], "My Board")
            self.assertEqual(parsed["cwd"], os.path.abspath(proj))

    def test_validate_browser_url_allows_workspace_html_and_blocks_escape(self) -> None:
        self.assertEqual(
            guest_launcher.validate_browser_url("http://127.0.0.1:5173/"),
            "http://127.0.0.1:5173/",
        )
        self.assertEqual(
            guest_launcher.validate_browser_url("file:///workspace/my-app/index.html"),
            "file:///workspace/my-app/index.html",
        )
        with self.assertRaises(ValueError):
            guest_launcher.validate_browser_url("file:///etc/passwd")
        with self.assertRaises(ValueError):
            guest_launcher.validate_browser_url("file:///workspace/../etc/passwd")

    def test_build_direct_launch_cmd_variants(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            py_file = os.path.join(tmp, "tool.py")
            sh_file = os.path.join(tmp, "run.sh")
            ai_file = os.path.join(tmp, "Demo.AppImage")
            self.assertEqual(
                guest_launcher._build_direct_launch_cmd(py_file, ["--port", "8080"]),
                ["python3", py_file, "--port", "8080"],
            )
            self.assertEqual(
                guest_launcher._build_direct_launch_cmd(sh_file, []),
                ["bash", sh_file],
            )
            self.assertEqual(
                guest_launcher._build_direct_launch_cmd(ai_file, []),
                [ai_file, "--no-sandbox"],
            )

    def test_batch_apt_install_validates_and_requires_host_root_exec_without_sudo(self) -> None:
        from unittest import mock

        bad = guest_launcher.install_apt_packages(["python3-pip", "bad;rm -rf /"])
        self.assertFalse(bad["ok"])
        self.assertEqual(bad.get("status"), 400)

        # Unprivileged guiuser MUST NOT call sudo; returns structured HOST_ROOT_EXEC_REQUIRED
        with mock.patch.object(guest_launcher, "_is_dpkg_installed", side_effect=lambda p: p == "curl"), \
             mock.patch.object(guest_launcher.os, "geteuid", return_value=1000), \
             mock.patch.object(guest_launcher.subprocess, "run") as run_mock:
            denied = guest_launcher.install_apt_packages(["curl", "python3-pip", "git", "git"])
            self.assertFalse(denied["ok"])
            self.assertEqual(denied.get("status"), 403)
            self.assertEqual(denied.get("code"), "HOST_ROOT_EXEC_REQUIRED")
            self.assertEqual(denied.get("command"), ["/usr/local/sbin/hi0-install-app", "python3-pip", "git"])
            run_mock.assert_not_called()

        # When running as root (euid=0), invokes hi0-install-app directly without sudo
        calls: list[list[str]] = []

        def fake_run(cmd, **_kwargs):
            calls.append(list(cmd))
            return mock.Mock(returncode=0, stderr="", stdout="")

        with mock.patch.object(guest_launcher, "_is_dpkg_installed", side_effect=lambda p: p == "curl"), \
             mock.patch.object(guest_launcher, "_record_installed_pkg"), \
             mock.patch.object(guest_launcher.os, "geteuid", return_value=0), \
             mock.patch.object(guest_launcher.subprocess, "run", side_effect=fake_run):
            ok = guest_launcher.install_apt_packages(["curl", "python3-pip", "git", "git"])
            self.assertTrue(ok["ok"])
            self.assertEqual(ok["installed"], ["python3-pip", "git"])
            self.assertEqual(len(calls), 1)
            self.assertEqual(calls[0], ["/usr/local/sbin/hi0-install-app", "python3-pip", "git"])

    def test_hi0_app_cli_batch_install_posts_packages_list(self) -> None:
        from unittest import mock

        posted: list[tuple[str, str, dict]] = []

        def fake_http(method, path, payload=None, **_kwargs):
            posted.append((method, path, payload or {}))
            return {"ok": True, "packages": (payload or {}).get("packages", [])}

        with mock.patch.object(hi0_app, "_http_json", side_effect=fake_http):
            rc = hi0_app.main(["install", "python3-pip", "python3-venv", "git", "--json"])
            self.assertEqual(rc, 0)
            self.assertEqual(len(posted), 1)
            self.assertEqual(posted[0][1], "/install")
            self.assertEqual(posted[0][2], {"packages": ["python3-pip", "python3-venv", "git"]})


if __name__ == "__main__":
    unittest.main()
