import concurrent.futures
import os
import sys
import tempfile
import threading
import unittest
from unittest import mock

sys.path.insert(
    0,
    os.path.abspath(os.path.join(os.path.dirname(__file__), "..")),
)

import guest_launcher


def _write_desktop_file(
    directory: str,
    filename: str,
    name: str,
    exec_arg: str,
    wm_class: str | None = None,
) -> str:
    path = os.path.join(directory, filename)
    lines = [
        "[Desktop Entry]",
        "Type=Application",
        f"Name={name}",
        f"Exec={sys.executable} {exec_arg}",
        "Categories=Utility;",
    ]
    if wm_class:
        lines.append(f"StartupWMClass={wm_class}")
    with open(path, "w", encoding="utf-8") as fh:
        fh.write("\n".join(lines) + "\n")
    return path


class DesktopAppDiscoveryCacheTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.dir_sys = os.path.join(self.tmp.name, "sys")
        self.dir_local = os.path.join(self.tmp.name, "local")
        self.dir_user = os.path.join(self.tmp.name, "user")
        os.makedirs(self.dir_sys)
        os.makedirs(self.dir_local)
        os.makedirs(self.dir_user)
        guest_launcher.invalidate_app_discovery_caches()

    def tearDown(self) -> None:
        guest_launcher.invalidate_app_discovery_caches()
        self.tmp.cleanup()

    def test_warm_cache_hits_skip_os_listdir(self) -> None:
        _write_desktop_file(self.dir_sys, "alpha.desktop", "Alpha", "--alpha")
        _write_desktop_file(self.dir_user, "beta.desktop", "Beta", "--beta")

        now = [500.0]
        dirs = [self.dir_sys, self.dir_local, self.dir_user]
        with (
            mock.patch.object(guest_launcher, "DESKTOP_APP_DIRS", dirs),
            mock.patch.object(
                guest_launcher.time, "monotonic", side_effect=lambda: now[0]
            ),
        ):
            # Cold fill populates cache
            apps = guest_launcher.discover_desktop_apps()
            self.assertEqual({a["id"] for a in apps}, {"alpha", "beta"})

            # Warm hits within TTL must invoke 0 os.listdir calls
            with mock.patch("os.listdir", wraps=os.listdir) as listdir_mock:
                for _ in range(10):
                    now[0] += 0.5
                    warm_apps = guest_launcher.discover_desktop_apps()
                    self.assertEqual({a["id"] for a in warm_apps}, {"alpha", "beta"})
                self.assertEqual(listdir_mock.call_count, 0)

    def test_invalidation_and_warm_ttl_reads_do_not_block_during_refresh(self) -> None:
        _write_desktop_file(
            self.dir_sys, "alpha.desktop", "Alpha", "--alpha", wm_class="alpha-wm"
        )
        now = [1000.0]
        dirs = [self.dir_sys, self.dir_local, self.dir_user]
        orig_parse = guest_launcher.parse_desktop_file

        with (
            mock.patch.object(guest_launcher, "DESKTOP_APP_DIRS", dirs),
            mock.patch.object(
                guest_launcher.time, "monotonic", side_effect=lambda: now[0]
            ),
        ):
            # Populate cache initially
            initial = guest_launcher.discover_desktop_apps()
            self.assertEqual([a["id"] for a in initial], ["alpha"])

            # Expire TTL so next call triggers a refresh with the same directory signature
            now[0] += guest_launcher.DESKTOP_APPS_CACHE_TTL_SEC + 1.0

            entered = threading.Event()
            release = threading.Event()

            def blocking_parse(path: str) -> dict | None:
                entered.set()
                self.assertTrue(
                    release.wait(timeout=3.0), "refresh parse was never released"
                )
                return orig_parse(path)

            with mock.patch.object(
                guest_launcher, "parse_desktop_file", side_effect=blocking_parse
            ):
                refresh_result: list[list[dict]] = []

                def run_refresh() -> None:
                    refresh_result.append(guest_launcher.discover_desktop_apps())

                refresh_thread = threading.Thread(target=run_refresh)
                refresh_thread.start()
                self.assertTrue(
                    entered.wait(timeout=2.0),
                    "refresh thread did not enter parse_desktop_file",
                )

                # _DESKTOP_APPS_CACHE_LOCK must not be held during parse_desktop_file
                self.assertTrue(
                    guest_launcher._DESKTOP_APPS_CACHE_LOCK.acquire(blocking=False)
                )
                guest_launcher._DESKTOP_APPS_CACHE_LOCK.release()

                # Concurrent read during TTL refresh with unchanged dir signature
                # immediately serves prior cached entries without waiting
                warm_done = threading.Event()
                warm_result: list[list[dict]] = []

                def run_warm_read() -> None:
                    warm_result.append(guest_launcher.discover_desktop_apps())
                    warm_done.set()

                warm_thread = threading.Thread(target=run_warm_read)
                warm_thread.start()
                self.assertTrue(
                    warm_done.wait(timeout=1.0),
                    "warm read blocked behind in-flight TTL refresh",
                )
                warm_thread.join(timeout=1.0)
                self.assertEqual([a["id"] for a in warm_result[0]], ["alpha"])

                # invalidate_app_discovery_caches must not block while refresh is in flight
                inv_done = threading.Event()

                def run_invalidate() -> None:
                    guest_launcher.invalidate_app_discovery_caches()
                    inv_done.set()

                inv_thread = threading.Thread(target=run_invalidate)
                inv_thread.start()
                self.assertTrue(
                    inv_done.wait(timeout=1.0),
                    "invalidate_app_discovery_caches blocked on _DESKTOP_APPS_CACHE_LOCK",
                )
                inv_thread.join(timeout=1.0)

                # Unblock the stale refresh and verify it does NOT repopulate the invalidated cache
                release.set()
                refresh_thread.join(timeout=2.0)
                self.assertEqual(len(refresh_result), 1)
                self.assertIsNone(guest_launcher._DESKTOP_APPS_CACHE.key)
                self.assertEqual(guest_launcher._DESKTOP_APPS_CACHE.entries, ())

            # Next discovery after invalidation must re-parse rather than reuse stale data
            with mock.patch.object(
                guest_launcher, "parse_desktop_file", wraps=orig_parse
            ) as parse_mock:
                rebuilt = guest_launcher.discover_desktop_apps()
                self.assertEqual([a["id"] for a in rebuilt], ["alpha"])
                self.assertEqual(parse_mock.call_count, 1)

    def test_cold_cache_single_flight_coalesces_concurrent_threads(self) -> None:
        file_count = 5
        for idx in range(file_count):
            _write_desktop_file(
                self.dir_sys,
                f"app-{idx}.desktop",
                f"App {idx}",
                f"--app-{idx}",
            )

        dirs = [self.dir_sys, self.dir_local, self.dir_user]
        orig_parse = guest_launcher.parse_desktop_file
        parse_calls = 0
        parse_lock = threading.Lock()
        first_entered = threading.Event()
        release_first = threading.Event()

        def gated_parse(path: str) -> dict | None:
            nonlocal parse_calls
            with parse_lock:
                parse_calls += 1
                is_first = parse_calls == 1
            if is_first:
                first_entered.set()
                release_first.wait(timeout=3.0)
            return orig_parse(path)

        barrier = threading.Barrier(8)

        def worker(_idx: int) -> list[dict]:
            barrier.wait(timeout=3.0)
            return guest_launcher.discover_desktop_apps()

        with (
            mock.patch.object(guest_launcher, "DESKTOP_APP_DIRS", dirs),
            mock.patch.object(
                guest_launcher, "parse_desktop_file", side_effect=gated_parse
            ),
            concurrent.futures.ThreadPoolExecutor(max_workers=8) as pool,
        ):
            futures = [pool.submit(worker, i) for i in range(8)]
            self.assertTrue(first_entered.wait(timeout=2.0))
            # Give other threads time to enter discover_desktop_apps and wait on single-flight
            threading.Event().wait(0.05)
            release_first.set()
            results = [f.result(timeout=3.0) for f in futures]

        self.assertEqual(parse_calls, file_count)
        expected_ids = {f"app-{idx}" for idx in range(file_count)}
        for apps in results:
            self.assertEqual({a["id"] for a in apps}, expected_ids)

    def test_directory_signature_change_waits_for_fresh_scan(self) -> None:
        _write_desktop_file(self.dir_sys, "alpha.desktop", "Alpha", "--alpha")
        now = [2000.0]
        dirs = [self.dir_sys, self.dir_local, self.dir_user]
        orig_parse = guest_launcher.parse_desktop_file

        with (
            mock.patch.object(guest_launcher, "DESKTOP_APP_DIRS", dirs),
            mock.patch.object(
                guest_launcher.time, "monotonic", side_effect=lambda: now[0]
            ),
        ):
            # Warm cache with alpha
            self.assertEqual(
                [a["id"] for a in guest_launcher.discover_desktop_apps()], ["alpha"]
            )

            # Start a TTL refresh for alpha, blocked in parse_desktop_file
            now[0] += guest_launcher.DESKTOP_APPS_CACHE_TTL_SEC + 1.0
            entered = threading.Event()
            release = threading.Event()
            blocked_once = [False]

            def slow_parse(path: str) -> dict | None:
                if not blocked_once[0]:
                    blocked_once[0] = True
                    entered.set()
                    release.wait(timeout=3.0)
                return orig_parse(path)

            with mock.patch.object(
                guest_launcher, "parse_desktop_file", side_effect=slow_parse
            ):
                t1 = threading.Thread(target=guest_launcher.discover_desktop_apps)
                t1.start()
                self.assertTrue(entered.wait(timeout=2.0))

                # Add beta.desktop so directory signature changes
                _write_desktop_file(self.dir_user, "beta.desktop", "Beta", "--beta")
                st = os.stat(self.dir_user)
                os.utime(self.dir_user, ns=(st.st_atime_ns, st.st_mtime_ns + 1_000_000))

                t2_result: list[list[dict]] = []
                t2_done = threading.Event()

                def caller_with_new_sig() -> None:
                    t2_result.append(guest_launcher.discover_desktop_apps())
                    t2_done.set()

                t2 = threading.Thread(target=caller_with_new_sig)
                t2.start()
                # Because directory signature changed, t2 must wait rather than serve stale alpha-only cache
                self.assertFalse(t2_done.wait(timeout=0.05))
                release.set()
                t1.join(timeout=2.0)
                t2.join(timeout=2.0)
                self.assertTrue(t2_done.is_set())
                self.assertEqual(
                    {a["id"] for a in t2_result[0]},
                    {"alpha", "beta"},
                )

    def test_is_binary_available_releases_lock_during_probe(self) -> None:
        entered = threading.Event()
        release = threading.Event()

        def blocking_which(*_args, **_kwargs) -> str:
            entered.set()
            self.assertTrue(release.wait(timeout=3.0))
            return "/usr/bin/slow-demo-bin"

        with mock.patch("shutil.which", side_effect=blocking_which):
            probe_result: list[bool] = []
            t_probe = threading.Thread(
                target=lambda: probe_result.append(
                    guest_launcher._is_binary_available("slow-demo-bin")
                )
            )
            t_probe.start()
            self.assertTrue(entered.wait(timeout=2.0))

            # Lock must be released while shutil.which is probing
            self.assertTrue(
                guest_launcher._BINARY_AVAILABILITY_CACHE_LOCK.acquire(blocking=False)
            )
            guest_launcher._BINARY_AVAILABILITY_CACHE_LOCK.release()

            # Invalidation while probe is in flight must not block and prevents stale write
            guest_launcher.invalidate_app_discovery_caches()
            release.set()
            t_probe.join(timeout=2.0)

        self.assertEqual(probe_result, [True])
        with guest_launcher._BINARY_AVAILABILITY_CACHE_LOCK:
            self.assertEqual(guest_launcher._BINARY_AVAILABILITY_CACHE, {})

    def test_desktop_apps_cache_is_lazily_imported_and_shares_lock(self) -> None:
        import subprocess

        container_dir = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
        probe = (
            f"import sys; sys.path.insert(0, {container_dir!r}); "
            "import guest_launcher; "
            "assert 'hi0_guest.desktop_apps_cache' not in sys.modules; "
            "cache = guest_launcher._DESKTOP_APPS_CACHE; "
            "assert 'hi0_guest.desktop_apps_cache' in sys.modules; "
            "assert cache.lock is guest_launcher._DESKTOP_APPS_CACHE_LOCK; "
            "assert cache.cond is guest_launcher._DESKTOP_APPS_CACHE_COND"
        )
        subprocess.run(
            [sys.executable, "-B", "-I", "-c", probe],
            check=True,
            capture_output=True,
            text=True,
            timeout=15,
        )


if __name__ == "__main__":
    unittest.main()
