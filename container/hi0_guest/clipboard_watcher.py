"""Event-driven Wayland clipboard watcher and in-memory snapshot cache.

Runs a supervised ``wl-paste --watch`` daemon thread that updates an atomic
in-memory snapshot on Wayland selection changes so steady-state HTTP
``HEAD /clipboard`` and ``GET /clipboard`` requests serve directly from memory
without spawning ``wl-paste`` subprocesses.

When the watcher is starting or unavailable, reads fall back to a single-flight
on-demand read with MIME-list short-circuiting so empty or non-PNG non-text
clipboards spawn at most one ``wl-paste --list-types`` subprocess.
"""

from __future__ import annotations

import contextlib
import json
import os
import signal
import threading
import time
from collections.abc import Callable

_CLIPBOARD_CACHE_TTL_SEC = 0.2
_CLIPBOARD_CACHE_LOCK = threading.Lock()
_CLIPBOARD_CACHE_COND = threading.Condition(_CLIPBOARD_CACHE_LOCK)
_CLIPBOARD_CACHE_GENERATION = 0

_WATCHER_INITIAL_BACKOFF_SEC = 0.25
_WATCHER_MAX_BACKOFF_SEC = 5.0
_WATCHER_HEALTHY_RESET_SEC = 5.0
_WATCHER_STARTUP_GRACE_SEC = 0.05
_WATCHER_POLL_INTERVAL_SEC = 0.2
_WATCHER_CMD: tuple[str, ...] = ("wl-paste", "--watch", "echo", "changed")

_TEXT_LEGACY_MIME_TYPES = frozenset({"utf8_string", "string", "text"})

RunBoundedStdoutFn = Callable[
    [list[str], dict[str, str], int, float], tuple[int, bytes, bool]
]
GuiEnvFn = Callable[[], dict[str, str]]
IsValidPngFn = Callable[[bytes], bool]
GetLimitsFn = Callable[[], tuple[int, int, int]]


class _ClipboardSnapshot:
    __slots__ = (
        "accept_image",
        "body",
        "content_type",
        "error",
        "etag",
        "kind",
        "sha256",
    )

    def __init__(
        self,
        *,
        kind: str,
        accept_image: bool,
        content_type: str,
        body: bytes,
        sha256: str | None = None,
        etag: str | None = None,
        error: str | None = None,
    ) -> None:
        self.kind = kind
        self.accept_image = accept_image
        self.content_type = content_type
        self.body = body
        self.sha256 = sha256
        self.etag = etag
        self.error = error


class _ClipboardFlight:
    __slots__ = ("accept_image", "done", "error", "generation", "snapshot")

    def __init__(self, accept_image: bool, generation: int) -> None:
        self.accept_image = accept_image
        self.generation = generation
        self.done = False
        self.snapshot: _ClipboardSnapshot | None = None
        self.error: BaseException | None = None


_CLIPBOARD_CACHE: tuple[float, _ClipboardSnapshot] | None = None
_CLIPBOARD_INFLIGHT: _ClipboardFlight | None = None
_CLIPBOARD_WATCHER_HEALTHY = False

_WATCHER_STATE_LOCK = threading.Lock()
_WATCHER_PROC: object = None
_WATCHER_THREAD: threading.Thread | None = None


def _is_text_mime_type(mime: str) -> bool:
    base = mime.split(";", 1)[0].strip().lower()
    if not base:
        return False
    return base.startswith("text/") or base in _TEXT_LEGACY_MIME_TYPES


def _is_png_mime_type(mime: str) -> bool:
    return mime.split(";", 1)[0].strip().lower() == "image/png"


def build_text_snapshot(text: str, *, accept_image: bool = True) -> _ClipboardSnapshot:
    import hashlib

    text_bytes = text.encode("utf-8")
    text_digest: str | None = (
        hashlib.sha256(text_bytes).hexdigest() if text_bytes else None
    )
    etag = f'"text/plain:{text_digest}"' if text_digest else None
    json_bytes = json.dumps({"ok": True, "text": text}).encode("utf-8")
    return _ClipboardSnapshot(
        kind="text",
        accept_image=accept_image,
        content_type="application/json",
        body=json_bytes,
        sha256=text_digest,
        etag=etag,
    )


def build_image_snapshot(
    png_bytes: bytes, *, accept_image: bool = True
) -> _ClipboardSnapshot:
    import hashlib

    digest = hashlib.sha256(png_bytes).hexdigest()
    return _ClipboardSnapshot(
        kind="image",
        accept_image=accept_image,
        content_type="image/png",
        body=png_bytes,
        sha256=digest,
        etag=f'"image/png:{digest}"',
    )


def invalidate_clipboard_cache() -> None:
    """Immediately invalidate the clipboard snapshot cache."""
    global _CLIPBOARD_CACHE, _CLIPBOARD_CACHE_GENERATION
    with _CLIPBOARD_CACHE_COND:
        _CLIPBOARD_CACHE = None
        _CLIPBOARD_CACHE_GENERATION += 1


def prime_clipboard_cache(snapshot: _ClipboardSnapshot) -> None:
    """Atomically store a freshly written snapshot and bump cache generation."""
    global _CLIPBOARD_CACHE, _CLIPBOARD_CACHE_GENERATION
    now = time.monotonic()
    with _CLIPBOARD_CACHE_COND:
        _CLIPBOARD_CACHE_GENERATION += 1
        _CLIPBOARD_CACHE = (now, snapshot)


def prime_clipboard_cache_text(text: str) -> None:
    """Immediately prime the clipboard cache after a text/clear write."""
    prime_clipboard_cache(build_text_snapshot(text, accept_image=True))


def prime_clipboard_cache_image(png_bytes: bytes) -> None:
    """Immediately prime the clipboard cache after an image/png write."""
    prime_clipboard_cache(build_image_snapshot(png_bytes, accept_image=True))


def is_clipboard_watcher_healthy() -> bool:
    with _CLIPBOARD_CACHE_COND:
        return _CLIPBOARD_WATCHER_HEALTHY


def _set_watcher_healthy(
    healthy: bool, *, invalidate_on_unhealthy: bool = True
) -> None:
    global _CLIPBOARD_CACHE, _CLIPBOARD_CACHE_GENERATION, _CLIPBOARD_WATCHER_HEALTHY
    with _CLIPBOARD_CACHE_COND:
        _CLIPBOARD_WATCHER_HEALTHY = healthy
        if not healthy and invalidate_on_unhealthy:
            _CLIPBOARD_CACHE = None
            _CLIPBOARD_CACHE_GENERATION += 1


def snapshot_satisfies_accept(snapshot: _ClipboardSnapshot, accept_image: bool) -> bool:
    if snapshot.accept_image == accept_image:
        return True
    return snapshot.accept_image and snapshot.kind != "image"


def read_clipboard_snapshot_uncached(
    accept_image: bool,
    *,
    gui_env: GuiEnvFn,
    run_bounded_stdout: RunBoundedStdoutFn,
    is_valid_png: IsValidPngFn,
    get_limits: GetLimitsFn,
) -> _ClipboardSnapshot:
    max_types_bytes, max_text_bytes, max_image_bytes = get_limits()
    env = gui_env()
    if accept_image:
        types_rc, types_raw, types_exceeded = run_bounded_stdout(
            ["wl-paste", "--list-types"],
            env,
            max_types_bytes,
            2.5,
        )
        if types_rc != 0 or types_exceeded:
            return build_text_snapshot("", accept_image=accept_image)

        offered_types = {
            line.strip().lower()
            for line in types_raw.decode("utf-8", errors="replace").splitlines()
            if line.strip()
        }
        has_png = any(_is_png_mime_type(mime) for mime in offered_types)
        has_text = any(_is_text_mime_type(mime) for mime in offered_types)

        if has_png:
            img_rc, png_bytes, img_exceeded = run_bounded_stdout(
                ["wl-paste", "--no-newline", "--type", "image/png"],
                env,
                max_image_bytes,
                4.0,
            )
            if img_exceeded or len(png_bytes) > max_image_bytes:
                return _ClipboardSnapshot(
                    kind="too_large",
                    accept_image=accept_image,
                    content_type="application/json",
                    body=b"",
                    error="Guest clipboard image exceeds 16 MiB limit",
                )
            if img_rc == 0 and png_bytes and is_valid_png(png_bytes):
                return build_image_snapshot(png_bytes, accept_image=accept_image)

        if not has_text:
            return build_text_snapshot("", accept_image=accept_image)

    text_rc, text_raw, text_exceeded = run_bounded_stdout(
        ["wl-paste", "--no-newline"],
        env,
        max_text_bytes,
        2.5,
    )
    if text_exceeded or len(text_raw) > max_text_bytes:
        return _ClipboardSnapshot(
            kind="too_large",
            accept_image=accept_image,
            content_type="application/json",
            body=b"",
            error="Guest clipboard payload exceeds 1 MiB limit",
        )
    text = text_raw.decode("utf-8", errors="replace") if text_rc == 0 else ""
    if len(text.encode("utf-8")) > max_text_bytes:
        return _ClipboardSnapshot(
            kind="too_large",
            accept_image=accept_image,
            content_type="application/json",
            body=b"",
            error="Guest clipboard payload exceeds 1 MiB limit",
        )
    return build_text_snapshot(text, accept_image=accept_image)


def get_cached_clipboard_snapshot(
    accept_image: bool,
    *,
    read_uncached: Callable[[bool], _ClipboardSnapshot],
) -> _ClipboardSnapshot:
    """Serve watcher-populated snapshots or coalesce fallback reads."""
    global _CLIPBOARD_CACHE, _CLIPBOARD_INFLIGHT
    while True:
        with _CLIPBOARD_CACHE_COND:
            now = time.monotonic()
            if (
                _CLIPBOARD_CACHE is not None
                and snapshot_satisfies_accept(_CLIPBOARD_CACHE[1], accept_image)
                and (
                    _CLIPBOARD_WATCHER_HEALTHY
                    or now - _CLIPBOARD_CACHE[0] < _CLIPBOARD_CACHE_TTL_SEC
                )
            ):
                return _CLIPBOARD_CACHE[1]
            flight = _CLIPBOARD_INFLIGHT
            if flight is not None:
                while not flight.done:
                    _CLIPBOARD_CACHE_COND.wait()
                if flight.error is not None:
                    raise flight.error
                if flight.snapshot is not None and snapshot_satisfies_accept(
                    flight.snapshot, accept_image
                ):
                    return flight.snapshot
                continue
            flight = _ClipboardFlight(accept_image, _CLIPBOARD_CACHE_GENERATION)
            _CLIPBOARD_INFLIGHT = flight
            break

    try:
        snapshot = read_uncached(accept_image)
    except BaseException as err:
        with _CLIPBOARD_CACHE_COND:
            flight.error = err
            flight.done = True
            if _CLIPBOARD_INFLIGHT is flight:
                _CLIPBOARD_INFLIGHT = None
            _CLIPBOARD_CACHE_COND.notify_all()
        raise

    completed_at = time.monotonic()
    with _CLIPBOARD_CACHE_COND:
        flight.snapshot = snapshot
        flight.done = True
        if _CLIPBOARD_CACHE_GENERATION == flight.generation and (
            _CLIPBOARD_CACHE is None
            or not _CLIPBOARD_WATCHER_HEALTHY
            or snapshot.accept_image
        ):
            _CLIPBOARD_CACHE = (completed_at, snapshot)
        if _CLIPBOARD_INFLIGHT is flight:
            _CLIPBOARD_INFLIGHT = None
        _CLIPBOARD_CACHE_COND.notify_all()
    return snapshot


def _terminate_watcher_proc(proc) -> None:
    import subprocess

    if proc.stdout is not None:
        with contextlib.suppress(OSError):
            proc.stdout.close()
    if proc.poll() is None:
        pid = getattr(proc, "pid", None)
        sent_pg = False
        if isinstance(pid, int) and pid > 0 and hasattr(os, "getpgid"):
            with contextlib.suppress(OSError, ProcessLookupError):
                pgid = os.getpgid(pid)
                if pgid != os.getpgrp():
                    os.killpg(pgid, signal.SIGTERM)
                    sent_pg = True
        if not sent_pg:
            with contextlib.suppress(OSError):
                proc.terminate()
        try:
            proc.wait(timeout=0.25)
        except (OSError, subprocess.SubprocessError):
            killed_pg = False
            if isinstance(pid, int) and pid > 0 and hasattr(os, "getpgid"):
                with contextlib.suppress(OSError, ProcessLookupError):
                    pgid = os.getpgid(pid)
                    if pgid != os.getpgrp():
                        os.killpg(pgid, signal.SIGKILL)
                        killed_pg = True
            if not killed_pg:
                with contextlib.suppress(OSError):
                    proc.kill()
            with contextlib.suppress(OSError, subprocess.SubprocessError):
                proc.wait(timeout=0.1)
    else:
        with contextlib.suppress(OSError, subprocess.SubprocessError):
            proc.wait(timeout=0.1)


def _capture_and_commit_watcher_snapshot(
    read_uncached: Callable[[bool], _ClipboardSnapshot],
    *,
    mark_healthy: bool = False,
) -> bool:
    """Capture a clipboard snapshot outside lock and commit if generation matches."""
    import subprocess

    global _CLIPBOARD_CACHE, _CLIPBOARD_WATCHER_HEALTHY
    with _CLIPBOARD_CACHE_COND:
        start_generation = _CLIPBOARD_CACHE_GENERATION

    try:
        snapshot = read_uncached(True)
    except (OSError, subprocess.SubprocessError):
        return False

    completed_at = time.monotonic()
    with _CLIPBOARD_CACHE_COND:
        if _CLIPBOARD_CACHE_GENERATION == start_generation:
            _CLIPBOARD_CACHE = (completed_at, snapshot)
        if mark_healthy:
            _CLIPBOARD_WATCHER_HEALTHY = True
        _CLIPBOARD_CACHE_COND.notify_all()
    return True


def _drain_fd_nonblocking(fd: int) -> tuple[bool, bool]:
    """Drain all currently available bytes from a non-blocking fd.

    Returns (got_data, hit_eof).
    """
    got_data = False
    hit_eof = False
    while True:
        try:
            chunk = os.read(fd, 4096)
        except BlockingIOError:
            break
        except OSError:
            hit_eof = True
            break
        if not chunk:
            hit_eof = True
            break
        got_data = True
    return got_data, hit_eof


def _run_watcher_session(
    proc,
    *,
    read_uncached: Callable[[bool], _ClipboardSnapshot],
    shutdown_event: threading.Event,
    startup_grace_sec: float,
    poll_interval_sec: float,
) -> None:
    stdout = proc.stdout
    if stdout is None:
        return

    fd: int | None = None
    try:
        raw_fd = stdout.fileno()
        if isinstance(raw_fd, int) and not isinstance(raw_fd, bool) and raw_fd >= 0:
            fd = raw_fd
    except (AttributeError, OSError, ValueError):
        fd = None

    if fd is not None:
        import selectors

        with contextlib.suppress(OSError):
            os.set_blocking(fd, False)
        with selectors.DefaultSelector() as sel:
            sel.register(fd, selectors.EVENT_READ)
            events = sel.select(timeout=max(0.0, startup_grace_sec))
            if shutdown_event.is_set():
                return
            if events:
                got_data, hit_eof = _drain_fd_nonblocking(fd)
                if hit_eof and not got_data:
                    return
                if got_data:
                    _capture_and_commit_watcher_snapshot(
                        read_uncached, mark_healthy=not hit_eof
                    )
                if hit_eof:
                    return
            else:
                if proc.poll() is not None:
                    return
                _capture_and_commit_watcher_snapshot(read_uncached, mark_healthy=True)

            while not shutdown_event.is_set():
                events = sel.select(timeout=max(0.01, poll_interval_sec))
                if shutdown_event.is_set():
                    return
                if not events:
                    if proc.poll() is not None:
                        return
                    continue
                got_data, hit_eof = _drain_fd_nonblocking(fd)
                if got_data:
                    _capture_and_commit_watcher_snapshot(read_uncached)
                if hit_eof:
                    return
        return

    # Fallback for file-like streams without a real OS file descriptor (e.g. unit tests)
    if proc.poll() is not None:
        return
    _capture_and_commit_watcher_snapshot(read_uncached, mark_healthy=True)
    while not shutdown_event.is_set():
        line = stdout.readline()
        if not line:
            return
        if shutdown_event.is_set():
            return
        _capture_and_commit_watcher_snapshot(read_uncached)


def start_clipboard_watcher(
    *,
    gui_env: GuiEnvFn,
    read_uncached: Callable[[bool], _ClipboardSnapshot],
    shutdown_event: threading.Event,
    initial_backoff_sec: float = _WATCHER_INITIAL_BACKOFF_SEC,
    max_backoff_sec: float = _WATCHER_MAX_BACKOFF_SEC,
    startup_grace_sec: float = _WATCHER_STARTUP_GRACE_SEC,
    poll_interval_sec: float = _WATCHER_POLL_INTERVAL_SEC,
) -> threading.Thread:
    """Start the supervised ``wl-paste --watch`` daemon thread (idempotent)."""
    global _WATCHER_THREAD

    with _WATCHER_STATE_LOCK:
        if _WATCHER_THREAD is not None and _WATCHER_THREAD.is_alive():
            return _WATCHER_THREAD

        def _loop() -> None:
            import subprocess

            global _WATCHER_PROC
            backoff = max(0.01, initial_backoff_sec)
            max_backoff = max(backoff, max_backoff_sec)

            while not shutdown_event.is_set():
                started_at = time.monotonic()
                proc = None
                try:
                    proc = subprocess.Popen(
                        list(_WATCHER_CMD),
                        env=gui_env(),
                        stdin=subprocess.DEVNULL,
                        stdout=subprocess.PIPE,
                        stderr=subprocess.DEVNULL,
                        start_new_session=True,
                    )
                    with _WATCHER_STATE_LOCK:
                        _WATCHER_PROC = proc
                    if shutdown_event.is_set():
                        break
                    _run_watcher_session(
                        proc,
                        read_uncached=read_uncached,
                        shutdown_event=shutdown_event,
                        startup_grace_sec=startup_grace_sec,
                        poll_interval_sec=poll_interval_sec,
                    )
                except (OSError, subprocess.SubprocessError):
                    pass
                finally:
                    _set_watcher_healthy(False, invalidate_on_unhealthy=True)
                    if proc is not None:
                        with _WATCHER_STATE_LOCK:
                            if _WATCHER_PROC is proc:
                                _WATCHER_PROC = None
                        _terminate_watcher_proc(proc)

                if shutdown_event.is_set():
                    break
                if time.monotonic() - started_at >= _WATCHER_HEALTHY_RESET_SEC:
                    backoff = max(0.01, initial_backoff_sec)
                if shutdown_event.wait(backoff):
                    break
                backoff = min(max_backoff, backoff * 2.0)

        t = threading.Thread(
            target=_loop,
            name="hi0-clipboard-watcher",
            daemon=True,
        )
        _WATCHER_THREAD = t
        t.start()
        return t


def stop_clipboard_watcher(timeout: float = 0.5) -> bool:
    """Terminate and reap any active ``wl-paste --watch`` child process."""
    global _WATCHER_PROC, _WATCHER_THREAD
    _set_watcher_healthy(False, invalidate_on_unhealthy=True)
    with _WATCHER_STATE_LOCK:
        proc = _WATCHER_PROC
        _WATCHER_PROC = None
        thread = _WATCHER_THREAD
    stopped_proc = False
    if proc is not None:
        _terminate_watcher_proc(proc)
        stopped_proc = True
    if thread is not None and thread is not threading.current_thread():
        thread.join(timeout=timeout)
        with _WATCHER_STATE_LOCK:
            if _WATCHER_THREAD is thread and not thread.is_alive():
                _WATCHER_THREAD = None
    return stopped_proc
