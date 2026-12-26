"""Lightweight Python session supervisor for Hi0 guest GUI daemons.

Runs inside `dbus-run-session` as UID 1000 (`guiuser`) and supervises:
- `at-spi-bus-launcher` (accessibility bus)
- `wlandr` (Wayland display server)
- `guest_launcher.py --unix-socket` (launcher API backend)

Provides stale Wayland socket cleanup, fail-fast initial Wayland readiness
checks, bounded exponential backoff restarts, graceful SIGTERM/SIGINT/SIGHUP
shutdown, and bidirectional liveness coupling with the UID 1001 `--auth-proxy`
via an inherited shutdown pipe.
"""

from __future__ import annotations

import contextlib
import os
import select
import signal
import socket
import subprocess
import sys
import threading
import time
from collections.abc import Callable

DEFAULT_WAYLAND_SOCKET = "/run/hi0-gui/wayland-0"
DEFAULT_DISPLAY_PORT = "48080"
DEFAULT_AUDIO_PORT = "48082"
DEFAULT_BACKEND_SOCKET = "/run/hi0-launcher/backend.sock"
DEFAULT_ATSPI_BIN = "/usr/libexec/at-spi-bus-launcher"
DEFAULT_WLANDR_BIN = "wlandr"
DEFAULT_GUEST_LAUNCHER_SCRIPT = "/usr/local/lib/hi0/guest_launcher.py"
DEFAULT_AUDIO_STREAMER_SCRIPT = "/usr/local/lib/hi0/hi0_guest/audio_streamer.py"
DEFAULT_ATSPI_LOG = "/tmp/hi0-atspi.log"
DEFAULT_WLANDR_LOG = "/tmp/hi0-wlandr.log"
DEFAULT_PIPEWIRE_LOG = "/tmp/hi0-pipewire.log"
DEFAULT_PIPEWIRE_PULSE_LOG = "/tmp/hi0-pipewire-pulse.log"
DEFAULT_WIREPLUMBER_LOG = "/tmp/hi0-wireplumber.log"
DEFAULT_AUDIO_STREAMER_LOG = "/tmp/hi0-audio-streamer.log"

DEFAULT_WAYLAND_READY_TIMEOUT_SEC = 10.0
DEFAULT_BACKEND_READY_TIMEOUT_SEC = 1.5
DEFAULT_POLL_INTERVAL_SEC = 0.1
DEFAULT_MAX_RESTARTS = 5
DEFAULT_INITIAL_BACKOFF_SEC = 0.5
DEFAULT_MAX_BACKOFF_SEC = 16.0
DEFAULT_STABLE_RESET_SEC = 60.0
DEFAULT_SHUTDOWN_TIMEOUT_SEC = 5.0


def _log(msg: str) -> None:
    sys.stderr.write(f"[hi0-supervisor] {msg}\n")
    sys.stderr.flush()


def probe_unix_socket(path: str, timeout: float = 0.25) -> bool:
    """Return True if an AF_UNIX stream socket at `path` actively accepts connections."""
    if not path:
        return False
    try:
        with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as sock:
            sock.settimeout(timeout)
            sock.connect(path)
            return True
    except OSError:
        return False


def remove_stale_wayland_socket(path: str) -> bool:
    """Unlink any existing stale Wayland socket file at `path`."""
    if not path:
        return False
    try:
        if os.path.lexists(path):
            os.unlink(path)
            return True
    except OSError:
        pass
    return False


def _which(name: str) -> str | None:
    """Lightweight POSIX PATH lookup avoiding eager shutil import."""
    if not name:
        return None
    if os.sep in name:
        return name if os.path.isfile(name) and os.access(name, os.X_OK) else None
    path_env = os.environ.get("PATH")
    if path_env is None:
        path_env = os.defpath
    if not path_env:
        return None
    for directory in path_env.split(os.pathsep):
        candidate = os.path.join(directory or ".", name)
        if os.path.isfile(candidate) and os.access(candidate, os.X_OK):
            return candidate
    return None


def enable_atspi_dbus_properties(timeout: float = 2.0) -> bool:
    """Enable AT-SPI2 status properties on the session bus (best-effort).

    Returns True when both `IsEnabled` and `ScreenReaderEnabled` succeed.
    """
    if not _which("dbus-send"):
        return False
    all_ok = True
    for prop in ("IsEnabled", "ScreenReaderEnabled"):
        try:
            res = subprocess.run(
                [
                    "dbus-send",
                    "--session",
                    "--dest=org.a11y.Bus",
                    "--print-reply",
                    "/org/a11y/bus",
                    "org.freedesktop.DBus.Properties.Set",
                    "string:org.a11y.Status",
                    f"string:{prop}",
                    "variant:boolean:true",
                ],
                check=False,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                timeout=timeout,
            )
            if res.returncode != 0:
                all_ok = False
        except (OSError, subprocess.SubprocessError):
            all_ok = False
    return all_ok


class ManagedDaemon:
    """Specification and runtime state for a supervised child daemon."""

    __slots__ = (
        "cmd",
        "critical",
        "initial_backoff",
        "log_path",
        "max_backoff",
        "max_restarts",
        "name",
        "next_restart_at",
        "on_exit",
        "post_start",
        "pre_start",
        "proc",
        "restart_count",
        "stable_reset_sec",
        "started_at",
    )

    def __init__(
        self,
        name: str,
        cmd: list[str],
        log_path: str | None = None,
        max_restarts: int = DEFAULT_MAX_RESTARTS,
        initial_backoff: float = DEFAULT_INITIAL_BACKOFF_SEC,
        max_backoff: float = DEFAULT_MAX_BACKOFF_SEC,
        stable_reset_sec: float = DEFAULT_STABLE_RESET_SEC,
        critical: bool = True,
        pre_start: Callable[[], object] | None = None,
        post_start: Callable[[], object] | None = None,
        on_exit: Callable[[int], object] | None = None,
        proc: subprocess.Popen[bytes] | None = None,
        started_at: float = 0.0,
        restart_count: int = 0,
        next_restart_at: float | None = None,
    ) -> None:
        self.name = name
        self.cmd = cmd
        self.log_path = log_path
        self.max_restarts = max_restarts
        self.initial_backoff = initial_backoff
        self.max_backoff = max_backoff
        self.stable_reset_sec = stable_reset_sec
        self.critical = critical
        self.pre_start = pre_start
        self.post_start = post_start
        self.on_exit = on_exit
        self.proc = proc
        self.started_at = started_at
        self.restart_count = restart_count
        self.next_restart_at = next_restart_at

    def start(self) -> subprocess.Popen[bytes]:
        if self.pre_start is not None:
            self.pre_start()
        if self.log_path:
            with open(self.log_path, "a", encoding="utf-8") as log_f:
                self.proc = subprocess.Popen(
                    self.cmd,
                    stdout=log_f,
                    stderr=subprocess.STDOUT,
                )
        else:
            self.proc = subprocess.Popen(self.cmd)
        self.started_at = time.monotonic()
        self.next_restart_at = None
        if self.post_start is not None:
            self.post_start()
        return self.proc

    def close_log(self) -> None:
        return

    def next_backoff_delay(self) -> float:
        exponent = max(0, self.restart_count - 1)
        return float(min(self.initial_backoff * (2**exponent), self.max_backoff))


class SessionSupervisor:
    """Supervises GUI daemons inside a guest desktop session."""

    def __init__(
        self,
        *,
        wayland_socket: str = DEFAULT_WAYLAND_SOCKET,
        wlandr_cmd: list[str],
        guest_launcher_cmd: list[str],
        atspi_cmd: list[str] | None = None,
        atspi_log: str | None = DEFAULT_ATSPI_LOG,
        wlandr_log: str | None = DEFAULT_WLANDR_LOG,
        atspi_post_start: Callable[[], None] | None = None,
        pipewire_cmd: list[str] | None = None,
        pipewire_log: str | None = DEFAULT_PIPEWIRE_LOG,
        pipewire_pulse_cmd: list[str] | None = None,
        pipewire_pulse_log: str | None = DEFAULT_PIPEWIRE_PULSE_LOG,
        wireplumber_cmd: list[str] | None = None,
        wireplumber_log: str | None = DEFAULT_WIREPLUMBER_LOG,
        audio_streamer_cmd: list[str] | None = None,
        audio_streamer_log: str | None = DEFAULT_AUDIO_STREAMER_LOG,
        backend_socket: str | None = None,
        backend_ready_timeout: float = DEFAULT_BACKEND_READY_TIMEOUT_SEC,
        wayland_ready_timeout: float = DEFAULT_WAYLAND_READY_TIMEOUT_SEC,
        poll_interval: float = DEFAULT_POLL_INTERVAL_SEC,
        max_restarts: int = DEFAULT_MAX_RESTARTS,
        initial_backoff: float = DEFAULT_INITIAL_BACKOFF_SEC,
        max_backoff: float = DEFAULT_MAX_BACKOFF_SEC,
        stable_reset_sec: float = DEFAULT_STABLE_RESET_SEC,
        shutdown_timeout: float = DEFAULT_SHUTDOWN_TIMEOUT_SEC,
        auth_proxy_watch_fd: int | None = None,
    ) -> None:
        self.wayland_socket = wayland_socket
        self.backend_socket = backend_socket
        self.backend_ready_timeout = backend_ready_timeout
        self.wayland_ready_timeout = wayland_ready_timeout
        self.poll_interval = poll_interval
        self.shutdown_timeout = shutdown_timeout
        self.auth_proxy_watch_fd = auth_proxy_watch_fd

        self._shutdown_event = threading.Event()
        self._shutdown_signal: int | None = None
        self._daemons: list[ManagedDaemon] = []

        self._atspi: ManagedDaemon | None = None
        if atspi_cmd:
            self._atspi = ManagedDaemon(
                name="at-spi-bus-launcher",
                cmd=list(atspi_cmd),
                log_path=atspi_log,
                max_restarts=max_restarts,
                initial_backoff=initial_backoff,
                max_backoff=max_backoff,
                stable_reset_sec=stable_reset_sec,
                post_start=atspi_post_start,
            )

        self._wlandr = ManagedDaemon(
            name="wlandr",
            cmd=list(wlandr_cmd),
            log_path=wlandr_log,
            max_restarts=max_restarts,
            initial_backoff=initial_backoff,
            max_backoff=max_backoff,
            stable_reset_sec=stable_reset_sec,
            pre_start=lambda: remove_stale_wayland_socket(self.wayland_socket),
            on_exit=lambda _rc: remove_stale_wayland_socket(self.wayland_socket),
        )

        self._guest_launcher = ManagedDaemon(
            name="guest-launcher",
            cmd=list(guest_launcher_cmd),
            log_path=None,
            max_restarts=max_restarts,
            initial_backoff=initial_backoff,
            max_backoff=max_backoff,
            stable_reset_sec=stable_reset_sec,
        )

        self._audio_daemons: list[ManagedDaemon] = []
        for name, cmd, log_path in (
            ("pipewire", pipewire_cmd, pipewire_log),
            ("pipewire-pulse", pipewire_pulse_cmd, pipewire_pulse_log),
            ("wireplumber", wireplumber_cmd, wireplumber_log),
        ):
            if cmd:
                self._audio_daemons.append(
                    ManagedDaemon(
                        name=name,
                        cmd=list(cmd),
                        log_path=log_path,
                        max_restarts=max_restarts,
                        initial_backoff=initial_backoff,
                        max_backoff=max_backoff,
                        stable_reset_sec=stable_reset_sec,
                        critical=False,
                    )
                )

        self._audio_streamer: ManagedDaemon | None = None
        if audio_streamer_cmd:
            self._audio_streamer = ManagedDaemon(
                name="audio-streamer",
                cmd=list(audio_streamer_cmd),
                log_path=audio_streamer_log,
                max_restarts=max_restarts,
                initial_backoff=initial_backoff,
                max_backoff=max_backoff,
                stable_reset_sec=stable_reset_sec,
                critical=False,
            )

        self._watch_poller: select.poll | None = None
        if self.auth_proxy_watch_fd is not None and self.auth_proxy_watch_fd >= 0:
            poller = select.poll()
            poller.register(
                self.auth_proxy_watch_fd,
                select.POLLERR | select.POLLHUP | select.POLLNVAL,
            )
            self._watch_poller = poller

    def request_shutdown(self, signum: int | None = None) -> None:
        self._shutdown_signal = signum
        self._shutdown_event.set()

    def is_auth_proxy_dead(self) -> bool:
        if self._watch_poller is None or self.auth_proxy_watch_fd is None:
            return False
        try:
            events = self._watch_poller.poll(0)
        except OSError:
            return True
        return bool(events)

    def _close_watch_fd(self) -> None:
        if self.auth_proxy_watch_fd is not None and self.auth_proxy_watch_fd >= 0:
            fd = self.auth_proxy_watch_fd
            self.auth_proxy_watch_fd = None
            self._watch_poller = None
            with contextlib.suppress(OSError):
                os.close(fd)

    def _wait_for_wayland_ready(self) -> bool:
        deadline = time.monotonic() + self.wayland_ready_timeout
        while not self._shutdown_event.is_set():
            if self.is_auth_proxy_dead():
                _log("auth-proxy exited during Wayland startup; aborting")
                return False
            proc = self._wlandr.proc
            if proc is None or proc.poll() is not None:
                rc = proc.returncode if proc is not None else -1
                _log(f"wlandr exited prematurely during startup (rc={rc})")
                return False
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                break
            if probe_unix_socket(self.wayland_socket, timeout=min(0.25, remaining)):
                return True
            self._shutdown_event.wait(min(self.poll_interval, max(0.01, remaining)))
        if not self._shutdown_event.is_set():
            _log(
                f"timed out waiting for Wayland socket {self.wayland_socket} "
                f"after {self.wayland_ready_timeout:.1f}s"
            )
        return False

    def _wait_for_backend_ready(self) -> bool:
        if not self.backend_socket or self.backend_ready_timeout <= 0:
            return False
        deadline = time.monotonic() + self.backend_ready_timeout
        step = min(self.poll_interval, 0.025)
        while not self._shutdown_event.is_set():
            if self.is_auth_proxy_dead():
                return False
            proc = self._guest_launcher.proc
            if proc is None or proc.poll() is not None:
                return False
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                break
            if probe_unix_socket(self.backend_socket, timeout=min(0.25, remaining)):
                return True
            self._shutdown_event.wait(min(step, max(0.005, remaining)))
        return False

    def _stop_all(self) -> None:
        # Terminate in reverse startup order: audio daemons, guest-launcher, wlandr, at-spi-bus-launcher.
        active = [
            d
            for d in reversed(self._daemons)
            if d.proc is not None and d.proc.poll() is None
        ]
        for daemon in active:
            assert daemon.proc is not None
            with contextlib.suppress(OSError):
                daemon.proc.terminate()

        deadline = time.monotonic() + self.shutdown_timeout
        while active and time.monotonic() < deadline:
            still_alive: list[ManagedDaemon] = []
            for daemon in active:
                assert daemon.proc is not None
                if daemon.proc.poll() is None:
                    still_alive.append(daemon)
            active = still_alive
            if active:
                time.sleep(0.05)

        for daemon in active:
            assert daemon.proc is not None
            _log(f"{daemon.name} did not exit after SIGTERM; sending SIGKILL")
            with contextlib.suppress(OSError):
                daemon.proc.kill()
            with contextlib.suppress(OSError, subprocess.SubprocessError):
                daemon.proc.wait(timeout=1.0)

        for daemon in self._daemons:
            if daemon.proc is not None and daemon.proc.poll() is None:
                with contextlib.suppress(OSError, subprocess.SubprocessError):
                    daemon.proc.wait(timeout=0.5)
            daemon.close_log()

        remove_stale_wayland_socket(self.wayland_socket)
        self._close_watch_fd()

    def run(self) -> int:
        exit_code = 0
        try:
            if self.is_auth_proxy_dead():
                _log("auth-proxy is already dead before session startup; exiting")
                return 1

            if self._atspi is not None:
                self._daemons.append(self._atspi)
                self._atspi.start()

            self._daemons.append(self._wlandr)
            self._wlandr.start()

            if not self._wait_for_wayland_ready():
                return 0 if self._shutdown_event.is_set() else 1

            if self._shutdown_event.is_set():
                return 0

            self._daemons.append(self._guest_launcher)
            self._guest_launcher.start()

            if self._audio_daemons or self._audio_streamer is not None:
                if self.backend_socket:
                    self._wait_for_backend_ready()
                if not self._shutdown_event.is_set() and not self.is_auth_proxy_dead():
                    for audio_daemon in self._audio_daemons:
                        self._daemons.append(audio_daemon)
                        audio_daemon.start()

                    if self._audio_streamer is not None:
                        self._daemons.append(self._audio_streamer)
                        self._audio_streamer.start()

            while not self._shutdown_event.is_set():
                if self.is_auth_proxy_dead():
                    _log("auth-proxy exited unexpectedly; shutting down session")
                    exit_code = 1
                    break

                now = time.monotonic()
                for daemon in self._daemons:
                    if daemon.proc is not None:
                        rc = daemon.proc.poll()
                        if rc is not None:
                            uptime = now - daemon.started_at
                            daemon.proc = None
                            daemon.close_log()
                            if daemon.on_exit is not None:
                                daemon.on_exit(rc)
                            if self._shutdown_event.is_set():
                                break
                            if uptime >= daemon.stable_reset_sec:
                                daemon.restart_count = 0
                            daemon.restart_count += 1
                            if daemon.restart_count > daemon.max_restarts:
                                if not daemon.critical:
                                    _log(
                                        f"optional daemon {daemon.name} exited (rc={rc}) and exceeded "
                                        f"max restarts ({daemon.max_restarts}); leaving disabled"
                                    )
                                    daemon.next_restart_at = None
                                    continue
                                _log(
                                    f"{daemon.name} exited (rc={rc}) and exceeded "
                                    f"max restarts ({daemon.max_restarts}); exiting"
                                )
                                exit_code = 1
                                self._shutdown_event.set()
                                break
                            delay = daemon.next_backoff_delay()
                            daemon.next_restart_at = now + delay
                            _log(
                                f"{daemon.name} exited (rc={rc}); restarting in "
                                f"{delay:.2f}s (attempt {daemon.restart_count}/"
                                f"{daemon.max_restarts})"
                            )
                    elif (
                        daemon.next_restart_at is not None
                        and now >= daemon.next_restart_at
                        and not self._shutdown_event.is_set()
                    ):
                        _log(f"restarting {daemon.name}")
                        daemon.start()

                if not self._shutdown_event.is_set():
                    self._shutdown_event.wait(self.poll_interval)
        finally:
            self._stop_all()
        return exit_code


def _default_atspi_post_start(
    shutdown_event: threading.Event | None = None,
    *,
    max_wait_sec: float = 2.0,
    retry_step_sec: float = 0.025,
) -> threading.Thread:
    """Enable AT-SPI2 D-Bus properties asynchronously so wlandr starts without delay."""

    def _worker() -> None:
        if not _which("dbus-send"):
            return
        deadline = time.monotonic() + max_wait_sec
        while True:
            if shutdown_event is not None and shutdown_event.is_set():
                return
            if enable_atspi_dbus_properties():
                return
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                return
            step = min(retry_step_sec, remaining)
            if shutdown_event is not None:
                if shutdown_event.wait(step):
                    return
            else:
                time.sleep(step)

    thread = threading.Thread(
        target=_worker,
        name="hi0-atspi-dbus-init",
        daemon=True,
    )
    thread.start()
    return thread


def _parse_optional_fd(raw: str | None) -> int | None:
    if raw is None:
        return None
    text = raw.strip()
    if not text:
        return None
    try:
        val = int(text)
    except ValueError:
        return None
    return val if val >= 0 else None


class _SupervisorArgs:
    __slots__ = (
        "allowed_peer_uid",
        "atspi_bin",
        "audio_port",
        "audio_streamer",
        "auth_proxy_watch_fd",
        "display_port",
        "guest_launcher",
        "unix_socket",
        "wayland_ready_timeout",
        "wayland_socket",
        "wlandr_bin",
    )

    def __init__(self) -> None:
        self.wayland_socket: str = DEFAULT_WAYLAND_SOCKET
        self.display_port: str = os.environ.get(
            "HI0_DISPLAY_PORT", DEFAULT_DISPLAY_PORT
        )
        self.audio_port: str = os.environ.get("HI0_AUDIO_PORT", DEFAULT_AUDIO_PORT)
        self.audio_streamer: str = DEFAULT_AUDIO_STREAMER_SCRIPT
        self.unix_socket: str = DEFAULT_BACKEND_SOCKET
        self.allowed_peer_uid: int = 1001
        self.atspi_bin: str = DEFAULT_ATSPI_BIN
        self.wlandr_bin: str = DEFAULT_WLANDR_BIN
        self.guest_launcher: str = DEFAULT_GUEST_LAUNCHER_SCRIPT
        self.wayland_ready_timeout: float = DEFAULT_WAYLAND_READY_TIMEOUT_SEC
        self.auth_proxy_watch_fd: int | None = None


_HELP_TEXT = """usage: session_supervisor.py [-h] [--wayland-socket WAYLAND_SOCKET]
                             [--display-port DISPLAY_PORT]
                             [--audio-port AUDIO_PORT]
                             [--audio-streamer AUDIO_STREAMER]
                             [--unix-socket UNIX_SOCKET]
                             [--allowed-peer-uid ALLOWED_PEER_UID]
                             [--atspi-bin ATSPI_BIN] [--wlandr-bin WLANDR_BIN]
                             [--guest-launcher GUEST_LAUNCHER]
                             [--wayland-ready-timeout WAYLAND_READY_TIMEOUT]
                             [--auth-proxy-watch-fd AUTH_PROXY_WATCH_FD]

Hi0 guest desktop session supervisor

options:
  -h, --help            show this help message and exit
  --wayland-socket WAYLAND_SOCKET
                        Path to the Wayland Unix socket created by wlandr
  --display-port DISPLAY_PORT
                        TCP port for wlandr
  --audio-port AUDIO_PORT
                        TCP port for guest Opus audio WebSocket streamer
  --audio-streamer AUDIO_STREAMER
                        Path to audio_streamer.py
  --unix-socket UNIX_SOCKET
                        AF_UNIX socket path passed to guest_launcher.py
  --allowed-peer-uid ALLOWED_PEER_UID
                        SO_PEERCRED peer UID passed to guest_launcher.py
  --atspi-bin ATSPI_BIN
                        Path to at-spi-bus-launcher binary
  --wlandr-bin WLANDR_BIN
                        Path or name of wlandr binary
  --guest-launcher GUEST_LAUNCHER
                        Path to guest_launcher.py
  --wayland-ready-timeout WAYLAND_READY_TIMEOUT
                        Seconds to wait for initial Wayland socket readiness before failing fast
  --auth-proxy-watch-fd AUTH_PROXY_WATCH_FD
                        Write-end FD of the shutdown pipe coupled to --auth-proxy
"""


def _parse_args(argv: list[str] | None = None) -> _SupervisorArgs:
    tokens = list(sys.argv[1:] if argv is None else argv)
    args = _SupervisorArgs()
    idx = 0
    total = len(tokens)
    while idx < total:
        token = tokens[idx]
        if token in ("-h", "--help"):
            sys.stdout.write(_HELP_TEXT)
            raise SystemExit(0)
        if "=" in token and token.startswith("--"):
            flag, value = token.split("=", 1)
            idx += 1
        elif token.startswith("--"):
            flag = token
            if idx + 1 >= total:
                sys.stderr.write(f"error: argument {flag}: expected one argument\n")
                raise SystemExit(2)
            value = tokens[idx + 1]
            idx += 2
        else:
            sys.stderr.write(f"error: unrecognized arguments: {token}\n")
            raise SystemExit(2)

        if flag == "--wayland-socket":
            args.wayland_socket = value
        elif flag == "--display-port":
            args.display_port = value
        elif flag == "--audio-port":
            args.audio_port = value
        elif flag == "--audio-streamer":
            args.audio_streamer = value
        elif flag == "--unix-socket":
            args.unix_socket = value
        elif flag == "--allowed-peer-uid":
            try:
                args.allowed_peer_uid = int(value)
            except ValueError:
                sys.stderr.write(
                    f"error: argument {flag}: invalid int value: {value!r}\n"
                )
                raise SystemExit(2) from None
        elif flag == "--atspi-bin":
            args.atspi_bin = value
        elif flag == "--wlandr-bin":
            args.wlandr_bin = value
        elif flag == "--guest-launcher":
            args.guest_launcher = value
        elif flag == "--wayland-ready-timeout":
            try:
                args.wayland_ready_timeout = float(value)
            except ValueError:
                sys.stderr.write(
                    f"error: argument {flag}: invalid float value: {value!r}\n"
                )
                raise SystemExit(2) from None
        elif flag == "--auth-proxy-watch-fd":
            try:
                args.auth_proxy_watch_fd = int(value)
            except ValueError:
                sys.stderr.write(
                    f"error: argument {flag}: invalid int value: {value!r}\n"
                )
                raise SystemExit(2) from None
        else:
            sys.stderr.write(f"error: unrecognized arguments: {flag}\n")
            raise SystemExit(2)
    return args


def main(argv: list[str] | None = None) -> int:
    args = _parse_args(argv)

    env_watch_fd = os.environ.pop("HI0_AUTH_PROXY_WATCH_FD", None)
    watch_fd = (
        args.auth_proxy_watch_fd
        if args.auth_proxy_watch_fd is not None
        else _parse_optional_fd(env_watch_fd)
    )

    atspi_cmd: list[str] | None = None
    if (
        args.atspi_bin
        and os.path.isfile(args.atspi_bin)
        and os.access(args.atspi_bin, os.X_OK)
    ):
        atspi_cmd = [args.atspi_bin, "--launch-immediately"]

    wayland_display = os.path.basename(args.wayland_socket) or "wayland-0"
    wlandr_cmd = [
        args.wlandr_bin,
        "--profile",
        "session",
        "--lodpi",
        "--host",
        "0.0.0.0",
        "--port",
        str(args.display_port),
        "--display",
        wayland_display,
        "--xwayland",
        "off",
    ]

    guest_launcher_cmd = [
        sys.executable,
        args.guest_launcher,
        "--unix-socket",
        args.unix_socket,
        "--allowed-peer-uid",
        str(args.allowed_peer_uid),
    ]

    pipewire_bin = _which("pipewire")
    pipewire_pulse_bin = _which("pipewire-pulse")
    wireplumber_bin = _which("wireplumber")
    pipewire_cmd = [pipewire_bin] if pipewire_bin else None
    pipewire_pulse_cmd = [pipewire_pulse_bin] if pipewire_pulse_bin else None
    wireplumber_cmd = [wireplumber_bin] if wireplumber_bin else None
    audio_streamer_cmd: list[str] | None = None
    if (
        pipewire_cmd is not None
        and args.audio_streamer
        and os.path.isfile(args.audio_streamer)
    ):
        audio_host = "127.0.0.1" if os.environ.get("HI0_WSL_MODE") == "1" else "0.0.0.0"
        audio_streamer_cmd = [
            sys.executable,
            args.audio_streamer,
            "--host",
            audio_host,
            "--port",
            str(args.audio_port),
        ]

    supervisor = SessionSupervisor(
        wayland_socket=args.wayland_socket,
        wlandr_cmd=wlandr_cmd,
        guest_launcher_cmd=guest_launcher_cmd,
        atspi_cmd=atspi_cmd,
        pipewire_cmd=pipewire_cmd,
        pipewire_pulse_cmd=pipewire_pulse_cmd,
        wireplumber_cmd=wireplumber_cmd,
        audio_streamer_cmd=audio_streamer_cmd,
        backend_socket=args.unix_socket,
        wayland_ready_timeout=args.wayland_ready_timeout,
        auth_proxy_watch_fd=watch_fd,
    )
    if supervisor._atspi is not None:
        supervisor._atspi.post_start = lambda: _default_atspi_post_start(
            supervisor._shutdown_event
        )

    def _handle_signal(signum: int, _frame: object) -> None:
        supervisor.request_shutdown(signum)

    for sig in (signal.SIGTERM, signal.SIGINT, signal.SIGHUP):
        signal.signal(sig, _handle_signal)

    return supervisor.run()


if __name__ == "__main__":
    raise SystemExit(main())
