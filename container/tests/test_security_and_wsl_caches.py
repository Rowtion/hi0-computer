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
