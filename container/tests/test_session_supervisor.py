import os
import signal
import socket
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from unittest import mock

CONTAINER_DIR = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
if CONTAINER_DIR not in sys.path:
    sys.path.insert(0, CONTAINER_DIR)

from hi0_guest import session_supervisor


def _fake_wlandr_script(sock_path: str, marker_path: str) -> list[str]:
    code = (
        "import os, signal, socket, sys, time\n"
        f"sock_path = {sock_path!r}\n"
        f"marker_path = {marker_path!r}\n"
        "stop = False\n"
        "def _h(_s, _f):\n"
        "    global stop\n"
        "    stop = True\n"
        "signal.signal(signal.SIGTERM, _h)\n"
        "with open(marker_path, 'a', encoding='utf-8') as f:\n"
        "    f.write(f'{os.getpid()}\\n')\n"
        "srv = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)\n"
        "srv.bind(sock_path)\n"
        "srv.listen(8)\n"
        "srv.settimeout(0.05)\n"
        "try:\n"
        "    while not stop:\n"
        "        try:\n"
        "            conn, _ = srv.accept()\n"
        "            conn.close()\n"
        "        except TimeoutError:\n"
        "            pass\n"
        "finally:\n"
        "    srv.close()\n"
    )
    return [sys.executable, "-c", code]


def _fake_sleep_daemon(marker_path: str) -> list[str]:
    code = (
        "import os, signal, time\n"
        f"marker_path = {marker_path!r}\n"
        "stop = False\n"
        "def _h(_s, _f):\n"
        "    global stop\n"
        "    stop = True\n"
        "signal.signal(signal.SIGTERM, _h)\n"
        "with open(marker_path, 'a', encoding='utf-8') as f:\n"
        "    f.write(f'{os.getpid()}\\n')\n"
        "while not stop:\n"
        "    time.sleep(0.05)\n"
    )
    return [sys.executable, "-c", code]


def _wait_for_lines(path: str, count: int, timeout: float = 5.0) -> list[str]:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if os.path.exists(path):
            with open(path, "r", encoding="utf-8") as f:
                lines = [ln.strip() for ln in f if ln.strip()]
            if len(lines) >= count:
                return lines
        time.sleep(0.05)
    if os.path.exists(path):
        with open(path, "r", encoding="utf-8") as f:
            return [ln.strip() for ln in f if ln.strip()]
    return []


class SessionSupervisorTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()

    def tearDown(self) -> None:
        self.tmp.cleanup()

    def test_stale_wayland_socket_cleaned_and_wlandr_crash_restarts(self) -> None:
        wayland_sock = os.path.join(self.tmp.name, "wayland-0")
        wlandr_marker = os.path.join(self.tmp.name, "wlandr.pids")
        launcher_marker = os.path.join(self.tmp.name, "launcher.pids")
        atspi_marker = os.path.join(self.tmp.name, "atspi.pids")

        # Create a stale (unbound/closed) Unix socket file at wayland-0 first
        stale = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        stale.bind(wayland_sock)
        stale.close()
        self.assertTrue(os.path.exists(wayland_sock))
        self.assertFalse(session_supervisor.probe_unix_socket(wayland_sock))

        sup = session_supervisor.SessionSupervisor(
            wayland_socket=wayland_sock,
            wlandr_cmd=_fake_wlandr_script(wayland_sock, wlandr_marker),
            guest_launcher_cmd=_fake_sleep_daemon(launcher_marker),
            atspi_cmd=_fake_sleep_daemon(atspi_marker),
            atspi_log=os.path.join(self.tmp.name, "atspi.log"),
            wlandr_log=os.path.join(self.tmp.name, "wlandr.log"),
            wayland_ready_timeout=5.0,
            poll_interval=0.05,
            max_restarts=3,
            initial_backoff=0.1,
            max_backoff=0.4,
            shutdown_timeout=3.0,
        )

        result: list[int] = []
        t = threading.Thread(target=lambda: result.append(sup.run()), daemon=True)
        t.start()
        try:
            wlandr_pids = _wait_for_lines(wlandr_marker, 1)
            launcher_pids = _wait_for_lines(launcher_marker, 1)
            atspi_pids = _wait_for_lines(atspi_marker, 1)
            self.assertEqual(len(wlandr_pids), 1)
            self.assertEqual(len(launcher_pids), 1)
            self.assertEqual(len(atspi_pids), 1)
            self.assertTrue(session_supervisor.probe_unix_socket(wayland_sock))

            # Kill wlandr with SIGKILL so it leaves a stale socket on disk
            first_wlandr_pid = int(wlandr_pids[0])
            os.kill(first_wlandr_pid, signal.SIGKILL)

            # Supervisor should clean stale socket and restart wlandr automatically
            wlandr_pids_after = _wait_for_lines(wlandr_marker, 2, timeout=5.0)
            self.assertGreaterEqual(len(wlandr_pids_after), 2)
            self.assertNotEqual(int(wlandr_pids_after[1]), first_wlandr_pid)

            deadline = time.monotonic() + 3.0
            while (
                time.monotonic() < deadline
                and not session_supervisor.probe_unix_socket(wayland_sock)
            ):
                time.sleep(0.05)
            self.assertTrue(session_supervisor.probe_unix_socket(wayland_sock))

            # Kill at-spi-bus-launcher and verify it restarts too
            first_atspi_pid = int(atspi_pids[0])
            os.kill(first_atspi_pid, signal.SIGKILL)
            atspi_pids_after = _wait_for_lines(atspi_marker, 2, timeout=5.0)
            self.assertGreaterEqual(len(atspi_pids_after), 2)
            self.assertNotEqual(int(atspi_pids_after[1]), first_atspi_pid)
        finally:
            sup.request_shutdown(signal.SIGTERM)
            t.join(timeout=5.0)

        self.assertFalse(t.is_alive())
        self.assertEqual(result, [0])
        self.assertFalse(os.path.exists(wayland_sock))

    def test_fails_fast_nonzero_on_wayland_startup_timeout_without_starting_launcher(
        self,
    ) -> None:
        wayland_sock = os.path.join(self.tmp.name, "wayland-never")
        launcher_marker = os.path.join(self.tmp.name, "launcher-should-not-start")

        # Fake wlandr that never binds the socket
        sup = session_supervisor.SessionSupervisor(
            wayland_socket=wayland_sock,
            wlandr_cmd=[sys.executable, "-c", "import time; time.sleep(30)"],
            guest_launcher_cmd=_fake_sleep_daemon(launcher_marker),
            atspi_cmd=None,
            wlandr_log=os.path.join(self.tmp.name, "wlandr.log"),
            wayland_ready_timeout=0.35,
            poll_interval=0.05,
            shutdown_timeout=2.0,
        )

        rc = sup.run()
        self.assertNotEqual(rc, 0)
        self.assertFalse(os.path.exists(launcher_marker))

    def test_exits_nonzero_when_restart_limit_exceeded_with_backoff(self) -> None:
        wayland_sock = os.path.join(self.tmp.name, "wayland-0")
        atspi_marker = os.path.join(self.tmp.name, "atspi-crash.pids")
        wlandr_marker = os.path.join(self.tmp.name, "wlandr.pids")
        launcher_marker = os.path.join(self.tmp.name, "launcher.pids")

        crashing_atspi = [
            sys.executable,
            "-c",
            (
                "import os, sys\n"
                f"with open({atspi_marker!r}, 'a', encoding='utf-8') as f:\n"
                "    f.write(f'{os.getpid()}\\n')\n"
                "sys.exit(2)\n"
            ),
        ]

        sup = session_supervisor.SessionSupervisor(
            wayland_socket=wayland_sock,
            wlandr_cmd=_fake_wlandr_script(wayland_sock, wlandr_marker),
            guest_launcher_cmd=_fake_sleep_daemon(launcher_marker),
            atspi_cmd=crashing_atspi,
            atspi_log=os.path.join(self.tmp.name, "atspi.log"),
            wlandr_log=os.path.join(self.tmp.name, "wlandr.log"),
            wayland_ready_timeout=5.0,
            poll_interval=0.02,
            max_restarts=2,
            initial_backoff=0.05,
            max_backoff=0.2,
            shutdown_timeout=2.0,
        )

        t0 = time.monotonic()
        rc = sup.run()
        elapsed = time.monotonic() - t0
        self.assertNotEqual(rc, 0)
        # Backoff schedule: 0.05s + 0.10s = 0.15s minimum before 3rd crash exceeds limit=2
        self.assertGreaterEqual(elapsed, 0.12)
        lines = _wait_for_lines(atspi_marker, 1, timeout=0.5)
        # Initial start + 2 restarts = 3 total starts before exceeding max_restarts=2
        self.assertEqual(len(lines), 3)

    def test_auth_proxy_pipe_death_triggers_fail_fast_and_sigterm_closes_pipe(
        self,
    ) -> None:
        wayland_sock = os.path.join(self.tmp.name, "wayland-0")
        wlandr_marker = os.path.join(self.tmp.name, "wlandr.pids")
        launcher_marker = os.path.join(self.tmp.name, "launcher.pids")

        r_fd, w_fd = os.pipe()
        sup = session_supervisor.SessionSupervisor(
            wayland_socket=wayland_sock,
            wlandr_cmd=_fake_wlandr_script(wayland_sock, wlandr_marker),
            guest_launcher_cmd=_fake_sleep_daemon(launcher_marker),
            atspi_cmd=None,
            wlandr_log=os.path.join(self.tmp.name, "wlandr.log"),
            wayland_ready_timeout=5.0,
            poll_interval=0.05,
            shutdown_timeout=2.0,
            auth_proxy_watch_fd=w_fd,
        )

        result: list[int] = []
        t = threading.Thread(target=lambda: result.append(sup.run()), daemon=True)
        t.start()
        try:
            self.assertEqual(len(_wait_for_lines(launcher_marker, 1)), 1)
            # Simulate --auth-proxy dying by closing the read end
            os.close(r_fd)
            r_fd = -1
            t.join(timeout=5.0)
            self.assertFalse(t.is_alive())
            self.assertEqual(result, [1])
        finally:
            if r_fd >= 0:
                os.close(r_fd)
            if t.is_alive():
                sup.request_shutdown(signal.SIGTERM)
                t.join(timeout=5.0)

    def test_process_group_sigterm_exits_supervisor_and_signals_pipe_eof(self) -> None:
        wayland_sock = os.path.join(self.tmp.name, "wayland-0")
        fake_wlandr_bin = os.path.join(self.tmp.name, "fake-wlandr.py")
        fake_launcher_py = os.path.join(self.tmp.name, "fake-launcher.py")
        launcher_marker = os.path.join(self.tmp.name, "launcher-started")

        with open(fake_wlandr_bin, "w", encoding="utf-8") as f:
            f.write(
                f"#!{sys.executable}\n"
                "import signal, socket, time\n"
                f"sock_path = {wayland_sock!r}\n"
                "stop = False\n"
                "def _h(_s, _f):\n"
                "    global stop\n"
                "    stop = True\n"
                "signal.signal(signal.SIGTERM, _h)\n"
                "srv = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)\n"
                "srv.bind(sock_path)\n"
                "srv.listen(4)\n"
                "srv.settimeout(0.05)\n"
                "try:\n"
                "    while not stop:\n"
                "        try:\n"
                "            conn, _ = srv.accept()\n"
                "            conn.close()\n"
                "        except TimeoutError:\n"
                "            pass\n"
                "finally:\n"
                "    srv.close()\n"
            )
        os.chmod(fake_wlandr_bin, 0o755)

        with open(fake_launcher_py, "w", encoding="utf-8") as f:
            f.write(
                "import os, signal, time\n"
                f"with open({launcher_marker!r}, 'w', encoding='utf-8') as f:\n"
                "    f.write(str(os.getpid()))\n"
                "stop = False\n"
                "def _h(_s, _f):\n"
                "    global stop\n"
                "    stop = True\n"
                "signal.signal(signal.SIGTERM, _h)\n"
                "while not stop:\n"
                "    time.sleep(0.05)\n"
            )

        r_fd, w_fd = os.pipe()
        os.set_inheritable(w_fd, True)
        env = dict(os.environ)
        env["HI0_AUTH_PROXY_WATCH_FD"] = str(w_fd)
        sup_script = os.path.join(CONTAINER_DIR, "hi0_guest", "session_supervisor.py")
        proc = subprocess.Popen(
            [
                sys.executable,
                sup_script,
                "--wayland-socket",
                wayland_sock,
                "--wlandr-bin",
                fake_wlandr_bin,
                "--atspi-bin",
                "/nonexistent/at-spi-bus-launcher",
                "--guest-launcher",
                fake_launcher_py,
                "--wayland-ready-timeout",
                "5",
            ],
            env=env,
            pass_fds=(w_fd,),
            start_new_session=True,
        )
        os.close(w_fd)
        try:
            self.assertEqual(len(_wait_for_lines(launcher_marker, 1, timeout=5.0)), 1)
            os.killpg(proc.pid, signal.SIGTERM)
            rc = proc.wait(timeout=5.0)
            self.assertEqual(rc, 0)
            # Closing supervisor write end must yield immediate EOF on read end
            eof_data = os.read(r_fd, 16)
            self.assertEqual(eof_data, b"")
        finally:
            os.close(r_fd)
            if proc.poll() is None:
                proc.kill()
                proc.wait(timeout=2.0)

    def test_default_atspi_post_start_is_non_blocking_retries_and_stops_on_shutdown(
        self,
    ) -> None:
        calls = 0

        def flaky_enable() -> bool:
            nonlocal calls
            calls += 1
            return calls >= 3

        shutdown_event = threading.Event()
        t0 = time.monotonic()
        with (
            mock.patch.object(
                session_supervisor.shutil, "which", return_value="/usr/bin/dbus-send"
            ),
            mock.patch.object(
                session_supervisor,
                "enable_atspi_dbus_properties",
                side_effect=flaky_enable,
            ),
        ):
            thread = session_supervisor._default_atspi_post_start(
                shutdown_event,
                max_wait_sec=1.0,
                retry_step_sec=0.025,
            )
            return_elapsed = time.monotonic() - t0
            self.assertTrue(thread.daemon)
            self.assertLess(return_elapsed, 0.1)
            thread.join(timeout=2.0)
            self.assertFalse(thread.is_alive())
            self.assertEqual(calls, 3)

        # Shutdown event aborts retry loop promptly without waiting for max_wait_sec
        stop_event = threading.Event()
        with (
            mock.patch.object(
                session_supervisor.shutil, "which", return_value="/usr/bin/dbus-send"
            ),
            mock.patch.object(
                session_supervisor,
                "enable_atspi_dbus_properties",
                return_value=False,
            ),
        ):
            t1 = time.monotonic()
            thread2 = session_supervisor._default_atspi_post_start(
                stop_event,
                max_wait_sec=5.0,
                retry_step_sec=0.025,
            )
            time.sleep(0.04)
            stop_event.set()
            thread2.join(timeout=1.0)
            self.assertFalse(thread2.is_alive())
            self.assertLess(time.monotonic() - t1, 1.0)


if __name__ == "__main__":
    unittest.main()
