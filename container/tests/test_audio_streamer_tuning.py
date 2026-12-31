import base64
import ctypes
import os
import socket
import sys
import threading
import unittest
from types import TracebackType
from typing import Self
from unittest import mock

CONTAINER_DIR = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
if CONTAINER_DIR not in sys.path:
    sys.path.insert(0, CONTAINER_DIR)

from hi0_guest import audio_streamer


def _make_fake_opus_lib(
    ctl_side_effect: object | None = None,
) -> tuple[object, list[tuple[int, int, int]]]:
    ctl_calls: list[tuple[int, int, int]] = []

    def _ctl(state: int, request: int, value: ctypes.c_int32) -> int:
        ctl_calls.append((state, request, int(value.value)))
        if callable(ctl_side_effect):
            return int(ctl_side_effect(state, request, int(value.value)))
        return 0

    class _FakeLib:
        def __init__(self) -> None:
            self.opus_encoder_create = mock.Mock(return_value=0x1234)
            self.opus_encoder_destroy = mock.Mock()
            self.opus_encoder_ctl = mock.Mock(side_effect=_ctl)
            self.opus_encode = mock.Mock(return_value=0)

    return _FakeLib(), ctl_calls


def _ws_handshake_bytes(host: str = "127.0.0.1:48082") -> bytes:
    key = base64.b64encode(b"0123456789abcdef").decode("ascii")
    return (
        "GET /ws HTTP/1.1\r\n"
        f"Host: {host}\r\n"
        "Upgrade: websocket\r\n"
        "Connection: Upgrade\r\n"
        f"Sec-WebSocket-Key: {key}\r\n"
        "Sec-WebSocket-Version: 13\r\n\r\n"
    ).encode("ascii")


class AudioStreamerTuningTests(unittest.TestCase):
    def test_accepted_tcp_socket_enables_tcp_nodelay(self) -> None:
        accepted_nodelay: list[int] = []
        client_registered = threading.Event()
        orig_add_client = audio_streamer.DesktopAudioStreamer._add_client

        def _capture_client(
            self_streamer: audio_streamer.DesktopAudioStreamer,
            client: audio_streamer._WsClient,
        ) -> None:
            accepted_nodelay.append(
                client.sock.getsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY)
            )
            client_registered.set()
            orig_add_client(self_streamer, client)

        with (
            mock.patch.object(
                audio_streamer, "ensure_default_virtual_sink", return_value=False
            ),
            mock.patch.object(
                audio_streamer.DesktopAudioStreamer,
                "_add_client",
                _capture_client,
            ),
        ):
            streamer = audio_streamer.DesktopAudioStreamer(
                host="127.0.0.1",
                port=0,
                sink_setup_max_wait_sec=0.0,
            )
            accept_thread = streamer.start_background()
            sock: socket.socket | None = None
            try:
                sock = socket.create_connection(
                    ("127.0.0.1", streamer.bound_port), timeout=3.0
                )
                sock.sendall(_ws_handshake_bytes(f"127.0.0.1:{streamer.bound_port}"))
                self.assertTrue(client_registered.wait(timeout=3.0))
                self.assertEqual(len(accepted_nodelay), 1)
                self.assertNotEqual(accepted_nodelay[0], 0)
            finally:
                if sock is not None:
                    sock.close()
                streamer.request_shutdown()
                accept_thread.join(timeout=2.0)

    def test_handle_client_skips_tcp_nodelay_for_af_unix_and_suppresses_oserror(
        self,
    ) -> None:
        streamer = audio_streamer.DesktopAudioStreamer(
            host="127.0.0.1",
            port=0,
            sink_setup_max_wait_sec=0.0,
        )

        # AF_UNIX socket must not fail trying to set TCP_NODELAY
        s1, s2 = socket.socketpair(socket.AF_UNIX, socket.SOCK_STREAM)
        try:
            s2.close()
            streamer._handle_client(s1)
        finally:
            s1.close()

        # TCP socket whose setsockopt raises OSError must be handled cleanly
        fake_sock = mock.Mock(spec=socket.socket)
        fake_sock.family = socket.AF_INET
        fake_sock.setsockopt.side_effect = OSError("not supported")
        fake_sock.recv.return_value = b""
        streamer._handle_client(fake_sock)
        fake_sock.setsockopt.assert_called_once_with(
            socket.IPPROTO_TCP, socket.TCP_NODELAY, 1
        )
        fake_sock.settimeout.assert_called_once_with(5.0)
        fake_sock.close.assert_called_once()

    def test_libopus_encoder_sets_default_complexity_clamps_and_suppresses_ctl_errors(
        self,
    ) -> None:
        self.assertEqual(audio_streamer.OPUS_SET_COMPLEXITY_REQUEST, 4010)
        self.assertEqual(audio_streamer.DEFAULT_OPUS_COMPLEXITY, 5)

        # Default complexity is 5
        fake_lib, ctl_calls = _make_fake_opus_lib()
        with mock.patch.object(ctypes, "CDLL", return_value=fake_lib):
            enc = audio_streamer.LibOpusEncoder()
            enc.close()
        self.assertIn(
            (0x1234, audio_streamer.OPUS_SET_COMPLEXITY_REQUEST, 5),
            ctl_calls,
        )

        # Out-of-range values clamp cleanly to 0..10
        for raw_complexity, expected in ((-5, 0), (0, 0), (7, 7), (10, 10), (42, 10)):
            fake_lib, ctl_calls = _make_fake_opus_lib()
            with mock.patch.object(ctypes, "CDLL", return_value=fake_lib):
                enc = audio_streamer.LibOpusEncoder(complexity=raw_complexity)
                enc.close()
            self.assertIn(
                (0x1234, audio_streamer.OPUS_SET_COMPLEXITY_REQUEST, expected),
                ctl_calls,
            )

        # Failed opus_encoder_ctl on complexity is suppressed without breaking startup
        def _fail_on_complexity(_state: int, request: int, _value: int) -> int:
            if request == audio_streamer.OPUS_SET_COMPLEXITY_REQUEST:
                raise OSError("unsupported ctl")
            return 0

        fake_lib, ctl_calls = _make_fake_opus_lib(ctl_side_effect=_fail_on_complexity)
        with mock.patch.object(ctypes, "CDLL", return_value=fake_lib):
            enc = audio_streamer.LibOpusEncoder(complexity=5)
            try:
                self.assertIsNotNone(enc._state)
            finally:
                enc.close()
        self.assertIn(
            (
                0x1234,
                audio_streamer.OPUS_SET_BITRATE_REQUEST,
                audio_streamer.DEFAULT_BITRATE_BPS,
            ),
            ctl_calls,
        )
        self.assertIn(
            (
                0x1234,
                audio_streamer.OPUS_SET_SIGNAL_REQUEST,
                audio_streamer.OPUS_SIGNAL_MUSIC,
            ),
            ctl_calls,
        )

    def test_default_client_send_queue_size_is_six_and_overrides_still_work(
        self,
    ) -> None:
        self.assertEqual(audio_streamer.DEFAULT_CLIENT_SEND_QUEUE_SIZE, 6)

        default_streamer = audio_streamer.DesktopAudioStreamer()
        self.assertEqual(default_streamer._client_send_queue_size, 6)

        override_a = audio_streamer.DesktopAudioStreamer(client_queue_size=12)
        self.assertEqual(override_a._client_send_queue_size, 12)

        override_b = audio_streamer.DesktopAudioStreamer(client_send_queue_size=9)
        self.assertEqual(override_b._client_send_queue_size, 9)

        fake_sock = mock.Mock(spec=socket.socket)
        ws_client = audio_streamer._WsClient(fake_sock)
        self.assertEqual(ws_client._max_queue_size, 6)

    def test_ws_client_writer_loop_resets_consecutive_drops_under_queue_cond(
        self,
    ) -> None:
        sent_event = threading.Event()
        reset_lock_held: list[bool] = []

        class _RecordingSock:
            def sendall(self, _data: bytes) -> None:
                sent_event.set()

            def shutdown(self, _how: int) -> None:
                return None

            def close(self) -> None:
                return None

        class _TrackingCondition:
            def __init__(self) -> None:
                self._cond = threading.Condition()
                self._owner: int | None = None

            def __enter__(self) -> Self:
                self._cond.__enter__()
                self._owner = threading.get_ident()
                return self

            def __exit__(
                self,
                exc_type: type[BaseException] | None,
                exc_val: BaseException | None,
                exc_tb: TracebackType | None,
            ) -> None:
                self._owner = None
                self._cond.__exit__(exc_type, exc_val, exc_tb)

            def wait(self, timeout: float | None = None) -> bool:
                self._owner = None
                try:
                    return self._cond.wait(timeout=timeout)
                finally:
                    self._owner = threading.get_ident()

            def notify(self) -> None:
                self._cond.notify()

            def notify_all(self) -> None:
                self._cond.notify_all()

            @property
            def held_by_current_thread(self) -> bool:
                return self._owner == threading.get_ident()

        class _ObservedWsClient(audio_streamer._WsClient):
            def __init__(self, sock: socket.socket) -> None:
                super().__init__(sock, max_queue_size=2, max_consecutive_drops=5)
                self._tracking_cond = _TrackingCondition()
                self._queue_cond = self._tracking_cond  # type: ignore[assignment]

            def __setattr__(self, name: str, value: object) -> None:
                if (
                    name == "_consecutive_drops"
                    and value == 0
                    and hasattr(self, "_tracking_cond")
                ):
                    reset_lock_held.append(self._tracking_cond.held_by_current_thread)
                super().__setattr__(name, value)

        client = _ObservedWsClient(_RecordingSock())  # type: ignore[arg-type]
        try:
            # Fill queue past max_queue_size=2 before starting writer to increment _consecutive_drops
            self.assertTrue(client.enqueue(b"frame-1"))
            self.assertTrue(client.enqueue(b"frame-2"))
            self.assertTrue(client.enqueue(b"frame-3"))
            self.assertEqual(client._consecutive_drops, 1)

            client.start()
            self.assertTrue(sent_event.wait(timeout=2.0))
            deadline = threading.Event()
            for _ in range(50):
                with client._queue_cond:
                    if client._consecutive_drops == 0 and not client._queue:
                        break
                deadline.wait(0.02)

            self.assertEqual(client._consecutive_drops, 0)
            self.assertGreaterEqual(len(reset_lock_held), 1)
            self.assertTrue(all(reset_lock_held))
        finally:
            client.close()
            if client._writer_thread is not None:
                client._writer_thread.join(timeout=2.0)


if __name__ == "__main__":
    unittest.main()
