import contextlib
import io
import json
import os
import sys
import tarfile
import tempfile
import unittest
from unittest import mock

sys.path.insert(0, os.path.abspath(os.path.join(os.path.dirname(__file__), "..")))
import guest_launcher
import hi0_app


class Hi0AppSlimRegistrarTests(unittest.TestCase):
    def test_install_electron_tar_gz_generates_wayland_wrapper_desktop_and_icon(
        self,
    ) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            src_root = os.path.join(tmp, "src", "DemoIDE-arm64")
            os.makedirs(os.path.join(src_root, "resources", "linux"), exist_ok=True)
            main_bin = os.path.join(src_root, "demoide")
            with open(main_bin, "wb") as f:
                f.write(b"\x7fELF" + b"\x00" * 64)
            os.chmod(main_bin, 0o755)
            with open(os.path.join(src_root, "resources.pak"), "wb") as f:
                f.write(b"pak")
            sandbox = os.path.join(src_root, "chrome-sandbox")
            with open(sandbox, "wb") as f:
                f.write(b"\x7fELF" + b"\x00" * 32)
            os.chmod(sandbox, 0o755)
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
            self.assertEqual(os.stat(res["wrapper"]).st_mode & 0o777, 0o755)
            self.assertEqual(os.stat(res["desktopPath"]).st_mode & 0o777, 0o644)
            self.assertTrue(os.path.isfile(res["icon"]))

            with open(res["wrapper"], "r", encoding="utf-8") as wf:
                wrapper_text = wf.read()
            self.assertIn("--no-sandbox", wrapper_text)
            self.assertIn("--ozone-platform=wayland", wrapper_text)

            parsed = guest_launcher.parse_desktop_file(res["desktopPath"])
            self.assertIsNotNone(parsed)
            assert parsed is not None
            self.assertEqual(parsed["id"], "demoide")
            self.assertEqual(parsed["cwd"], res["installDir"])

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
            assert parsed is not None
            self.assertEqual(parsed["title"], "My Board")
            self.assertEqual(parsed["cwd"], os.path.abspath(proj))

    def test_slim_cli_supports_register_install_remove_and_drops_dead_subcommands(
        self,
    ) -> None:
        # Removed subcommands / flags (open, list, --url, --launch) and apt/deb wrappers are gone
        self.assertFalse(hasattr(hi0_app, "install_apt_packages"))
        self.assertFalse(hasattr(hi0_app, "install_deb"))
        self.assertFalse(hasattr(hi0_app, "_http_json"))
        self.assertFalse(hasattr(hi0_app, "KNOWN_X11_HINTS"))

        parser = hi0_app.build_parser()
        for bad_argv in (
            ["open", "foot"],
            ["list"],
            ["register", "--name", "Web", "--url", "https://example.com"],
            ["register", "--name", "App", "--exec", "/bin/true", "--launch"],
        ):
            with (
                self.assertRaises(SystemExit),
                contextlib.redirect_stderr(io.StringIO()),
            ):
                parser.parse_args(bad_argv)

        with tempfile.TemporaryDirectory() as tmp:
            script = os.path.join(tmp, "hello.sh")
            with open(script, "w", encoding="utf-8") as f:
                f.write("#!/bin/sh\necho hi\n")
            os.chmod(script, 0o755)
            deb_file = os.path.join(tmp, "demo.deb")
            with open(deb_file, "wb") as f:
                f.write(b"fake-deb")

            user_root = os.path.join(tmp, "user")
            with mock.patch.object(hi0_app, "USER_APPS_ROOT", user_root):
                # Local script install + JSON output
                buf = io.StringIO()
                with contextlib.redirect_stdout(buf):
                    rc = hi0_app.main(
                        ["install", script, "--name", "Hello Tool", "--json"]
                    )
                self.assertEqual(rc, 0)
                parsed = json.loads(buf.getvalue())
                self.assertTrue(parsed["ok"])
                self.assertEqual(parsed["id"], "hello-tool")

                # Remove via CLI
                buf_rm = io.StringIO()
                with contextlib.redirect_stdout(buf_rm):
                    rc_rm = hi0_app.main(["remove", "hello-tool", "--json"])
                self.assertEqual(rc_rm, 0)
                self.assertTrue(json.loads(buf_rm.getvalue())["ok"])

                # .deb and non-existent apt names return helpful sudo apt-get guidance
                for bad_src in (deb_file, "jq"):
                    buf_err = io.StringIO()
                    with contextlib.redirect_stdout(buf_err):
                        rc_bad = hi0_app.main(["install", bad_src, "--json"])
                    self.assertEqual(rc_bad, 1)
                    err_obj = json.loads(buf_err.getvalue())
                    self.assertFalse(err_obj["ok"])
                    self.assertIn("sudo apt-get install", err_obj["error"])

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


if __name__ == "__main__":
    unittest.main()
