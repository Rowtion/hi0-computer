import os
import subprocess
import sys
import unittest

sys.path.insert(
    0,
    os.path.abspath(os.path.join(os.path.dirname(__file__), "..")),
)

import guest_launcher
from hi0_guest import boot_setup


class SecurityAndWslCacheTests(unittest.TestCase):
    def test_boot_setup_declares_native_ext4_cache_and_fast_work_dirs(self) -> None:
        expected = {
            "/var/cache/hi0-ext4",
            "/var/cache/hi0-ext4/npm",
            "/var/cache/hi0-ext4/pnpm-store",
            "/var/cache/hi0-ext4/uv",
            "/var/cache/hi0-ext4/pip",
            "/var/cache/hi0-ext4/cargo",
            "/var/cache/hi0-ext4/tmp",
            "/home/agent/work",
        }
        self.assertTrue(expected.issubset(set(boot_setup._EXT4_CACHE_DIRS)))

    def test_entrypoint_wsl_mode_sets_ext4_cache_env_without_pre_override(self) -> None:
        entrypoint_path = os.path.abspath(
            os.path.join(os.path.dirname(__file__), "..", "entrypoint.sh")
        )
        with open(entrypoint_path, encoding="utf-8") as fh:
            lines = fh.readlines()
        start = next(
            i for i, ln in enumerate(lines) if ln.startswith("export RUSTUP_HOME=")
        )
        end = next(
            i for i, ln in enumerate(lines) if ln.startswith("export MISE_DATA_DIR=")
        )
        snippet = "".join(lines[start:end])

        def eval_env(wsl_mode: str) -> dict[str, str]:
            cmd = (
                f"{snippet}\n"
                'printf "UV_CACHE_DIR=%s\\nCARGO_HOME=%s\\nNPM_CONFIG_CACHE=%s\\n'
                'PNPM_STORE_DIR=%s\\nPIP_CACHE_DIR=%s\\nHI0_FAST_WORK_DIR=%s\\n" '
                '"${UV_CACHE_DIR:-}" "${CARGO_HOME:-}" "${NPM_CONFIG_CACHE:-}" '
                '"${PNPM_STORE_DIR:-}" "${PIP_CACHE_DIR:-}" "${HI0_FAST_WORK_DIR:-}"'
            )
            res = subprocess.run(
                ["bash", "-c", cmd],
                env={
                    "PATH": os.environ.get("PATH", "/usr/bin:/bin"),
                    "HI0_WSL_MODE": wsl_mode,
                },
                capture_output=True,
                text=True,
                check=True,
            )
            out: dict[str, str] = {}
            for line in res.stdout.splitlines():
                k, _, v = line.partition("=")
                out[k] = v
            return out

        wsl_env = eval_env("1")
        self.assertEqual(wsl_env["UV_CACHE_DIR"], "/var/cache/hi0-ext4/uv")
        self.assertEqual(wsl_env["CARGO_HOME"], "/var/cache/hi0-ext4/cargo")
        self.assertEqual(wsl_env["NPM_CONFIG_CACHE"], "/var/cache/hi0-ext4/npm")
        self.assertEqual(wsl_env["PNPM_STORE_DIR"], "/var/cache/hi0-ext4/pnpm-store")
        self.assertEqual(wsl_env["PIP_CACHE_DIR"], "/var/cache/hi0-ext4/pip")
        self.assertEqual(wsl_env["HI0_FAST_WORK_DIR"], "/home/agent/work")

        std_env = eval_env("0")
        self.assertEqual(std_env["UV_CACHE_DIR"], "/opt/hi0-apps/user/uv/cache")
        self.assertEqual(std_env["CARGO_HOME"], "/opt/hi0-apps/user/cargo")

    def test_shutdown_launcher_children_terminates_tracked_processes(self) -> None:
        guest_launcher._LAUNCHER_SHUTDOWN_EVENT.clear()
        proc = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(30)"])
        try:
            with guest_launcher.PROC_LOCK:
                guest_launcher.PROCESSES["test-shutdown-app"] = proc
            terminated = guest_launcher.shutdown_launcher_children(grace_sec=0.5)
            self.assertGreaterEqual(terminated, 1)
            self.assertTrue(guest_launcher._LAUNCHER_SHUTDOWN_EVENT.is_set())
            self.assertIsNotNone(proc.poll())
        finally:
            if proc.poll() is None:
                proc.kill()
                proc.wait(timeout=1.0)
            guest_launcher._LAUNCHER_SHUTDOWN_EVENT.clear()


if __name__ == "__main__":
    unittest.main()
