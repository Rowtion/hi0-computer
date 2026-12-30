"""Unit tests for event-driven wl-paste --watch clipboard caching."""

from __future__ import annotations

import hashlib
import http.client
import io
import json
import os
import subprocess
import sys
import threading
import time
import unittest
from pathlib import Path
from typing import Any
from unittest import mock

_CONTAINER_DIR = str(Path(__file__).resolve().parents[1])
if _CONTAINER_DIR not in sys.path:
    sys.path.insert(0, _CONTAINER_DIR)

import guest_launcher
from hi0_guest import clipboard_watcher, http_lite

PNG_SAMPLE_A = b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR-watch-png-alpha"
PNG_SAMPLE_B = b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR-watch-png-beta"


class _FakePipeWatcherProc:
    """Fake wl-paste --watch process backed by a real OS pipe for selector testing."""

    def __init__(self) -> None:
        r_fd, w_fd = os.pipe()
        self._w_fd: int | None = w_fd
        self.stdout = os.fdopen(r_fd, "rb", buffering=0)
        self.pid = -1
        self.returncode: int | None = None
        self.terminated = False
        self.killed = False
        self.wait_called = False
        self._lock = threading.Lock()

    def emit_change(self, payload: bytes = b"changed\n") -> None:
        with self._lock:
            if self._w_fd is not None:
                os.write(self._w_fd, payload)

    def simulate_exit(self, returncode: int = 1) -> None:
        with self._lock:
            self.returncode = returncode
            if self._w_fd is not None:
                try:
                    os.close(self._w_fd)
                except OSError:
                    pass
                self._w_fd = None

    def poll(self) -> int | None:
        with self._lock:
            return self.returncode

    def terminate(self) -> None:
        self.terminated = True
        self.simulate_exit(0)

    def kill(self) -> None:
        self.killed = True
        self.simulate_exit(-9)

    def wait(self, timeout: float | None = None) -> int:
        self.wait_called = True
        with self._lock:
            if self.returncode is None:
                self.returncode = 0
            return self.returncode


def _wait_until(predicate: Any, timeout: float = 2.0) -> bool:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if predicate():
            return True
        time.sleep(0.01)
    return bool(predicate())


class ClipboardWatcherTests(unittest.TestCase):
    def setUp(self) -> None:
        guest_launcher._LAUNCHER_SHUTDOWN_EVENT.set()
        guest_launcher._stop_clipboard_watcher(timeout=1.0)
        guest_launcher._LAUNCHER_SHUTDOWN_EVENT.clear()
        guest_launcher._invalidate_clipboard_cache()

    def tearDown(self) -> None:
        guest_launcher._LAUNCHER_SHUTDOWN_EVENT.set()
        guest_launcher._stop_clipboard_watcher(timeout=1.0)
        guest_launcher._LAUNCHER_SHUTDOWN_EVENT.clear()
        guest_launcher._invalidate_clipboard_cache()

    def test_steady_state_watcher_serves_head_get_and_304_with_zero_spawns(
        self,
    ) -> None:
        test_token = "watch-steady-token-" + "a" * 24
        state: dict[str, Any] = {
            "types_rc": 0,
            "types_raw": b"text/plain;charset=utf-8\n",
            "text_rc": 0,
            "text_raw": b"hello from watcher",
            "png_rc": 0,
            "png_raw": PNG_SAMPLE_A,
        }
        watch_proc = _FakePipeWatcherProc()
        paste_calls: list[list[str]] = []
        paste_lock = threading.Lock()

        def _fake_popen(cmd: list[str], **kwargs: object) -> Any:
            if len(cmd) >= 2 and cmd[0] == "wl-paste" and cmd[1] == "--watch":
                return watch_proc
            with paste_lock:
                paste_calls.append(list(cmd))
            proc = mock.MagicMock()
            if cmd == ["wl-paste", "--list-types"]:
                proc.stdout = io.BytesIO(state["types_raw"])
                proc.returncode = state["types_rc"]
                proc.wait.return_value = state["types_rc"]
            elif cmd == ["wl-paste", "--no-newline", "--type", "image/png"]:
                proc.stdout = io.BytesIO(state["png_raw"])
                proc.returncode = state["png_rc"]
                proc.wait.return_value = state["png_rc"]
            elif cmd == ["wl-paste", "--no-newline"]:
                proc.stdout = io.BytesIO(state["text_raw"])
                proc.returncode = state["text_rc"]
                proc.wait.return_value = state["text_rc"]
            else:
                proc.stdout = io.BytesIO(b"")
                proc.returncode = 1
                proc.wait.return_value = 1
            proc.poll.return_value = proc.returncode
            return proc

        server = guest_launcher.ThreadingHTTPServer(
            ("127.0.0.1", 0), guest_launcher.Handler
        )
        port = server.server_address[1]
        t_srv = threading.Thread(target=server.serve_forever, daemon=True)
        t_srv.start()

        try:
            with (
                mock.patch.object(http_lite, "_LAUNCHER_TOKEN", test_token),
                mock.patch.object(guest_launcher, "_LAUNCHER_TOKEN", test_token),
                mock.patch.object(clipboard_watcher, "_CLIPBOARD_CACHE_TTL_SEC", 0.01),
                mock.patch.object(subprocess, "Popen", side_effect=_fake_popen),
            ):
                clipboard_watcher.start_clipboard_watcher(
                    gui_env=guest_launcher._gui_env,
                    read_uncached=guest_launcher._read_clipboard_snapshot_uncached,
                    shutdown_event=guest_launcher._LAUNCHER_SHUTDOWN_EVENT,
                    startup_grace_sec=0.01,
                    poll_interval_sec=0.02,
                )
                self.assertTrue(
                    _wait_until(guest_launcher._is_clipboard_watcher_healthy)
                )

                # Wait past the short 0.01s TTL to prove watcher mode does not expire cache
                time.sleep(0.03)
                with paste_lock:
                    paste_calls.clear()

                text_sha = hashlib.sha256(b"hello from watcher").hexdigest()
                text_etag = f'"text/plain:{text_sha}"'

                # 1. Steady-state HEAD, GET, and If-None-Match 304 for plain text -> 0 spawns
                conn = http.client.HTTPConnection("127.0.0.1", port, timeout=3.0)
                conn.request(
                    "HEAD",
                    "/clipboard",
                    headers={
                        "X-Hi0-Launcher-Token": test_token,
                        "Accept": "image/png, application/json",
                    },
                )
                resp = conn.getresponse()
                self.assertEqual(resp.status, 200)
                self.assertEqual(resp.read(), b"")
                self.assertEqual(resp.getheader("ETag"), text_etag)
                self.assertEqual(resp.getheader("X-Hi0-Clipboard-Sha256"), text_sha)
                self.assertEqual(resp.getheader("Cache-Control"), "no-store")
                conn.close()

                conn = http.client.HTTPConnection("127.0.0.1", port, timeout=3.0)
                conn.request(
                    "GET",
                    "/clipboard",
                    headers={
                        "X-Hi0-Launcher-Token": test_token,
                        "Accept": "image/png, application/json",
                    },
                )
                resp = conn.getresponse()
                body = json.loads(resp.read().decode("utf-8"))
                self.assertEqual(resp.status, 200)
                self.assertEqual(body, {"ok": True, "text": "hello from watcher"})
                self.assertEqual(resp.getheader("ETag"), text_etag)
                conn.close()

                conn = http.client.HTTPConnection("127.0.0.1", port, timeout=3.0)
                conn.request(
                    "GET",
                    "/clipboard",
                    headers={
                        "X-Hi0-Launcher-Token": test_token,
                        "Accept": "image/png, application/json",
                        "If-None-Match": text_etag,
                    },
                )
                resp = conn.getresponse()
                self.assertEqual(resp.status, 304)
                self.assertEqual(resp.read(), b"")
                self.assertEqual(resp.getheader("ETag"), text_etag)
                self.assertEqual(resp.getheader("X-Hi0-Clipboard-Sha256"), text_sha)
                conn.close()

                with paste_lock:
                    self.assertEqual(paste_calls, [])

                # 2. Selection change to image/png -> watcher updates cache, HTTP reads spawn 0
                png_sha = hashlib.sha256(PNG_SAMPLE_A).hexdigest()
                png_etag = f'"image/png:{png_sha}"'
                state["types_raw"] = b"image/png\n"
                watch_proc.emit_change()
                self.assertTrue(
                    _wait_until(
                        lambda: (
                            clipboard_watcher._CLIPBOARD_CACHE is not None
                            and clipboard_watcher._CLIPBOARD_CACHE[1].etag == png_etag
                        )
                    )
                )
                with paste_lock:
                    paste_calls.clear()

                conn = http.client.HTTPConnection("127.0.0.1", port, timeout=3.0)
                conn.request(
                    "GET",
                    "/clipboard",
                    headers={
                        "X-Hi0-Launcher-Token": test_token,
                        "Accept": "image/png, application/json",
                    },
                )
                resp = conn.getresponse()
                self.assertEqual(resp.status, 200)
                self.assertEqual(resp.getheader("Content-Type"), "image/png")
                self.assertEqual(resp.getheader("ETag"), png_etag)
                self.assertEqual(resp.read(), PNG_SAMPLE_A)
                conn.close()

                conn = http.client.HTTPConnection("127.0.0.1", port, timeout=3.0)
                conn.request(
                    "GET",
                    "/clipboard",
                    headers={
                        "X-Hi0-Launcher-Token": test_token,
                        "Accept": "image/png, application/json",
                        "If-None-Match": png_etag,
                    },
                )
                resp = conn.getresponse()
                self.assertEqual(resp.status, 304)
                self.assertEqual(resp.read(), b"")
                conn.close()

                with paste_lock:
                    self.assertEqual(paste_calls, [])

                # 3. Selection change to non-PNG non-text (image/jpeg) -> watcher only runs --list-types
                state["types_rc"] = 0
                state["types_raw"] = b"image/jpeg\n"
                watch_proc.emit_change()
                self.assertTrue(
                    _wait_until(
                        lambda: (
                            clipboard_watcher._CLIPBOARD_CACHE is not None
                            and clipboard_watcher._CLIPBOARD_CACHE[1].kind == "text"
                            and clipboard_watcher._CLIPBOARD_CACHE[1].etag is None
                        )
                    )
                )
                with paste_lock:
                    self.assertEqual(paste_calls, [["wl-paste", "--list-types"]])
                    paste_calls.clear()

                conn = http.client.HTTPConnection("127.0.0.1", port, timeout=3.0)
                conn.request(
                    "GET",
                    "/clipboard",
                    headers={
                        "X-Hi0-Launcher-Token": test_token,
                        "Accept": "image/png, application/json",
                    },
                )
                resp = conn.getresponse()
                self.assertEqual(resp.status, 200)
                self.assertEqual(
                    json.loads(resp.read().decode("utf-8")), {"ok": True, "text": ""}
                )
                conn.close()
                with paste_lock:
                    self.assertEqual(paste_calls, [])
        finally:
            guest_launcher._LAUNCHER_SHUTDOWN_EVENT.set()
            guest_launcher._stop_clipboard_watcher(timeout=1.0)
            server.shutdown()
            server.server_close()

    def test_fallback_mime_short_circuit_spawns_at_most_one_wl_paste(self) -> None:
        self.assertFalse(guest_launcher._is_clipboard_watcher_healthy())
        cases = [
            ("empty", 1, b""),
            ("image_jpeg", 0, b"image/jpeg\n"),
            ("octet_stream", 0, b"application/octet-stream\n"),
        ]
        for label, types_rc, types_raw in cases:
            with self.subTest(case=label):
                guest_launcher._invalidate_clipboard_cache()
                calls: list[list[str]] = []

                def _fake_popen(
                    cmd: list[str],
                    *,
                    _types_rc: int = types_rc,
                    _types_raw: bytes = types_raw,
                    _calls: list[list[str]] = calls,
                    **kwargs: object,
                ) -> mock.MagicMock:
                    _calls.append(list(cmd))
                    proc = mock.MagicMock()
                    if cmd == ["wl-paste", "--list-types"]:
                        proc.stdout = io.BytesIO(_types_raw)
                        proc.returncode = _types_rc
                        proc.wait.return_value = _types_rc
                    else:
                        proc.stdout = io.BytesIO(b"should-not-run")
                        proc.returncode = 0
                        proc.wait.return_value = 0
                    proc.poll.return_value = proc.returncode
                    return proc

                with mock.patch.object(subprocess, "Popen", side_effect=_fake_popen):
                    snap = guest_launcher._get_cached_clipboard_snapshot(
                        accept_image=True
                    )
                self.assertEqual(calls, [["wl-paste", "--list-types"]])
                self.assertEqual(snap.kind, "text")
                self.assertEqual(
                    json.loads(snap.body.decode("utf-8")), {"ok": True, "text": ""}
                )
                self.assertIsNone(snap.sha256)
                self.assertIsNone(snap.etag)

    def test_post_clipboard_primes_cache_and_prevents_stale_reads(self) -> None:
        test_token = "watch-post-token-" + "b" * 24
        watch_proc = _FakePipeWatcherProc()
        paste_calls: list[list[str]] = []
        paste_lock = threading.Lock()
        block_watcher_read = threading.Event()
        watcher_read_started = threading.Event()
        release_watcher_read = threading.Event()

        def _fake_run(
            cmd: list[str], **kwargs: object
        ) -> subprocess.CompletedProcess[bytes]:
            if cmd == ["wl-copy", "--clear"]:
                return subprocess.CompletedProcess(cmd, 0, stdout=b"", stderr=b"")
            return subprocess.CompletedProcess(cmd, 1, stdout=b"", stderr=b"")

        def _fake_popen(cmd: list[str], **kwargs: object) -> Any:
            if len(cmd) >= 2 and cmd[0] == "wl-paste" and cmd[1] == "--watch":
                return watch_proc
            if cmd and cmd[0] == "wl-paste":
                with paste_lock:
                    paste_calls.append(list(cmd))
                if block_watcher_read.is_set() and cmd == ["wl-paste", "--list-types"]:
                    watcher_read_started.set()
                    release_watcher_read.wait(timeout=2.0)
                proc = mock.MagicMock()
                if cmd == ["wl-paste", "--list-types"]:
                    proc.stdout = io.BytesIO(b"text/plain\n")
                else:
                    proc.stdout = io.BytesIO(b"stale-old-text")
                proc.returncode = 0
                proc.poll.return_value = 0
                proc.wait.return_value = 0
                return proc

            # wl-copy
            proc = mock.MagicMock()
            proc.poll.return_value = None
            proc.stdin = mock.MagicMock()
            return proc

        server = guest_launcher.ThreadingHTTPServer(
            ("127.0.0.1", 0), guest_launcher.Handler
        )
        port = server.server_address[1]
        t_srv = threading.Thread(target=server.serve_forever, daemon=True)
        t_srv.start()

        try:
            with (
                mock.patch.object(http_lite, "_LAUNCHER_TOKEN", test_token),
                mock.patch.object(guest_launcher, "_LAUNCHER_TOKEN", test_token),
                mock.patch.object(subprocess, "run", side_effect=_fake_run),
                mock.patch.object(subprocess, "Popen", side_effect=_fake_popen),
            ):
                clipboard_watcher.start_clipboard_watcher(
                    gui_env=guest_launcher._gui_env,
                    read_uncached=guest_launcher._read_clipboard_snapshot_uncached,
                    shutdown_event=guest_launcher._LAUNCHER_SHUTDOWN_EVENT,
                    startup_grace_sec=0.01,
                    poll_interval_sec=0.02,
                )
                self.assertTrue(
                    _wait_until(guest_launcher._is_clipboard_watcher_healthy)
                )

                # Start a slow watcher capture of stale text, then race a POST /clipboard
                block_watcher_read.set()
                watch_proc.emit_change()
                self.assertTrue(watcher_read_started.wait(timeout=2.0))

                with paste_lock:
                    paste_calls.clear()

                # POST new text while stale watcher read is in flight
                conn = http.client.HTTPConnection("127.0.0.1", port, timeout=3.0)
                conn.request(
                    "POST",
                    "/clipboard",
                    body=json.dumps({"text": "fresh-host-text"}).encode("utf-8"),
                    headers={
                        "X-Hi0-Launcher-Token": test_token,
                        "Content-Type": "application/json",
                    },
                )
                resp = conn.getresponse()
                self.assertEqual(resp.status, 200)
                resp.read()
                conn.close()

                # Release stale watcher read — generation check must discard it
                block_watcher_read.clear()
                release_watcher_read.set()
                time.sleep(0.05)

                # Follow-up GET immediately returns fresh text with 0 wl-paste spawns
                with paste_lock:
                    paste_calls.clear()
                conn = http.client.HTTPConnection("127.0.0.1", port, timeout=3.0)
                conn.request(
                    "GET",
                    "/clipboard",
                    headers={
                        "X-Hi0-Launcher-Token": test_token,
                        "Accept": "image/png, application/json",
                    },
                )
                resp = conn.getresponse()
                self.assertEqual(resp.status, 200)
                self.assertEqual(
                    json.loads(resp.read().decode("utf-8")),
                    {"ok": True, "text": "fresh-host-text"},
                )
                conn.close()
                with paste_lock:
                    self.assertEqual(paste_calls, [])

                # POST image/png immediately primes PNG snapshot
                conn = http.client.HTTPConnection("127.0.0.1", port, timeout=3.0)
                conn.request(
                    "POST",
                    "/clipboard",
                    body=PNG_SAMPLE_B,
                    headers={
                        "X-Hi0-Launcher-Token": test_token,
                        "Content-Type": "image/png",
                    },
                )
                resp = conn.getresponse()
                self.assertEqual(resp.status, 200)
                resp.read()
                conn.close()

                conn = http.client.HTTPConnection("127.0.0.1", port, timeout=3.0)
                conn.request(
                    "GET",
                    "/clipboard",
                    headers={
                        "X-Hi0-Launcher-Token": test_token,
                        "Accept": "image/png, application/json",
                    },
                )
                resp = conn.getresponse()
                self.assertEqual(resp.status, 200)
                self.assertEqual(resp.getheader("Content-Type"), "image/png")
                self.assertEqual(resp.read(), PNG_SAMPLE_B)
                conn.close()

                # POST empty text clears cache immediately
                conn = http.client.HTTPConnection("127.0.0.1", port, timeout=3.0)
                conn.request(
                    "POST",
                    "/clipboard",
                    body=json.dumps({"text": ""}).encode("utf-8"),
                    headers={
                        "X-Hi0-Launcher-Token": test_token,
                        "Content-Type": "application/json",
                    },
                )
                resp = conn.getresponse()
                self.assertEqual(resp.status, 200)
                resp.read()
                conn.close()

                conn = http.client.HTTPConnection("127.0.0.1", port, timeout=3.0)
                conn.request(
                    "GET",
                    "/clipboard",
                    headers={
                        "X-Hi0-Launcher-Token": test_token,
                        "Accept": "image/png, application/json",
                    },
                )
                resp = conn.getresponse()
                self.assertEqual(resp.status, 200)
                self.assertEqual(
                    json.loads(resp.read().decode("utf-8")), {"ok": True, "text": ""}
                )
                self.assertIsNone(resp.getheader("ETag"))
                conn.close()
                with paste_lock:
                    self.assertEqual(paste_calls, [])
        finally:
            release_watcher_read.set()
            guest_launcher._LAUNCHER_SHUTDOWN_EVENT.set()
            guest_launcher._stop_clipboard_watcher(timeout=1.0)
            server.shutdown()
            server.server_close()

    def test_watcher_exit_falls_back_restarts_and_reaps_on_shutdown(self) -> None:
        watch_procs: list[_FakePipeWatcherProc] = []
        watch_lock = threading.Lock()
        clipboard_state: dict[str, Any] = {
            "types_rc": 0,
            "types_raw": b"text/plain\n",
            "text": b"v1",
        }

        def _fake_popen(cmd: list[str], **kwargs: object) -> Any:
            if len(cmd) >= 2 and cmd[0] == "wl-paste" and cmd[1] == "--watch":
                wp = _FakePipeWatcherProc()
                with watch_lock:
                    watch_procs.append(wp)
                return wp
            proc = mock.MagicMock()
            if cmd == ["wl-paste", "--list-types"]:
                proc.stdout = io.BytesIO(clipboard_state["types_raw"])
                proc.returncode = clipboard_state["types_rc"]
                proc.wait.return_value = clipboard_state["types_rc"]
            else:
                proc.stdout = io.BytesIO(clipboard_state["text"])
                proc.returncode = 0
                proc.wait.return_value = 0
            proc.poll.return_value = proc.returncode
            return proc

        with mock.patch.object(subprocess, "Popen", side_effect=_fake_popen):
            clipboard_watcher.start_clipboard_watcher(
                gui_env=guest_launcher._gui_env,
                read_uncached=guest_launcher._read_clipboard_snapshot_uncached,
                shutdown_event=guest_launcher._LAUNCHER_SHUTDOWN_EVENT,
                initial_backoff_sec=0.05,
                max_backoff_sec=0.1,
                startup_grace_sec=0.01,
                poll_interval_sec=0.02,
            )
            self.assertTrue(_wait_until(guest_launcher._is_clipboard_watcher_healthy))
            self.assertEqual(len(watch_procs), 1)
            first_proc = watch_procs[0]

            # Simulate unexpected compositor/watcher exit
            clipboard_state["text"] = b"v2-after-restart"
            first_proc.simulate_exit(1)

            # Watcher marks unhealthy and invalidates stale cache, then restarts
            self.assertTrue(
                _wait_until(lambda: len(watch_procs) >= 2),
                "expected watcher supervisor to restart wl-paste --watch",
            )
            self.assertTrue(first_proc.wait_called)
            self.assertTrue(_wait_until(guest_launcher._is_clipboard_watcher_healthy))

            snap = guest_launcher._get_cached_clipboard_snapshot(accept_image=True)
            self.assertEqual(
                json.loads(snap.body.decode("utf-8")),
                {"ok": True, "text": "v2-after-restart"},
            )

            second_proc = watch_procs[-1]
            # Shutdown cleanly terminates and reaps the active watcher child
            guest_launcher.shutdown_launcher_children(grace_sec=0.2)
            self.assertFalse(guest_launcher._is_clipboard_watcher_healthy())
            self.assertTrue(second_proc.terminated)
            self.assertTrue(second_proc.wait_called)

    def test_accept_image_false_does_not_clobber_healthy_watcher_png(self) -> None:
        watch_proc = _FakePipeWatcherProc()
        paste_calls: list[list[str]] = []

        def _fake_popen(cmd: list[str], **kwargs: object) -> Any:
            if len(cmd) >= 2 and cmd[0] == "wl-paste" and cmd[1] == "--watch":
                return watch_proc
            paste_calls.append(list(cmd))
            proc = mock.MagicMock()
            if cmd == ["wl-paste", "--list-types"]:
                proc.stdout = io.BytesIO(b"image/png\ntext/plain\n")
            elif cmd == ["wl-paste", "--no-newline", "--type", "image/png"]:
                proc.stdout = io.BytesIO(PNG_SAMPLE_A)
            else:
                proc.stdout = io.BytesIO(b"fallback text")
            proc.returncode = 0
            proc.poll.return_value = 0
            proc.wait.return_value = 0
            return proc

        with mock.patch.object(subprocess, "Popen", side_effect=_fake_popen):
            clipboard_watcher.start_clipboard_watcher(
                gui_env=guest_launcher._gui_env,
                read_uncached=guest_launcher._read_clipboard_snapshot_uncached,
                shutdown_event=guest_launcher._LAUNCHER_SHUTDOWN_EVENT,
                startup_grace_sec=0.01,
                poll_interval_sec=0.02,
            )
            self.assertTrue(_wait_until(guest_launcher._is_clipboard_watcher_healthy))
            paste_calls.clear()

            # Legacy text-only read runs wl-paste --no-newline once
            text_snap = guest_launcher._get_cached_clipboard_snapshot(
                accept_image=False
            )
            self.assertEqual(
                json.loads(text_snap.body.decode("utf-8")),
                {"ok": True, "text": "fallback text"},
            )
            self.assertEqual(paste_calls, [["wl-paste", "--no-newline"]])
            paste_calls.clear()

            # Next image-accepting read still hits watcher's PNG snapshot with 0 spawns
            img_snap = guest_launcher._get_cached_clipboard_snapshot(accept_image=True)
            self.assertEqual(img_snap.kind, "image")
            self.assertEqual(img_snap.body, PNG_SAMPLE_A)
            self.assertEqual(paste_calls, [])


if __name__ == "__main__":
    unittest.main()
