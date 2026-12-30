import json
import os
import socket
import stat
import subprocess
import sys
import tempfile
import threading
import unittest
from unittest import mock

CONTAINER_DIR = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
if CONTAINER_DIR not in sys.path:
    sys.path.insert(0, CONTAINER_DIR)

from hi0_guest import sys_utils


class SysUtilsTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()

    def tearDown(self) -> None:
        self.tmp.cleanup()

    def test_which_executable_handles_empty_direct_and_path_lookup(self) -> None:
        self.assertIsNone(sys_utils.which_executable(""))

        bin_dir = os.path.join(self.tmp.name, "bin")
        os.makedirs(bin_dir)
        exe_path = os.path.join(bin_dir, "demo-tool")
        with open(exe_path, "w", encoding="utf-8") as f:
            f.write("#!/bin/sh\nexit 0\n")
        os.chmod(exe_path, 0o755)

        non_exe_path = os.path.join(bin_dir, "plain-file")
        with open(non_exe_path, "w", encoding="utf-8") as f:
            f.write("not executable\n")
        os.chmod(non_exe_path, 0o644)

        sub_dir = os.path.join(bin_dir, "subdir")
        os.makedirs(sub_dir)
        os.chmod(sub_dir, stat.S_IRWXU)

        # Direct path lookups (contains os.sep)
        self.assertEqual(sys_utils.which_executable(exe_path), exe_path)
        self.assertIsNone(sys_utils.which_executable(non_exe_path))
        self.assertIsNone(sys_utils.which_executable(sub_dir))
        self.assertIsNone(
            sys_utils.which_executable(os.path.join(bin_dir, "does-not-exist"))
        )

        # PATH lookups
        with mock.patch.dict(os.environ, {"PATH": bin_dir}, clear=False):
            self.assertEqual(sys_utils.which_executable("demo-tool"), exe_path)
            self.assertIsNone(sys_utils.which_executable("plain-file"))
            self.assertIsNone(sys_utils.which_executable("subdir"))
            self.assertIsNone(sys_utils.which_executable("missing-tool"))

        # Empty PATH yields None
        with mock.patch.dict(os.environ, {"PATH": ""}, clear=False):
            self.assertIsNone(sys_utils.which_executable("demo-tool"))

        # Unset PATH falls back to os.defpath
        env_without_path = {k: v for k, v in os.environ.items() if k != "PATH"}
        with (
            mock.patch.dict(os.environ, env_without_path, clear=True),
            mock.patch.object(os, "defpath", bin_dir),
        ):
            self.assertEqual(sys_utils.which_executable("demo-tool"), exe_path)

    def test_probe_unix_socket_detects_missing_stale_and_listening(self) -> None:
        self.assertFalse(sys_utils.probe_unix_socket(""))

        sock_path = os.path.join(self.tmp.name, "probe.sock")
        self.assertFalse(sys_utils.probe_unix_socket(sock_path))

        # Stale socket (bound and closed without listening)
        stale = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        stale.bind(sock_path)
        stale.close()
        self.assertFalse(sys_utils.probe_unix_socket(sock_path))
        os.unlink(sock_path)

        # Active listening socket
        srv = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        srv.bind(sock_path)
        srv.listen(2)
        accepted = threading.Event()

        def _accept_once() -> None:
            try:
                conn, _ = srv.accept()
                conn.close()
                accepted.set()
            except OSError:
                pass

        t = threading.Thread(target=_accept_once, daemon=True)
        t.start()
        try:
            self.assertTrue(sys_utils.probe_unix_socket(sock_path, timeout=1.0))
            self.assertTrue(accepted.wait(timeout=1.0))
        finally:
            srv.close()
            t.join(timeout=1.0)

    def test_cold_import_excludes_heavy_stdlib_modules(self) -> None:
        code = (
            "import sys\n"
            f"sys.path.insert(0, {CONTAINER_DIR!r})\n"
            "import hi0_guest.sys_utils\n"
            "forbidden = ['shutil', 'http.client', 'http.server', 'socketserver', 'json']\n"
            "loaded = [m for m in forbidden if m in sys.modules]\n"
            "import json\n"
            "print(json.dumps(loaded))\n"
        )
        res = subprocess.run(
            [sys.executable, "-B", "-I", "-c", code],
            check=True,
            capture_output=True,
            text=True,
            timeout=10.0,
        )
        self.assertEqual(json.loads(res.stdout), [])


if __name__ == "__main__":
    unittest.main()
