import io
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
            with open(path, encoding="utf-8") as f:
                lines = [ln.strip() for ln in f if ln.strip()]
            if len(lines) >= count:
                return lines
        time.sleep(0.05)
    if os.path.exists(path):
        with open(path, encoding="utf-8") as f:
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
                session_supervisor, "_which", return_value="/usr/bin/dbus-send"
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
                session_supervisor, "_which", return_value="/usr/bin/dbus-send"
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

    def test_starts_wlandr_and_guest_launcher_before_audio_daemons(self) -> None:
        wayland_sock = os.path.join(self.tmp.name, "wayland-0")
        wlandr_marker = os.path.join(self.tmp.name, "wlandr.pids")
        launcher_marker = os.path.join(self.tmp.name, "launcher.pids")
        atspi_marker = os.path.join(self.tmp.name, "atspi.pids")
        pw_marker = os.path.join(self.tmp.name, "pw.pids")
        pwp_marker = os.path.join(self.tmp.name, "pwp.pids")
        wp_marker = os.path.join(self.tmp.name, "wp.pids")
        as_marker = os.path.join(self.tmp.name, "as.pids")

        sup = session_supervisor.SessionSupervisor(
            wayland_socket=wayland_sock,
            wlandr_cmd=_fake_wlandr_script(wayland_sock, wlandr_marker),
            guest_launcher_cmd=_fake_sleep_daemon(launcher_marker),
            atspi_cmd=_fake_sleep_daemon(atspi_marker),
            pipewire_cmd=_fake_sleep_daemon(pw_marker),
            pipewire_pulse_cmd=_fake_sleep_daemon(pwp_marker),
            wireplumber_cmd=_fake_sleep_daemon(wp_marker),
            audio_streamer_cmd=_fake_sleep_daemon(as_marker),
            atspi_log=os.path.join(self.tmp.name, "atspi.log"),
            wlandr_log=os.path.join(self.tmp.name, "wlandr.log"),
            pipewire_log=os.path.join(self.tmp.name, "pw.log"),
            pipewire_pulse_log=os.path.join(self.tmp.name, "pwp.log"),
            wireplumber_log=os.path.join(self.tmp.name, "wp.log"),
            audio_streamer_log=os.path.join(self.tmp.name, "as.log"),
            wayland_ready_timeout=5.0,
            poll_interval=0.05,
            shutdown_timeout=3.0,
        )

        started_order: list[str] = []
        orig_start = session_supervisor.ManagedDaemon.start

        def tracked_start(
            daemon: session_supervisor.ManagedDaemon,
        ) -> subprocess.Popen[bytes]:
            started_order.append(daemon.name)
            return orig_start(daemon)

        result: list[int] = []
        with mock.patch.object(
            session_supervisor.ManagedDaemon, "start", tracked_start
        ):
            t = threading.Thread(target=lambda: result.append(sup.run()), daemon=True)
            t.start()
            try:
                self.assertEqual(len(_wait_for_lines(as_marker, 1, timeout=5.0)), 1)
            finally:
                sup.request_shutdown(signal.SIGTERM)
                t.join(timeout=5.0)

        self.assertEqual(result, [0])
        self.assertEqual(
            started_order,
            [
                "at-spi-bus-launcher",
                "wlandr",
                "guest-launcher",
                "pipewire",
                "pipewire-pulse",
                "wireplumber",
                "audio-streamer",
            ],
        )

    def test_wayland_timeout_does_not_start_audio_daemons(self) -> None:
        wayland_sock = os.path.join(self.tmp.name, "wayland-never")
        launcher_marker = os.path.join(self.tmp.name, "launcher.pids")
        audio_marker = os.path.join(self.tmp.name, "audio.pids")

        sup = session_supervisor.SessionSupervisor(
            wayland_socket=wayland_sock,
            wlandr_cmd=[sys.executable, "-c", "import time; time.sleep(30)"],
            guest_launcher_cmd=_fake_sleep_daemon(launcher_marker),
            atspi_cmd=None,
            pipewire_cmd=_fake_sleep_daemon(audio_marker),
            pipewire_pulse_cmd=_fake_sleep_daemon(audio_marker),
            wireplumber_cmd=_fake_sleep_daemon(audio_marker),
            audio_streamer_cmd=_fake_sleep_daemon(audio_marker),
            wlandr_log=os.path.join(self.tmp.name, "wlandr.log"),
            pipewire_log=os.path.join(self.tmp.name, "pw.log"),
            pipewire_pulse_log=os.path.join(self.tmp.name, "pwp.log"),
            wireplumber_log=os.path.join(self.tmp.name, "wp.log"),
            audio_streamer_log=os.path.join(self.tmp.name, "as.log"),
            wayland_ready_timeout=0.25,
            poll_interval=0.05,
            shutdown_timeout=2.0,
        )

        rc = sup.run()
        self.assertNotEqual(rc, 0)
        self.assertFalse(os.path.exists(launcher_marker))
        self.assertFalse(os.path.exists(audio_marker))

    def test_parse_args_flags_defaults_help_and_errors(self) -> None:
        with mock.patch.dict(
            os.environ,
            {"HI0_DISPLAY_PORT": "51080", "HI0_AUDIO_PORT": "51082"},
            clear=False,
        ):
            defaults = session_supervisor._parse_args([])
            self.assertEqual(
                defaults.wayland_socket, session_supervisor.DEFAULT_WAYLAND_SOCKET
            )
            self.assertEqual(defaults.display_port, "51080")
            self.assertEqual(defaults.audio_port, "51082")
            self.assertEqual(
                defaults.audio_streamer,
                session_supervisor.DEFAULT_AUDIO_STREAMER_SCRIPT,
            )
            self.assertEqual(
                defaults.unix_socket, session_supervisor.DEFAULT_BACKEND_SOCKET
            )
            self.assertEqual(defaults.allowed_peer_uid, 1001)
            self.assertEqual(defaults.atspi_bin, session_supervisor.DEFAULT_ATSPI_BIN)
            self.assertEqual(defaults.wlandr_bin, session_supervisor.DEFAULT_WLANDR_BIN)
            self.assertEqual(
                defaults.guest_launcher,
                session_supervisor.DEFAULT_GUEST_LAUNCHER_SCRIPT,
            )
            self.assertEqual(
                defaults.wayland_ready_timeout,
                session_supervisor.DEFAULT_WAYLAND_READY_TIMEOUT_SEC,
            )
            self.assertIsNone(defaults.auth_proxy_watch_fd)

        parsed = session_supervisor._parse_args(
            [
                "--wayland-socket",
                "/tmp/wl-1",
                "--display-port=49080",
                "--audio-port",
                "49082",
                "--audio-streamer=/tmp/as.py",
                "--unix-socket",
                "/tmp/backend.sock",
                "--allowed-peer-uid=1002",
                "--atspi-bin",
                "/tmp/atspi",
                "--wlandr-bin=/tmp/wlandr",
                "--guest-launcher",
                "/tmp/launcher.py",
                "--wayland-ready-timeout=3.5",
                "--auth-proxy-watch-fd",
                "7",
            ]
        )
        self.assertEqual(parsed.wayland_socket, "/tmp/wl-1")
        self.assertEqual(parsed.display_port, "49080")
        self.assertEqual(parsed.audio_port, "49082")
        self.assertEqual(parsed.audio_streamer, "/tmp/as.py")
        self.assertEqual(parsed.unix_socket, "/tmp/backend.sock")
        self.assertEqual(parsed.allowed_peer_uid, 1002)
        self.assertEqual(parsed.atspi_bin, "/tmp/atspi")
        self.assertEqual(parsed.wlandr_bin, "/tmp/wlandr")
        self.assertEqual(parsed.guest_launcher, "/tmp/launcher.py")
        self.assertEqual(parsed.wayland_ready_timeout, 3.5)
        self.assertEqual(parsed.auth_proxy_watch_fd, 7)

        for help_flag in ("-h", "--help"):
            buf = io.StringIO()
            with (
                mock.patch.object(sys, "stdout", buf),
                self.assertRaises(SystemExit) as ctx,
            ):
                session_supervisor._parse_args([help_flag])
            self.assertEqual(ctx.exception.code, 0)
            self.assertIn("--wayland-socket", buf.getvalue())
            self.assertIn("--auth-proxy-watch-fd", buf.getvalue())

        for bad_argv in (
            ["--unknown-flag", "1"],
            ["--display-port"],
            ["--allowed-peer-uid", "not-an-int"],
            ["--wayland-ready-timeout", "not-a-float"],
            ["--auth-proxy-watch-fd", "abc"],
            ["positional"],
        ):
            err_buf = io.StringIO()
            with (
                mock.patch.object(sys, "stderr", err_buf),
                self.assertRaises(SystemExit) as ctx,
            ):
                session_supervisor._parse_args(bad_argv)
            self.assertEqual(ctx.exception.code, 2)

    def test_optional_audio_daemon_initial_oserror_backs_off_and_disables_cleanly(
        self,
    ) -> None:
        wayland_sock = os.path.join(self.tmp.name, "wayland-0")
        wlandr_marker = os.path.join(self.tmp.name, "wlandr.pids")
        launcher_marker = os.path.join(self.tmp.name, "launcher.pids")
        as_marker = os.path.join(self.tmp.name, "as.pids")

        sup = session_supervisor.SessionSupervisor(
            wayland_socket=wayland_sock,
            wlandr_cmd=_fake_wlandr_script(wayland_sock, wlandr_marker),
            guest_launcher_cmd=_fake_sleep_daemon(launcher_marker),
            atspi_cmd=None,
            pipewire_cmd=["/nonexistent/hi0-missing-pipewire"],
            audio_streamer_cmd=_fake_sleep_daemon(as_marker),
            wlandr_log=os.path.join(self.tmp.name, "wlandr.log"),
            pipewire_log=os.path.join(self.tmp.name, "pw.log"),
            audio_streamer_log=os.path.join(self.tmp.name, "as.log"),
            wayland_ready_timeout=5.0,
            poll_interval=0.02,
            max_restarts=2,
            initial_backoff=0.05,
            max_backoff=0.2,
            shutdown_timeout=2.0,
        )

        attempt_times: list[float] = []
        orig_start = session_supervisor.ManagedDaemon.start

        def tracked_start(
            daemon: session_supervisor.ManagedDaemon,
        ) -> subprocess.Popen[bytes]:
            if daemon.name == "pipewire":
                attempt_times.append(time.monotonic())
            return orig_start(daemon)

        result: list[int] = []
        with mock.patch.object(
            session_supervisor.ManagedDaemon, "start", tracked_start
        ):
            t = threading.Thread(target=lambda: result.append(sup.run()), daemon=True)
            t.start()
            try:
                self.assertEqual(len(_wait_for_lines(launcher_marker, 1)), 1)
                self.assertEqual(len(_wait_for_lines(as_marker, 1)), 1)

                deadline = time.monotonic() + 3.0
                while time.monotonic() < deadline and len(attempt_times) < 3:
                    time.sleep(0.02)

                # Give the loop extra time to verify no hot retry or 4th attempt occurs.
                time.sleep(0.12)
                self.assertTrue(t.is_alive())
                self.assertEqual(len(attempt_times), 3)
                self.assertGreaterEqual(attempt_times[2] - attempt_times[0], 0.12)
                self.assertEqual(sup._audio_daemons[0].restart_count, 3)
                self.assertIsNone(sup._audio_daemons[0].next_restart_at)
            finally:
                sup.request_shutdown(signal.SIGTERM)
                t.join(timeout=5.0)

        self.assertFalse(t.is_alive())
        self.assertEqual(result, [0])

    def test_optional_daemon_restart_oserror_exhausts_max_restarts_without_killing_session(
        self,
    ) -> None:
        wayland_sock = os.path.join(self.tmp.name, "wayland-0")
        wlandr_marker = os.path.join(self.tmp.name, "wlandr.pids")
        launcher_marker = os.path.join(self.tmp.name, "launcher.pids")
        pw_marker = os.path.join(self.tmp.name, "pw.pids")

        sup = session_supervisor.SessionSupervisor(
            wayland_socket=wayland_sock,
            wlandr_cmd=_fake_wlandr_script(wayland_sock, wlandr_marker),
            guest_launcher_cmd=_fake_sleep_daemon(launcher_marker),
            atspi_cmd=None,
            pipewire_cmd=_fake_sleep_daemon(pw_marker),
            wlandr_log=os.path.join(self.tmp.name, "wlandr.log"),
            pipewire_log=os.path.join(self.tmp.name, "pw.log"),
            wayland_ready_timeout=5.0,
            poll_interval=0.02,
            max_restarts=2,
            initial_backoff=0.05,
            max_backoff=0.2,
            shutdown_timeout=2.0,
        )

        attempt_times: list[float] = []
        orig_start = session_supervisor.ManagedDaemon.start

        def tracked_start(
            daemon: session_supervisor.ManagedDaemon,
        ) -> subprocess.Popen[bytes]:
            if daemon.name == "pipewire":
                attempt_times.append(time.monotonic())
            return orig_start(daemon)

        result: list[int] = []
        with mock.patch.object(
            session_supervisor.ManagedDaemon, "start", tracked_start
        ):
            t = threading.Thread(target=lambda: result.append(sup.run()), daemon=True)
            t.start()
            try:
                self.assertEqual(len(_wait_for_lines(launcher_marker, 1)), 1)
                pw_pids = _wait_for_lines(pw_marker, 1)
                self.assertEqual(len(pw_pids), 1)

                # Make subsequent restarts raise OSError, then kill the running daemon.
                sup._audio_daemons[0].cmd = ["/nonexistent/hi0-missing-pipewire"]
                os.kill(int(pw_pids[0]), signal.SIGKILL)

                deadline = time.monotonic() + 3.0
                while time.monotonic() < deadline and len(attempt_times) < 3:
                    time.sleep(0.02)

                # Verify no hot retry loop or extra attempts after max_restarts is exhausted.
                time.sleep(0.12)
                self.assertTrue(t.is_alive())
                self.assertEqual(len(attempt_times), 3)
                self.assertGreaterEqual(attempt_times[2] - attempt_times[1], 0.08)
                self.assertEqual(sup._audio_daemons[0].restart_count, 3)
                self.assertIsNone(sup._audio_daemons[0].next_restart_at)
            finally:
                sup.request_shutdown(signal.SIGTERM)
                t.join(timeout=5.0)

        self.assertFalse(t.is_alive())
        self.assertEqual(result, [0])

    def test_critical_daemon_initial_oserror_returns_nonzero_and_stops_started_daemons(
        self,
    ) -> None:
        wayland_sock = os.path.join(self.tmp.name, "wayland-0")
        wlandr_marker = os.path.join(self.tmp.name, "wlandr.pids")
        atspi_marker = os.path.join(self.tmp.name, "atspi.pids")

        sup = session_supervisor.SessionSupervisor(
            wayland_socket=wayland_sock,
            wlandr_cmd=_fake_wlandr_script(wayland_sock, wlandr_marker),
            guest_launcher_cmd=["/nonexistent/hi0-missing-guest-launcher"],
            atspi_cmd=_fake_sleep_daemon(atspi_marker),
            atspi_log=os.path.join(self.tmp.name, "atspi.log"),
            wlandr_log=os.path.join(self.tmp.name, "wlandr.log"),
            wayland_ready_timeout=5.0,
            poll_interval=0.02,
            shutdown_timeout=2.0,
        )

        rc = sup.run()
        self.assertEqual(rc, 1)
        self.assertEqual(len(_wait_for_lines(wlandr_marker, 1, timeout=0.5)), 1)
        self.assertEqual(len(_wait_for_lines(atspi_marker, 1, timeout=0.5)), 1)
        self.assertIsNotNone(sup._wlandr.proc)
        assert sup._wlandr.proc is not None
        self.assertIsNotNone(sup._wlandr.proc.poll())
        self.assertIsNotNone(sup._atspi)
        assert sup._atspi is not None and sup._atspi.proc is not None
        self.assertIsNotNone(sup._atspi.proc.poll())
        self.assertFalse(os.path.exists(wayland_sock))

    def test_critical_daemon_restart_oserror_exhausts_max_restarts_and_exits_nonzero(
        self,
    ) -> None:
        wayland_sock = os.path.join(self.tmp.name, "wayland-0")
        wlandr_marker = os.path.join(self.tmp.name, "wlandr.pids")
        launcher_marker = os.path.join(self.tmp.name, "launcher.pids")
        atspi_marker = os.path.join(self.tmp.name, "atspi.pids")

        sup = session_supervisor.SessionSupervisor(
            wayland_socket=wayland_sock,
            wlandr_cmd=_fake_wlandr_script(wayland_sock, wlandr_marker),
            guest_launcher_cmd=_fake_sleep_daemon(launcher_marker),
            atspi_cmd=_fake_sleep_daemon(atspi_marker),
            atspi_log=os.path.join(self.tmp.name, "atspi.log"),
            wlandr_log=os.path.join(self.tmp.name, "wlandr.log"),
            wayland_ready_timeout=5.0,
            poll_interval=0.02,
            max_restarts=2,
            initial_backoff=0.05,
            max_backoff=0.2,
            shutdown_timeout=2.0,
        )

        result: list[int] = []
        t = threading.Thread(target=lambda: result.append(sup.run()), daemon=True)
        t.start()
        try:
            self.assertEqual(len(_wait_for_lines(launcher_marker, 1)), 1)
            atspi_pids = _wait_for_lines(atspi_marker, 1)
            self.assertEqual(len(atspi_pids), 1)
            assert sup._atspi is not None

            # Point log_path to a directory so open() raises IsADirectoryError (OSError).
            sup._atspi.log_path = self.tmp.name
            t0 = time.monotonic()
            os.kill(int(atspi_pids[0]), signal.SIGKILL)

            t.join(timeout=5.0)
            elapsed = time.monotonic() - t0
            self.assertFalse(t.is_alive())
            self.assertEqual(result, [1])
            self.assertGreaterEqual(elapsed, 0.12)
            self.assertEqual(sup._atspi.restart_count, 3)
            self.assertFalse(os.path.exists(wayland_sock))
        finally:
            if t.is_alive():
                sup.request_shutdown(signal.SIGTERM)
                t.join(timeout=5.0)

    def test_post_start_oserror_keeps_spawned_child_tracked_for_cleanup(self) -> None:
        wayland_sock = os.path.join(self.tmp.name, "wayland-0")
        wlandr_marker = os.path.join(self.tmp.name, "wlandr.pids")
        launcher_marker = os.path.join(self.tmp.name, "launcher.pids")
        atspi_marker = os.path.join(self.tmp.name, "atspi.pids")

        def failing_post_start() -> None:
            raise OSError("post_start hook failed")

        sup = session_supervisor.SessionSupervisor(
            wayland_socket=wayland_sock,
            wlandr_cmd=_fake_wlandr_script(wayland_sock, wlandr_marker),
            guest_launcher_cmd=_fake_sleep_daemon(launcher_marker),
            atspi_cmd=_fake_sleep_daemon(atspi_marker),
            atspi_log=os.path.join(self.tmp.name, "atspi.log"),
            atspi_post_start=failing_post_start,
            wlandr_log=os.path.join(self.tmp.name, "wlandr.log"),
            wayland_ready_timeout=5.0,
            poll_interval=0.02,
            shutdown_timeout=2.0,
        )

        rc = sup.run()
        self.assertEqual(rc, 1)
        assert sup._atspi is not None and sup._atspi.proc is not None
        self.assertIsNotNone(sup._atspi.proc.poll())
        self.assertFalse(os.path.exists(wlandr_marker))
        self.assertFalse(os.path.exists(launcher_marker))

    def test_no_heavy_eager_imports(self) -> None:
        code = (
            "import json, sys\n"
            f"sys.path.insert(0, {CONTAINER_DIR!r})\n"
            "import hi0_guest.session_supervisor\n"
            "heavy = ['argparse', 'dataclasses', 'shutil', 'inspect']\n"
            "loaded = [m for m in heavy if m in sys.modules]\n"
            "print(json.dumps(loaded))\n"
        )
        res = subprocess.run(
            [sys.executable, "-c", code],
            check=True,
            capture_output=True,
            text=True,
            timeout=10.0,
        )
        self.assertEqual(res.stdout.strip(), "[]")


if __name__ == "__main__":
    unittest.main()
