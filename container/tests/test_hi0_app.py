import contextlib
import io
import json
import os
import shutil
import subprocess
import sys
import tarfile
import tempfile
import unittest
import zipfile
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

            with open(res["wrapper"], encoding="utf-8") as wf:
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
            with open(res["wrapper"], encoding="utf-8") as wf:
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
            with open(res["wrapper"], encoding="utf-8") as wf:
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

    def _make_sample_tar_gz(
        self,
        tmp: str,
        filename: str,
        *,
        top_dir: str = "DemoApp",
        bin_name: str | None = "demoapp",
        marker: bytes = b"v1",
        extra_files: dict[str, bytes] | None = None,
    ) -> str:
        src_root = os.path.join(tmp, f"src-{filename}")
        app_root = os.path.join(src_root, top_dir)
        os.makedirs(app_root, exist_ok=True)
        if bin_name:
            bin_path = os.path.join(app_root, bin_name)
            with open(bin_path, "wb") as f:
                f.write(b"\x7fELF" + marker + b"\x00" * 32)
            os.chmod(bin_path, 0o755)
        for rel, data in (extra_files or {}).items():
            full = os.path.join(app_root, rel)
            os.makedirs(os.path.dirname(full), exist_ok=True)
            with open(full, "wb") as f:
                f.write(data)
        archive_path = os.path.join(tmp, filename)
        with tarfile.open(archive_path, "w:gz") as tf:
            tf.add(app_root, arcname=top_dir)
        return archive_path

    def test_install_archive_tar_timeout_cleans_stage_and_preserves_existing(
        self,
    ) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            v1_archive = self._make_sample_tar_gz(
                tmp, "DemoApp-1.0.tar.gz", marker=b"v1"
            )
            v2_archive = self._make_sample_tar_gz(
                tmp, "DemoApp-2.0.tar.gz", marker=b"v2"
            )
            user_root = os.path.join(tmp, "user")

            res_v1 = hi0_app.install_archive(v1_archive, root=user_root)
            self.assertTrue(res_v1["ok"], res_v1)
            bin_v1 = os.path.join(res_v1["installDir"], "demoapp")
            with open(bin_v1, "rb") as f:
                orig_bytes = f.read()

            with mock.patch.object(
                hi0_app.subprocess,
                "run",
                side_effect=subprocess.TimeoutExpired(cmd=["tar"], timeout=1.5),
            ) as mocked_run:
                res_v2 = hi0_app.install_archive(
                    v2_archive, app_id="demoapp", root=user_root, timeout=1.5
                )

            self.assertFalse(res_v2["ok"])
            self.assertIn("timed out", res_v2["error"].lower())
            _, kwargs = mocked_run.call_args
            self.assertTrue(kwargs.get("capture_output"))
            self.assertTrue(kwargs.get("text"))
            self.assertEqual(kwargs.get("timeout"), 1.5)

            # Staging directory cleaned up and v1 installation preserved
            apps_entries = os.listdir(os.path.join(user_root, "apps"))
            self.assertEqual(apps_entries, ["demoapp"])
            with open(bin_v1, "rb") as f:
                self.assertEqual(f.read(), orig_bytes)

    def test_install_archive_corrupt_zip_and_tar_preserve_existing(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            v1_archive = self._make_sample_tar_gz(
                tmp, "DemoApp-1.0.tar.gz", marker=b"v1"
            )
            user_root = os.path.join(tmp, "user")
            res_v1 = hi0_app.install_archive(v1_archive, root=user_root)
            self.assertTrue(res_v1["ok"], res_v1)

            corrupt_zip = os.path.join(tmp, "DemoApp-corrupt.zip")
            with open(corrupt_zip, "wb") as f:
                f.write(b"not a real zip archive")

            corrupt_tar = os.path.join(tmp, "DemoApp-corrupt.tar.gz")
            with open(corrupt_tar, "wb") as f:
                f.write(b"not a real tar.gz archive")

            for bad_archive in (corrupt_zip, corrupt_tar):
                res_bad = hi0_app.install_archive(
                    bad_archive, app_id="demoapp", root=user_root
                )
                self.assertFalse(res_bad["ok"])
                self.assertTrue(res_bad["error"])
                self.assertEqual(
                    os.listdir(os.path.join(user_root, "apps")), ["demoapp"]
                )
                self.assertTrue(os.path.isfile(res_v1["wrapper"]))
                self.assertTrue(os.path.isfile(res_v1["desktopPath"]))

    def test_install_archive_zip_bounds_and_path_traversal_checks(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            user_root = os.path.join(tmp, "user")

            # Valid zip installs cleanly
            good_zip = os.path.join(tmp, "GoodZip-1.0.zip")
            with zipfile.ZipFile(good_zip, "w") as zf:
                zf.writestr("GoodZip/goodzip", b"\x7fELF" + b"\x00" * 32)
            res_ok = hi0_app.install_archive(good_zip, root=user_root)
            self.assertTrue(res_ok["ok"], res_ok)
            self.assertEqual(res_ok["id"], "goodzip")

            # Exceeds member limit
            many_zip = os.path.join(tmp, "ManyFiles.zip")
            with zipfile.ZipFile(many_zip, "w") as zf:
                for i in range(4):
                    zf.writestr(f"app/file-{i}.txt", b"x")
            with mock.patch.object(hi0_app, "MAX_ARCHIVE_MEMBERS", 2):
                res_members = hi0_app.install_archive(many_zip, root=user_root)
            self.assertFalse(res_members["ok"])
            self.assertIn("member limit", res_members["error"].lower())

            # Exceeds uncompressed size limit
            big_zip = os.path.join(tmp, "TooBig.zip")
            with zipfile.ZipFile(big_zip, "w", compression=zipfile.ZIP_DEFLATED) as zf:
                zf.writestr("app/bigbin", b"\x7fELF" + b"A" * 512)
            with mock.patch.object(hi0_app, "MAX_ARCHIVE_BYTES", 128):
                res_size = hi0_app.install_archive(big_zip, root=user_root)
            self.assertFalse(res_size["ok"])
            self.assertIn("uncompressed size", res_size["error"].lower())

            # Path traversal (Zip Slip) rejected
            slip_zip = os.path.join(tmp, "Slip.zip")
            with zipfile.ZipFile(slip_zip, "w") as zf:
                zf.writestr("../escaped.sh", b"#!/bin/sh\necho pwn\n")
            res_slip = hi0_app.install_archive(slip_zip, root=user_root)
            self.assertFalse(res_slip["ok"])
            self.assertIn("unsafe zip member path", res_slip["error"].lower())
            self.assertFalse(
                os.path.exists(os.path.join(user_root, "apps", "escaped.sh"))
            )

    def test_install_archive_tar_size_limit_preserves_existing(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            v1_archive = self._make_sample_tar_gz(
                tmp, "DemoApp-1.0.tar.gz", marker=b"v1"
            )
            big_tar = self._make_sample_tar_gz(
                tmp,
                "DemoApp-2.0.tar.gz",
                marker=b"v2",
                extra_files={"payload.bin": b"B" * 512},
            )
            user_root = os.path.join(tmp, "user")
            res_v1 = hi0_app.install_archive(v1_archive, root=user_root)
            self.assertTrue(res_v1["ok"], res_v1)

            with mock.patch.object(hi0_app, "MAX_ARCHIVE_BYTES", 128):
                res_big = hi0_app.install_archive(
                    big_tar, app_id="demoapp", root=user_root
                )
            self.assertFalse(res_big["ok"])
            self.assertIn("uncompressed size", res_big["error"].lower())
            self.assertEqual(os.listdir(os.path.join(user_root, "apps")), ["demoapp"])

    def test_install_archive_upgrade_rollback_on_missing_entrypoint(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            v1_archive = self._make_sample_tar_gz(
                tmp, "DemoApp-1.0.tar.gz", marker=b"v1"
            )
            no_bin_archive = self._make_sample_tar_gz(
                tmp,
                "DemoApp-2.0.tar.gz",
                bin_name=None,
                extra_files={"README.txt": b"no executable here\n"},
            )
            user_root = os.path.join(tmp, "user")
            res_v1 = hi0_app.install_archive(v1_archive, root=user_root)
            self.assertTrue(res_v1["ok"], res_v1)
            with open(res_v1["wrapper"], encoding="utf-8") as f:
                orig_wrapper = f.read()
            with open(res_v1["desktopPath"], encoding="utf-8") as f:
                orig_desktop = f.read()

            res_v2 = hi0_app.install_archive(
                no_bin_archive, app_id="demoapp", root=user_root
            )
            self.assertFalse(res_v2["ok"])
            self.assertIn("no runnable executable", res_v2["error"].lower())

            # Existing app directory, wrapper, and .desktop remain untouched
            self.assertEqual(os.listdir(os.path.join(user_root, "apps")), ["demoapp"])
            self.assertTrue(
                os.path.isfile(os.path.join(res_v1["installDir"], "demoapp"))
            )
            with open(res_v1["wrapper"], encoding="utf-8") as f:
                self.assertEqual(f.read(), orig_wrapper)
            with open(res_v1["desktopPath"], encoding="utf-8") as f:
                self.assertEqual(f.read(), orig_desktop)

    def test_install_archive_upgrade_rollback_on_move_and_finalize_error(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            v1_archive = self._make_sample_tar_gz(
                tmp, "DemoApp-1.0.tar.gz", marker=b"v1"
            )
            v2_archive = self._make_sample_tar_gz(
                tmp, "DemoApp-2.0.tar.gz", marker=b"v2"
            )
            user_root = os.path.join(tmp, "user")
            res_v1 = hi0_app.install_archive(v1_archive, root=user_root)
            self.assertTrue(res_v1["ok"], res_v1)
            bin_path = os.path.join(res_v1["installDir"], "demoapp")
            with open(bin_path, "rb") as f:
                v1_bytes = f.read()

            # Fail on second shutil.move (moving new staged dir into final_dir)
            real_move = shutil.move
            call_count = {"n": 0}

            def flaky_move(src: str, dst: str) -> str:
                call_count["n"] += 1
                if call_count["n"] == 2:
                    raise OSError("simulated move error")
                return real_move(src, dst)

            with mock.patch.object(hi0_app.shutil, "move", side_effect=flaky_move):
                res_move_err = hi0_app.install_archive(
                    v2_archive, app_id="demoapp", root=user_root
                )
            self.assertFalse(res_move_err["ok"])
            self.assertIn("simulated move error", res_move_err["error"])
            self.assertEqual(os.listdir(os.path.join(user_root, "apps")), ["demoapp"])
            with open(bin_path, "rb") as f:
                self.assertEqual(f.read(), v1_bytes)

            # Fail during finalization (write_desktop_entry)
            with mock.patch.object(
                hi0_app,
                "write_desktop_entry",
                side_effect=OSError("disk full writing desktop"),
            ):
                res_fin_err = hi0_app.install_archive(
                    v2_archive, app_id="demoapp", root=user_root
                )
            self.assertFalse(res_fin_err["ok"])
            self.assertIn("disk full writing desktop", res_fin_err["error"])
            self.assertEqual(os.listdir(os.path.join(user_root, "apps")), ["demoapp"])
            with open(bin_path, "rb") as f:
                self.assertEqual(f.read(), v1_bytes)

    def test_install_appimage_slug_validation_and_atomic_upgrade_rollback(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            v1_src = os.path.join(tmp, "MyTool-1.0.AppImage")
            with open(v1_src, "wb") as f:
                f.write(b"\x7fELF" + b"v1-payload")
            v2_src = os.path.join(tmp, "MyTool-2.0.AppImage")
            with open(v2_src, "wb") as f:
                f.write(b"\x7fELF" + b"v2-payload")
            user_root = os.path.join(tmp, "user")

            # Invalid slug rejected
            for bad_id in ("../escape", "bad/slug", "", "-leading-dash"):
                res_bad = hi0_app.install_appimage(
                    v1_src, app_id=bad_id, root=user_root
                )
                self.assertFalse(res_bad["ok"])
                self.assertIn("invalid app id", res_bad["error"].lower())

            # Valid v1 install
            res_v1 = hi0_app.install_appimage(v1_src, app_id="mytool", root=user_root)
            self.assertTrue(res_v1["ok"], res_v1)
            dest_bin = os.path.join(res_v1["installDir"], "mytool.AppImage")
            self.assertEqual(os.stat(dest_bin).st_mode & 0o777, 0o755)
            with open(dest_bin, "rb") as f:
                self.assertEqual(f.read(), b"\x7fELF" + b"v1-payload")

            # Failed copy during upgrade leaves v1 binary intact and cleans up temp file
            with mock.patch.object(
                hi0_app.shutil, "copy2", side_effect=OSError("copy interrupted")
            ):
                res_v2 = hi0_app.install_appimage(
                    v2_src, app_id="mytool", root=user_root
                )
            self.assertFalse(res_v2["ok"])
            self.assertIn("copy interrupted", res_v2["error"])
            with open(dest_bin, "rb") as f:
                self.assertEqual(f.read(), b"\x7fELF" + b"v1-payload")
            self.assertEqual(os.listdir(res_v1["installDir"]), ["mytool.AppImage"])

    def test_unbalanced_quotes_in_exec_and_embedded_desktop(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            user_root = os.path.join(tmp, "user")
            res = hi0_app.register_native_app(
                name="Broken Quotes",
                exec_spec='/usr/bin/env "unclosed',
                root=user_root,
            )
            self.assertFalse(res["ok"])
            self.assertIn("invalid --exec", res["error"].lower())

            # Embedded .desktop with unbalanced quotes falls back to binary detection
            app_dir = os.path.join(tmp, "staged-app")
            os.makedirs(app_dir, exist_ok=True)
            with open(
                os.path.join(app_dir, "demo.desktop"), "w", encoding="utf-8"
            ) as f:
                f.write('[Desktop Entry]\nName=Demo\nExec="/bin/unclosed\n')
            bin_path = os.path.join(app_dir, "demo")
            with open(bin_path, "wb") as f:
                f.write(b"\x7fELF" + b"\x00" * 32)
            os.chmod(bin_path, 0o755)

            detected = hi0_app.detect_archive_entrypoint(app_dir, hint="demo")
            self.assertEqual(detected, bin_path)

    def test_main_json_error_boundary_on_exceptions_and_failures(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            user_root = os.path.join(tmp, "user")
            corrupt_zip = os.path.join(tmp, "broken.zip")
            with open(corrupt_zip, "wb") as f:
                f.write(b"corrupt")

            with mock.patch.object(hi0_app, "USER_APPS_ROOT", user_root):
                # Unbalanced quotes in register --json
                buf = io.StringIO()
                with contextlib.redirect_stdout(buf):
                    rc = hi0_app.main(
                        [
                            "register",
                            "--name",
                            "Bad",
                            "--exec",
                            '/bin/echo "unclosed',
                            "--json",
                        ]
                    )
                self.assertEqual(rc, 1)
                payload = json.loads(buf.getvalue())
                self.assertFalse(payload["ok"])
                self.assertTrue(payload["error"])

                # Corrupt zip in install --json
                buf2 = io.StringIO()
                with contextlib.redirect_stdout(buf2):
                    rc2 = hi0_app.main(["install", corrupt_zip, "--json"])
                self.assertEqual(rc2, 1)
                payload2 = json.loads(buf2.getvalue())
                self.assertFalse(payload2["ok"])
                self.assertTrue(payload2["error"])

                # Unexpected exception caught by top-level boundary under --json
                buf3 = io.StringIO()
                with (
                    mock.patch.object(
                        hi0_app,
                        "install_archive",
                        side_effect=RuntimeError("unexpected boom"),
                    ),
                    contextlib.redirect_stdout(buf3),
                ):
                    rc3 = hi0_app.main(["install", corrupt_zip, "--json"])
                self.assertEqual(rc3, 1)
                payload3 = json.loads(buf3.getvalue())
                self.assertFalse(payload3["ok"])
                self.assertIn("unexpected boom", payload3["error"])

                # Unexpected exception caught by top-level boundary without --json
                buf_out = io.StringIO()
                buf_err = io.StringIO()
                with (
                    mock.patch.object(
                        hi0_app,
                        "remove_user_app",
                        side_effect=OSError("permission denied"),
                    ),
                    contextlib.redirect_stdout(buf_out),
                    contextlib.redirect_stderr(buf_err),
                ):
                    rc4 = hi0_app.main(["remove", "demoapp"])
                self.assertEqual(rc4, 1)
                self.assertEqual(buf_out.getvalue(), "")
                self.assertIn("permission denied", buf_err.getvalue())

    def test_direct_launch_cmd_gates_dev_shm_flag_and_preserves_explicit_flag(
        self,
    ) -> None:
        from hi0_guest import sys_utils

        self.assertEqual(hi0_app.ELECTRON_FLAGS, guest_launcher.ELECTRON_AUTO_FLAGS)
        self.assertNotIn("--disable-dev-shm-usage", hi0_app.ELECTRON_FLAGS)

        class _FakeStatVfs:
            def __init__(self, total_bytes: int) -> None:
                self.f_frsize = 4096
                self.f_bsize = 4096
                self.f_blocks = total_bytes // 4096

        with tempfile.TemporaryDirectory() as tmp:
            app_bin = os.path.join(tmp, "demo-electron")
            with open(app_bin, "wb") as f:
                f.write(b"\x7fELF" + b"\x00" * 32)
            with open(os.path.join(tmp, "resources.pak"), "wb") as f:
                f.write(b"pak")

            base_env = {
                k: v
                for k, v in os.environ.items()
                if k != sys_utils.DISABLE_DEV_SHM_USAGE_ENV
            }
            with (
                mock.patch.dict(os.environ, base_env, clear=True),
                mock.patch.object(os.path, "isdir", return_value=True),
                mock.patch.object(os, "access", return_value=True),
            ):
                # 512 MiB /dev/shm omits --disable-dev-shm-usage
                with mock.patch.object(
                    os, "statvfs", return_value=_FakeStatVfs(512 * 1024 * 1024)
                ):
                    cmd_512 = guest_launcher._build_direct_launch_cmd(
                        app_bin, ["/workspace/a.txt"]
                    )
                    self.assertNotIn("--disable-dev-shm-usage", cmd_512)
                    self.assertIn("--ozone-platform=wayland", cmd_512)
                    self.assertIn("--no-sandbox", cmd_512)
                    # Explicit caller flag is preserved
                    cmd_explicit = guest_launcher._build_direct_launch_cmd(
                        app_bin, ["--disable-dev-shm-usage", "/workspace/a.txt"]
                    )
                    self.assertEqual(cmd_explicit.count("--disable-dev-shm-usage"), 1)

                # 64 MiB /dev/shm injects --disable-dev-shm-usage
                with mock.patch.object(
                    os, "statvfs", return_value=_FakeStatVfs(64 * 1024 * 1024)
                ):
                    cmd_64 = guest_launcher._build_direct_launch_cmd(
                        app_bin, ["/workspace/a.txt"]
                    )
                    self.assertIn("--disable-dev-shm-usage", cmd_64)
                    # Explicit caller flag is not duplicated
                    cmd_64_explicit = guest_launcher._build_direct_launch_cmd(
                        app_bin, ["--disable-dev-shm-usage"]
                    )
                    self.assertEqual(
                        cmd_64_explicit.count("--disable-dev-shm-usage"), 1
                    )

                # Unreadable /dev/shm falls back to injecting --disable-dev-shm-usage
                with mock.patch.object(
                    os, "statvfs", side_effect=OSError("permission denied")
                ):
                    cmd_err = guest_launcher._build_direct_launch_cmd(app_bin, [])
                    self.assertIn("--disable-dev-shm-usage", cmd_err)

            # Env overrides force flag on (=1) or off (=0) regardless of /dev/shm
            with (
                mock.patch.dict(
                    os.environ,
                    {**base_env, sys_utils.DISABLE_DEV_SHM_USAGE_ENV: "1"},
                    clear=True,
                ),
                mock.patch.object(os.path, "isdir", return_value=True),
                mock.patch.object(os, "access", return_value=True),
                mock.patch.object(
                    os, "statvfs", return_value=_FakeStatVfs(512 * 1024 * 1024)
                ),
            ):
                self.assertIn(
                    "--disable-dev-shm-usage",
                    guest_launcher._build_direct_launch_cmd(app_bin, []),
                )
            with (
                mock.patch.dict(
                    os.environ,
                    {**base_env, sys_utils.DISABLE_DEV_SHM_USAGE_ENV: "0"},
                    clear=True,
                ),
                mock.patch.object(os, "statvfs", side_effect=OSError("missing")),
            ):
                self.assertNotIn(
                    "--disable-dev-shm-usage",
                    guest_launcher._build_direct_launch_cmd(app_bin, []),
                )

    def test_electron_wrapper_script_gates_dev_shm_at_runtime(self) -> None:
        if not (os.path.isdir("/dev/shm") and os.access("/dev/shm", os.W_OK | os.X_OK)):
            self.skipTest("/dev/shm is not a writable directory on this host")

        with tempfile.TemporaryDirectory() as tmp:
            target = os.path.join(tmp, "echo-args.sh")
            with open(target, "w", encoding="utf-8") as f:
                f.write('#!/usr/bin/env bash\nprintf "%s\\n" "$@"\n')
            os.chmod(target, 0o755)

            wrapper = os.path.join(tmp, "demo-electron-wrapper")
            hi0_app.write_wrapper_script(wrapper, [target], electron=True)

            # Generated wrapper must be valid bash syntax
            subprocess.run(["bash", "-n", wrapper], check=True)

            fake_bin = os.path.join(tmp, "fake-bin")
            os.makedirs(fake_bin)
            fake_df = os.path.join(fake_bin, "df")

            def _run_wrapper(
                df_script: str,
                *,
                extra_args: list[str] | None = None,
                override: str | None = None,
                wrapper_path: str = wrapper,
            ) -> list[str]:
                with open(fake_df, "w", encoding="utf-8") as f:
                    f.write("#!/usr/bin/env bash\n" + df_script + "\n")
                os.chmod(fake_df, 0o755)
                env = {
                    k: v
                    for k, v in os.environ.items()
                    if k != "HI0_DISABLE_DEV_SHM_USAGE"
                }
                env["PATH"] = f"{fake_bin}:{env.get('PATH', '/usr/bin:/bin')}"
                if override is not None:
                    env["HI0_DISABLE_DEV_SHM_USAGE"] = override
                res = subprocess.run(
                    [wrapper_path, *(extra_args or [])],
                    env=env,
                    check=True,
                    capture_output=True,
                    text=True,
                    timeout=10.0,
                )
                return [line for line in res.stdout.splitlines() if line]

            df_512m = (
                'printf "Filesystem 1024-blocks Used Available Capacity Mounted on\\n'
                'tmpfs 524288 0 524288 0%% /dev/shm\\n"'
            )
            df_64m = (
                'printf "Filesystem 1024-blocks Used Available Capacity Mounted on\\n'
                'tmpfs 65536 0 65536 0%% /dev/shm\\n"'
            )
            df_fail = "exit 1"

            # 512 MiB omits --disable-dev-shm-usage
            args_512 = _run_wrapper(df_512m, extra_args=["/workspace/file.txt"])
            self.assertNotIn("--disable-dev-shm-usage", args_512)
            self.assertIn("--ozone-platform=wayland", args_512)
            self.assertEqual(args_512[-1], "/workspace/file.txt")

            # 64 MiB and failing df inject --disable-dev-shm-usage
            args_64 = _run_wrapper(df_64m, extra_args=["/workspace/file.txt"])
            self.assertIn("--disable-dev-shm-usage", args_64)
            self.assertEqual(args_64[-1], "/workspace/file.txt")

            args_fail = _run_wrapper(df_fail)
            self.assertIn("--disable-dev-shm-usage", args_fail)

            # Env overrides force flag on (=1) or off (=0)
            self.assertIn(
                "--disable-dev-shm-usage", _run_wrapper(df_512m, override="1")
            )
            self.assertNotIn(
                "--disable-dev-shm-usage", _run_wrapper(df_64m, override="0")
            )
            self.assertNotIn(
                "--disable-dev-shm-usage", _run_wrapper(df_fail, override="0")
            )

            # Explicit caller-supplied flag in runtime args is preserved without duplication
            args_explicit_512 = _run_wrapper(
                df_512m, extra_args=["--disable-dev-shm-usage"], override="0"
            )
            self.assertEqual(args_explicit_512.count("--disable-dev-shm-usage"), 1)
            args_explicit_64 = _run_wrapper(
                df_64m, extra_args=["--disable-dev-shm-usage"]
            )
            self.assertEqual(args_explicit_64.count("--disable-dev-shm-usage"), 1)

            # Explicit flag in exec_cmd is preserved unconditionally
            explicit_wrapper = os.path.join(tmp, "explicit-wrapper")
            hi0_app.write_wrapper_script(
                explicit_wrapper,
                [target, "--disable-dev-shm-usage"],
                electron=True,
            )
            args_baked = _run_wrapper(
                df_512m, override="0", wrapper_path=explicit_wrapper
            )
            self.assertEqual(args_baked.count("--disable-dev-shm-usage"), 1)


if __name__ == "__main__":
    unittest.main()
