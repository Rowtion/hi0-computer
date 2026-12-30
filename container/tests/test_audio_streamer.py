import base64
import ctypes
import io
import json
import os
import selectors
import socket
import struct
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

import guest_launcher
from hi0_guest import audio_streamer, dev_ports, session_supervisor


class _FakeEncoder:
    def __init__(self) -> None:
        self.encoded_frames = 0
        self.closed = False

    def encode(self, pcm: bytes, frame_size: int) -> bytes:
        self.encoded_frames += 1
        return f"opus-{self.encoded_frames}-{frame_size}-{len(pcm)}".encode("ascii")

    def close(self) -> None:
        self.closed = True


class _FakeCapture:
    def __init__(
        self,
        *,
        frame_bytes: int,
        active_flag: threading.Event,
        closed_flag: threading.Event,
    ) -> None:
        self._frame_bytes = frame_bytes
        self._active_flag = active_flag
        self._closed_flag = closed_flag
        self._stop = threading.Event()
        self._active_flag.set()

    def read(self, size: int) -> bytes:
        if self._stop.is_set():
            return b""
        time.sleep(0.015)
        if self._stop.is_set():
            return b""
        # Non-silent PCM pattern
        return b"\x01\x02" * (size // 2)

    def close(self) -> None:
        self._stop.set()
        self._closed_flag.set()


def _ws_connect(port: int) -> tuple[socket.socket, bytearray]:
    sock = socket.create_connection(("127.0.0.1", port), timeout=3.0)
    key = base64.b64encode(b"0123456789abcdef").decode("ascii")
    req = (
        "GET /ws HTTP/1.1\r\n"
        f"Host: 127.0.0.1:{port}\r\n"
        "Upgrade: websocket\r\n"
        "Connection: Upgrade\r\n"
        f"Sec-WebSocket-Key: {key}\r\n"
        "Sec-WebSocket-Version: 13\r\n\r\n"
    ).encode("ascii")
    sock.sendall(req)
    resp = b""
    while b"\r\n\r\n" not in resp:
        chunk = sock.recv(4096)
        if not chunk:
            raise AssertionError("Unexpected EOF during WS handshake")
        resp += chunk
    header_part, leftover = resp.split(b"\r\n\r\n", 1)
    if b"101 Switching Protocols" not in header_part:
        raise AssertionError(f"Expected 101 response, got: {header_part!r}")
    return sock, bytearray(leftover)


def _recv_exact(sock: socket.socket, buf: bytearray, count: int) -> bytes:
    while len(buf) < count:
        chunk = sock.recv(max(4096, count - len(buf)))
        if not chunk:
            raise EOFError("EOF reading WS bytes")
        buf.extend(chunk)
    out = bytes(buf[:count])
    del buf[:count]
    return out


def _ws_read_frame(sock: socket.socket, buf: bytearray) -> tuple[int, bytes]:
    hdr = _recv_exact(sock, buf, 2)
    opcode = hdr[0] & 0x0F
    length = hdr[1] & 0x7F
    if length == 126:
        length = struct.unpack("!H", _recv_exact(sock, buf, 2))[0]
    elif length == 127:
        length = struct.unpack("!Q", _recv_exact(sock, buf, 8))[0]
    return opcode, _recv_exact(sock, buf, length)


class AudioStreamerTests(unittest.TestCase):
    def test_pack_unpack_audio_frame_roundtrip(self) -> None:
        raw = audio_streamer.pack_audio_frame(
            b"\xaa\xbb\xcc",
            seq=42,
            timestamp_ms=123456,
            channel=audio_streamer.CHANNEL_DESKTOP,
            codec=audio_streamer.CODEC_OPUS,
            flags=audio_streamer.FLAG_SILENCE,
        )
        version, channel, codec, flags, seq, ts_ms, payload = (
            audio_streamer.unpack_audio_frame(raw)
        )
        self.assertEqual(version, audio_streamer.FRAME_VERSION)
        self.assertEqual(channel, audio_streamer.CHANNEL_DESKTOP)
        self.assertEqual(codec, audio_streamer.CODEC_OPUS)
        self.assertEqual(flags, audio_streamer.FLAG_SILENCE)
        self.assertEqual(seq, 42)
        self.assertEqual(ts_ms, 123456)
        self.assertEqual(payload, b"\xaa\xbb\xcc")

    def test_silence_detection(self) -> None:
        self.assertTrue(audio_streamer.is_pcm_silence(b"\x00" * 3840))
        self.assertFalse(audio_streamer.is_pcm_silence(b"\x00\x20" * 1920))

    def test_silence_detection_fast_path_thresholds_odd_lengths_and_fallback(
        self,
    ) -> None:
        # Empty and single-byte buffers
        self.assertTrue(audio_streamer.is_pcm_silence(b""))
        self.assertTrue(audio_streamer.is_pcm_silence(b"\x7f"))

        # Exact-zero default 3,840-byte frame fast path
        zero_frame = b"\x00" * 3840
        self.assertTrue(audio_streamer.is_pcm_silence(zero_frame))

        # Non-zero quiet frame within default threshold (4)
        quiet_samples = [4 if i % 2 == 0 else -4 for i in range(1920)]
        quiet_frame = struct.pack("<1920h", *quiet_samples)
        self.assertTrue(audio_streamer.is_pcm_silence(quiet_frame))
        self.assertFalse(audio_streamer.is_pcm_silence(quiet_frame, threshold=3))

        # Active frame with early exit on first sample (positive and negative)
        first_pos = struct.pack("<h", 5) + b"\x00" * 3838
        first_neg = struct.pack("<h", -5) + b"\x00" * 3838
        self.assertFalse(audio_streamer.is_pcm_silence(first_pos))
        self.assertFalse(audio_streamer.is_pcm_silence(first_neg))

        # Active sample at a later strided position (sample index 16 -> byte offset 32)
        later_active = b"\x00" * 32 + struct.pack("<h", -12) + b"\x00" * (3840 - 34)
        self.assertFalse(audio_streamer.is_pcm_silence(later_active))

        # Odd-length buffers (trailing odd byte must not fail memoryview.cast("h"))
        self.assertTrue(audio_streamer.is_pcm_silence(struct.pack("<h", 4) + b"\xff"))
        self.assertFalse(audio_streamer.is_pcm_silence(struct.pack("<h", 5) + b"\xff"))
        self.assertFalse(
            audio_streamer.is_pcm_silence(
                b"\x00" * 32 + struct.pack("<h", -6) + b"\xab"
            )
        )

        # Big-endian fallback path produces identical results
        with mock.patch.object(audio_streamer.sys, "byteorder", "big"):
            self.assertTrue(audio_streamer.is_pcm_silence(zero_frame))
            self.assertTrue(audio_streamer.is_pcm_silence(quiet_frame))
            self.assertFalse(audio_streamer.is_pcm_silence(first_pos))
            self.assertFalse(audio_streamer.is_pcm_silence(later_active))
            self.assertTrue(
                audio_streamer.is_pcm_silence(struct.pack("<h", 4) + b"\xff")
            )
            self.assertFalse(
                audio_streamer.is_pcm_silence(struct.pack("<h", -5) + b"\xff")
            )

    def test_viewer_gated_capture_starts_on_connect_and_stops_on_disconnect(
        self,
    ) -> None:
        capture_started = threading.Event()
        capture_closed = threading.Event()
        encoders: list[_FakeEncoder] = []

        def _make_encoder() -> _FakeEncoder:
            enc = _FakeEncoder()
            encoders.append(enc)
            return enc

        def _make_capture() -> _FakeCapture:
            return _FakeCapture(
                frame_bytes=3840,
                active_flag=capture_started,
                closed_flag=capture_closed,
            )

        streamer = audio_streamer.DesktopAudioStreamer(
            host="127.0.0.1",
            port=0,
            encoder_factory=_make_encoder,
            capture_factory=_make_capture,
        )
        accept_thread = streamer.start_background()
        try:
            # No clients yet -> capture must stay idle
            time.sleep(0.1)
            self.assertFalse(streamer.is_capturing)
            self.assertFalse(capture_started.is_set())

            sock, ws_buf = _ws_connect(streamer.bound_port)
            try:
                sock.settimeout(3.0)
                opcode, text_bytes = _ws_read_frame(sock, ws_buf)
                self.assertEqual(opcode, 0x01)
                cfg = json.loads(text_bytes.decode("utf-8"))
                self.assertEqual(cfg["type"], "audio.config")
                self.assertEqual(cfg["channel"], "audio.desktop")
                self.assertEqual(cfg["codec"], "opus")
                self.assertEqual(cfg["sampleRate"], 48000)
                self.assertEqual(cfg["channels"], 2)
                self.assertEqual(cfg["frameDurationMs"], 20)

                self.assertTrue(capture_started.wait(timeout=2.0))
                bin_opcode, bin_payload = _ws_read_frame(sock, ws_buf)
                self.assertEqual(bin_opcode, 0x02)
                version, channel, codec, _flags, seq, _ts_ms, opus_bytes = (
                    audio_streamer.unpack_audio_frame(bin_payload)
                )
                self.assertEqual(version, 1)
                self.assertEqual(channel, audio_streamer.CHANNEL_DESKTOP)
                self.assertEqual(codec, audio_streamer.CODEC_OPUS)
                self.assertGreaterEqual(seq, 1)
                self.assertTrue(opus_bytes.startswith(b"opus-"))
            finally:
                sock.close()

            # Disconnecting the only viewer must stop active capture and close encoder
            self.assertTrue(capture_closed.wait(timeout=3.0))
            deadline = time.monotonic() + 2.0
            while streamer.is_capturing and time.monotonic() < deadline:
                time.sleep(0.02)
            self.assertFalse(streamer.is_capturing)
            self.assertEqual(len(encoders), 1)
            self.assertTrue(encoders[0].closed)
        finally:
            streamer.request_shutdown()
            accept_thread.join(timeout=2.0)

    def test_guest_launcher_gui_env_exports_pipewire_runtime_vars(self) -> None:
        env = guest_launcher._gui_env()
        self.assertEqual(env["PIPEWIRE_RUNTIME_DIR"], guest_launcher.RUNTIME_DIR)
        self.assertEqual(
            env["PULSE_RUNTIME_PATH"], f"{guest_launcher.RUNTIME_DIR}/pulse"
        )
        self.assertEqual(
            env["PULSE_SERVER"], f"unix:{guest_launcher.RUNTIME_DIR}/pulse/native"
        )

    def test_supervisor_starts_audio_daemons_and_degrades_gracefully_if_optional_fails(
        self,
    ) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            wayland_sock = os.path.join(tmpdir, "wayland-0")
            audio_marker = os.path.join(tmpdir, "audio.pids")
            launcher_marker = os.path.join(tmpdir, "launcher.pids")

            wlandr_code = (
                "import signal, socket, time\n"
                f"sock_path = {wayland_sock!r}\n"
                "stop = False\n"
                "signal.signal(signal.SIGTERM, lambda _s, _f: globals().__setitem__('stop', True))\n"
                "srv = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)\n"
                "srv.bind(sock_path)\n"
                "srv.listen(4)\n"
                "srv.settimeout(0.05)\n"
                "try:\n"
                "    while not stop:\n"
                "        try:\n"
                "            c, _ = srv.accept()\n"
                "            c.close()\n"
                "        except TimeoutError:\n"
                "            pass\n"
                "finally:\n"
                "    srv.close()\n"
            )
            sleep_code = (
                "import os, signal, time\n"
                "stop = False\n"
                "signal.signal(signal.SIGTERM, lambda _s, _f: globals().__setitem__('stop', True))\n"
                "with open({path!r}, 'a', encoding='utf-8') as f:\n"
                "    f.write(f'{{os.getpid()}}\\n')\n"
                "while not stop:\n"
                "    time.sleep(0.05)\n"
            )

            sup = session_supervisor.SessionSupervisor(
                wayland_socket=wayland_sock,
                wlandr_cmd=[sys.executable, "-c", wlandr_code],
                guest_launcher_cmd=[
                    sys.executable,
                    "-c",
                    sleep_code.format(path=launcher_marker),
                ],
                pipewire_cmd=[
                    sys.executable,
                    "-c",
                    sleep_code.format(path=audio_marker),
                ],
                wireplumber_cmd=[sys.executable, "-c", "import sys; sys.exit(1)"],
                audio_streamer_cmd=[
                    sys.executable,
                    "-c",
                    sleep_code.format(path=audio_marker),
                ],
                wlandr_log=os.path.join(tmpdir, "wlandr.log"),
                pipewire_log=os.path.join(tmpdir, "pw.log"),
                wireplumber_log=os.path.join(tmpdir, "wp.log"),
                audio_streamer_log=os.path.join(tmpdir, "as.log"),
                wayland_ready_timeout=4.0,
                poll_interval=0.03,
                max_restarts=1,
                initial_backoff=0.05,
                max_backoff=0.1,
                shutdown_timeout=2.0,
            )
            rc_box: list[int] = []
            t = threading.Thread(target=lambda: rc_box.append(sup.run()), daemon=True)
            t.start()
            try:
                deadline = time.monotonic() + 3.0
                while time.monotonic() < deadline:
                    if os.path.exists(audio_marker) and os.path.exists(launcher_marker):
                        with open(audio_marker, encoding="utf-8") as f:
                            lines = [ln.strip() for ln in f if ln.strip()]
                        if len(lines) >= 2:
                            break
                    time.sleep(0.05)
                # Let failing optional wireplumber exceed max_restarts without crashing supervisor
                time.sleep(0.25)
                self.assertTrue(
                    t.is_alive(),
                    "Optional audio daemon failure must not crash supervisor",
                )
            finally:
                sup.request_shutdown()
                t.join(timeout=3.0)
            self.assertEqual(rc_box, [0])

    def test_silence_hangover_stops_encoding_and_resumes_on_sound(self) -> None:
        loud = b"\x01\x02" * 1920
        quiet = b"\x00\x00" * 1920
        script = [loud, loud] + [quiet] * 12 + [loud, loud]
        done_feeding = threading.Event()
        encoders: list[_FakeEncoder] = []

        class _ScriptedCapture:
            def __init__(self) -> None:
                self._idx = 0
                self._stop = threading.Event()

            def read(self, _size: int) -> bytes:
                if self._stop.is_set():
                    return b""
                if self._idx < len(script):
                    chunk = script[self._idx]
                    self._idx += 1
                    time.sleep(0.005)
                    return chunk
                done_feeding.set()
                self._stop.wait(timeout=2.0)
                return b""

            def close(self) -> None:
                self._stop.set()

        def _make_encoder() -> _FakeEncoder:
            enc = _FakeEncoder()
            encoders.append(enc)
            return enc

        streamer = audio_streamer.DesktopAudioStreamer(
            host="127.0.0.1",
            port=0,
            silence_hangover_frames=3,
            encoder_factory=_make_encoder,
            capture_factory=_ScriptedCapture,
        )
        accept_thread = streamer.start_background()
        try:
            sock, ws_buf = _ws_connect(streamer.bound_port)
            try:
                sock.settimeout(3.0)
                opcode, _cfg = _ws_read_frame(sock, ws_buf)
                self.assertEqual(opcode, 0x01)

                # Expect: 2 loud + 3 hangover + 1 silence marker + 2 resumed loud = 8 frames
                received: list[tuple[int, bytes]] = []
                for _ in range(8):
                    op, payload = _ws_read_frame(sock, ws_buf)
                    self.assertEqual(op, 0x02)
                    _v, _ch, _c, flags, _seq, _ts, opus_bytes = (
                        audio_streamer.unpack_audio_frame(payload)
                    )
                    received.append((flags, opus_bytes))

                self.assertTrue(done_feeding.wait(timeout=2.0))
                # Verify no extra frames were sent during sustained silence
                sock.settimeout(0.15)
                with self.assertRaises(TimeoutError):
                    _ws_read_frame(sock, ws_buf)

                self.assertEqual(len(received), 8)
                # First 5 frames: 2 loud + 3 hangover (encoded, flags=0)
                for idx in range(5):
                    self.assertEqual(received[idx][0], 0)
                    self.assertTrue(received[idx][1].startswith(b"opus-"))
                # Frame 5 (6th): silence marker (FLAG_SILENCE, empty payload)
                self.assertEqual(received[5][0], audio_streamer.FLAG_SILENCE)
                self.assertEqual(received[5][1], b"")
                # Frames 6..7: resumed sound (encoded, flags=0)
                for idx in (6, 7):
                    self.assertEqual(received[idx][0], 0)
                    self.assertTrue(received[idx][1].startswith(b"opus-"))

                # Encoder was called 7 times (2 loud + 3 hangover + 2 resumed), skipping 9 silent frames
                self.assertEqual(len(encoders), 1)
                self.assertEqual(encoders[0].encoded_frames, 7)
            finally:
                sock.close()
        finally:
            streamer.request_shutdown()
            accept_thread.join(timeout=2.0)

    def test_stalled_client_cannot_delay_healthy_client(self) -> None:
        capture_started = threading.Event()
        capture_closed = threading.Event()
        unblock_stalled = threading.Event()
        stalled_entered_send = threading.Event()

        class _BlockingSocket:
            def sendall(self, _data: bytes) -> None:
                stalled_entered_send.set()
                unblock_stalled.wait(timeout=2.0)
                raise TimeoutError("stalled client send timeout")

            def shutdown(self, _how: int) -> None:
                unblock_stalled.set()

            def close(self) -> None:
                unblock_stalled.set()

        class _FastCapture(_FakeCapture):
            def read(self, size: int) -> bytes:
                if self._stop.is_set():
                    return b""
                time.sleep(0.005)
                if self._stop.is_set():
                    return b""
                return b"\x01\x02" * (size // 2)

        streamer = audio_streamer.DesktopAudioStreamer(
            host="127.0.0.1",
            port=0,
            client_queue_size=2,
            client_max_consecutive_drops=3,
            encoder_factory=_FakeEncoder,
            capture_factory=lambda: _FastCapture(
                frame_bytes=3840,
                active_flag=capture_started,
                closed_flag=capture_closed,
            ),
        )
        accept_thread = streamer.start_background()
        try:
            # Attach a mock stalled client whose sendall blocks
            stalled_client = audio_streamer._WsClient(
                _BlockingSocket(),  # type: ignore[arg-type]
                max_queue_size=2,
                max_consecutive_drops=3,
                on_close=streamer._remove_client,
            )
            stalled_client.start()
            streamer._add_client(stalled_client)

            # Connect a healthy WebSocket client
            healthy_sock, healthy_buf = _ws_connect(streamer.bound_port)
            try:
                healthy_sock.settimeout(2.0)
                op, _cfg = _ws_read_frame(healthy_sock, healthy_buf)
                self.assertEqual(op, 0x01)
                self.assertTrue(capture_started.wait(timeout=2.0))
                self.assertTrue(stalled_entered_send.wait(timeout=2.0))

                # Healthy client must keep receiving frames without being blocked by stalled_client
                start_t = time.monotonic()
                received_seqs: list[int] = []
                for _ in range(10):
                    bin_op, bin_payload = _ws_read_frame(healthy_sock, healthy_buf)
                    self.assertEqual(bin_op, 0x02)
                    _v, _ch, _c, _flags, seq, _ts, _opus = (
                        audio_streamer.unpack_audio_frame(bin_payload)
                    )
                    received_seqs.append(seq)
                elapsed = time.monotonic() - start_t

                self.assertEqual(len(received_seqs), 10)
                # 10 frames at ~5 ms each should complete well under the 0.5 s socket timeout
                self.assertLess(elapsed, 0.35)
                # Stalled client should have been closed and removed after exceeding drop budget
                self.assertTrue(stalled_client.closed)
                self.assertEqual(streamer.client_count, 1)
            finally:
                unblock_stalled.set()
                healthy_sock.close()
        finally:
            unblock_stalled.set()
            streamer.request_shutdown()
            accept_thread.join(timeout=2.0)

    def test_libopus_encoder_reuses_input_buffer(self) -> None:
        class _FakeLib:
            def __init__(self) -> None:
                self.seen_in_ptrs: list[int] = []
                self.seen_bytes: list[bytes] = []
                self.opus_encoder_create = mock.Mock(return_value=0x1234)
                self.opus_encoder_destroy = mock.Mock()
                self.opus_encoder_ctl = mock.Mock(return_value=0)
                self.opus_encode = mock.Mock(side_effect=self._encode)

            def _encode(
                self,
                _state: int,
                in_buf: ctypes.Array[ctypes.c_char],
                frame_size: int,
                out_buf: ctypes.Array[ctypes.c_ubyte],
                _max_out: int,
            ) -> int:
                self.seen_in_ptrs.append(ctypes.addressof(in_buf))
                self.seen_bytes.append(ctypes.string_at(in_buf, frame_size * 4))
                out_buf[0] = 0xAA
                out_buf[1] = 0xBB
                return 2

        fake_lib = _FakeLib()
        with (
            mock.patch.object(ctypes, "CDLL", return_value=fake_lib),
            mock.patch.object(
                ctypes,
                "create_string_buffer",
                wraps=ctypes.create_string_buffer,
            ) as create_buf_spy,
            mock.patch.object(
                ctypes,
                "string_at",
                wraps=ctypes.string_at,
            ) as string_at_spy,
        ):
            enc = audio_streamer.LibOpusEncoder(sample_rate=48000, channels=2)
            try:
                self.assertEqual(create_buf_spy.call_count, 1)
                pcm_full = b"\x11\x22" * 1920
                pcm_short = b"\x33\x44" * 10
                out1 = enc.encode(pcm_full, 960)
                out2 = enc.encode(pcm_short, 960)
                self.assertEqual(out1, b"\xaa\xbb")
                self.assertEqual(out2, b"\xaa\xbb")
                # No new ctypes input buffer allocations during encode()
                self.assertEqual(create_buf_spy.call_count, 1)
                self.assertEqual(len(set(fake_lib.seen_in_ptrs)), 1)
                # encode() copies output via ctypes.string_at directly
                # (2 calls from _FakeLib._encode + 2 calls from enc.encode)
                self.assertEqual(string_at_spy.call_count, 4)
                # Short PCM was zero-padded in-place
                self.assertEqual(
                    fake_lib.seen_bytes[1],
                    pcm_short + b"\x00" * (3840 - len(pcm_short)),
                )
            finally:
                enc.close()

    def test_libopus_encoder_string_at_exact_bytes_and_empty_output(self) -> None:
        payloads = [b"\x01\x02\x03\xfe\xff", b""]
        call_idx = 0

        class _FakeLib:
            def __init__(self) -> None:
                self.opus_encoder_create = mock.Mock(return_value=0x5678)
                self.opus_encoder_destroy = mock.Mock()
                self.opus_encoder_ctl = mock.Mock(return_value=0)
                self.opus_encode = mock.Mock(side_effect=self._encode)

            def _encode(
                self,
                _state: int,
                _in_buf: ctypes.Array[ctypes.c_char],
                _frame_size: int,
                out_buf: ctypes.Array[ctypes.c_ubyte],
                _max_out: int,
            ) -> int:
                nonlocal call_idx
                data = payloads[call_idx]
                call_idx += 1
                for i, b in enumerate(data):
                    out_buf[i] = b
                return len(data)

        fake_lib = _FakeLib()
        with (
            mock.patch.object(ctypes, "CDLL", return_value=fake_lib),
            mock.patch.object(
                ctypes,
                "string_at",
                wraps=ctypes.string_at,
            ) as string_at_spy,
        ):
            enc = audio_streamer.LibOpusEncoder(sample_rate=48000, channels=2)
            try:
                pcm = b"\x00" * 3840
                self.assertEqual(enc.encode(pcm, 960), b"\x01\x02\x03\xfe\xff")
                self.assertEqual(enc.encode(pcm, 960), b"")
                self.assertEqual(string_at_spy.call_count, 2)
                self.assertEqual(string_at_spy.call_args_list[0].args[1], 5)
                self.assertEqual(string_at_spy.call_args_list[1].args[1], 0)
            finally:
                enc.close()

    def test_pipewire_capture_stream_reuses_selector_and_closes_before_stdout(
        self,
    ) -> None:
        read_fd, write_fd = os.pipe()
        stdout_file = os.fdopen(read_fd, "rb", buffering=0)
        close_order: list[str] = []
        orig_stdout_close = stdout_file.close

        def _tracked_stdout_close() -> None:
            close_order.append("stdout")
            orig_stdout_close()

        stdout_file.close = _tracked_stdout_close  # type: ignore[method-assign]

        fake_proc = mock.Mock()
        fake_proc.poll.return_value = 0
        fake_proc.stdout = stdout_file

        created_selectors: list[selectors.BaseSelector] = []
        real_selector_cls = selectors.DefaultSelector

        def _tracked_selector() -> selectors.BaseSelector:
            sel = real_selector_cls()
            orig_sel_close = sel.close

            def _tracked_sel_close() -> None:
                close_order.append("selector")
                orig_sel_close()

            sel.close = _tracked_sel_close  # type: ignore[method-assign]
            created_selectors.append(sel)
            return sel

        try:
            with (
                mock.patch.object(
                    audio_streamer.subprocess, "Popen", return_value=fake_proc
                ),
                mock.patch.object(
                    audio_streamer.selectors,
                    "DefaultSelector",
                    side_effect=_tracked_selector,
                ),
            ):
                stream = audio_streamer.PipeWireCaptureStream(
                    sample_rate=48000,
                    channels=2,
                    latency_ms=20,
                    read_timeout=1.0,
                )
                try:
                    self.assertEqual(len(created_selectors), 1)
                    self.assertEqual(len(stream._read_buf), 3840)

                    def _write_async(
                        chunks: list[tuple[float, bytes]],
                    ) -> threading.Thread:
                        def _worker() -> None:
                            for delay_s, payload in chunks:
                                if delay_s > 0:
                                    time.sleep(delay_s)
                                view = memoryview(payload)
                                written = 0
                                while written < len(view):
                                    written += os.write(write_fd, view[written:])

                        t = threading.Thread(target=_worker, daemon=True)
                        t.start()
                        return t

                    # Full single-chunk read
                    frame1 = b"\xaa" * 3840
                    w1 = _write_async([(0.0, frame1)])
                    self.assertEqual(stream.read(3840), frame1)
                    w1.join(timeout=1.0)

                    # Partial multi-chunk read
                    part_a = b"\xbb" * 1000
                    part_b = b"\xcc" * 2840
                    w2 = _write_async([(0.0, part_a), (0.02, part_b)])
                    self.assertEqual(stream.read(3840), part_a + part_b)
                    w2.join(timeout=1.0)

                    # Larger requested size triggers buffer growth and still reuses selector
                    big_frame = b"\xdd" * 5000
                    w3 = _write_async(
                        [(0.0, big_frame[:2000]), (0.0, big_frame[2000:])]
                    )
                    self.assertEqual(stream.read(5000), big_frame)
                    w3.join(timeout=1.0)
                    self.assertGreaterEqual(len(stream._read_buf), 5000)

                    # Selector was only constructed once across all reads
                    self.assertEqual(len(created_selectors), 1)

                    # Partial read followed by EOF returns remaining bytes, then empty
                    os.write(write_fd, b"\xee" * 128)
                    os.close(write_fd)
                    write_fd = -1
                    self.assertEqual(stream.read(3840), b"\xee" * 128)
                    self.assertEqual(stream.read(3840), b"")
                finally:
                    stream.close()

            self.assertEqual(close_order, ["selector", "stdout"])
            # Second close() is idempotent and does not close selector again
            stream.close()
            self.assertEqual(close_order.count("selector"), 1)
        finally:
            if write_fd >= 0:
                os.close(write_fd)
            if not stdout_file.closed:
                orig_stdout_close()

    def test_pipewire_capture_stream_handles_closed_stdout_gracefully(self) -> None:
        read_fd, write_fd = os.pipe()
        os.close(write_fd)
        stdout_file = os.fdopen(read_fd, "rb", buffering=0)
        stdout_file.close()

        fake_proc = mock.Mock()
        fake_proc.poll.return_value = 0
        fake_proc.stdout = stdout_file

        with mock.patch.object(
            audio_streamer.subprocess, "Popen", return_value=fake_proc
        ):
            stream = audio_streamer.PipeWireCaptureStream(read_timeout=0.5)
            try:
                self.assertIsNone(stream._selector)
                self.assertEqual(stream.read(3840), b"")
            finally:
                stream.close()

    def test_pipewire_capture_stream_passes_latency_flag(self) -> None:
        fake_proc = mock.Mock()
        fake_proc.poll.return_value = 0
        fake_proc.stdout = None
        with mock.patch.object(
            audio_streamer.subprocess, "Popen", return_value=fake_proc
        ) as popen_mock:
            stream = audio_streamer.PipeWireCaptureStream(
                sink_name="hi0_virtual_sink",
                sample_rate=48000,
                channels=2,
                latency_ms=20,
            )
            stream.close()
        popen_mock.assert_called_once()
        cmd = popen_mock.call_args.args[0]
        self.assertIn("--latency", cmd)
        latency_idx = cmd.index("--latency")
        self.assertEqual(cmd[latency_idx + 1], "20ms")

    def test_stalled_client_does_not_block_healthy_client_delivery(self) -> None:
        class _LargeFrameEncoder:
            def __init__(self) -> None:
                self._count = 0

            def encode(self, _pcm: bytes, _frame_size: int) -> bytes:
                self._count += 1
                # Emit 8 KiB frames so a non-reading socket fills its TCP buffer quickly
                prefix = f"f-{self._count:04d}-".encode("ascii")
                return prefix + (b"x" * 8192)

            def close(self) -> None:
                return None

        class _FastCapture:
            def __init__(self) -> None:
                self._stop = threading.Event()

            def read(self, size: int) -> bytes:
                if self._stop.is_set():
                    return b""
                time.sleep(0.01)
                if self._stop.is_set():
                    return b""
                return b"\x01\x02" * (size // 2)

            def close(self) -> None:
                self._stop.set()

        streamer = audio_streamer.DesktopAudioStreamer(
            host="127.0.0.1",
            port=0,
            encoder_factory=_LargeFrameEncoder,
            capture_factory=_FastCapture,
            client_send_queue_size=10,
        )
        accept_thread = streamer.start_background()
        stalled_sock: socket.socket | None = None
        healthy_sock: socket.socket | None = None
        try:
            stalled_sock, stalled_buf = _ws_connect(streamer.bound_port)
            stalled_sock.setsockopt(socket.SOL_SOCKET, socket.SO_RCVBUF, 4096)
            stalled_sock.settimeout(3.0)
            opcode, _ = _ws_read_frame(stalled_sock, stalled_buf)
            self.assertEqual(opcode, 0x01)
            # Never read from stalled_sock again so its TCP receive window fills up

            healthy_sock, healthy_buf = _ws_connect(streamer.bound_port)
            healthy_sock.settimeout(3.0)
            opcode, _ = _ws_read_frame(healthy_sock, healthy_buf)
            self.assertEqual(opcode, 0x01)

            max_gap = 0.0
            last_ts = time.monotonic()
            received_seqs: list[int] = []
            for _ in range(40):
                op, payload = _ws_read_frame(healthy_sock, healthy_buf)
                now = time.monotonic()
                gap = now - last_ts
                last_ts = now
                max_gap = max(max_gap, gap)
                self.assertEqual(op, 0x02)
                _ver, _ch, _codec, _flags, seq, _ts, _opus = (
                    audio_streamer.unpack_audio_frame(payload)
                )
                received_seqs.append(seq)

            self.assertEqual(len(received_seqs), 40)
            self.assertLess(
                max_gap,
                0.4,
                f"Healthy client experienced a {max_gap:.3f}s pause due to stalled peer",
            )
        finally:
            if healthy_sock is not None:
                healthy_sock.close()
            if stalled_sock is not None:
                stalled_sock.close()
            streamer.request_shutdown()
            accept_thread.join(timeout=2.0)

    def test_split_tcp_masked_ping_frame_returns_pong_and_keeps_client_connected(
        self,
    ) -> None:
        capture_started = threading.Event()
        capture_closed = threading.Event()
        streamer = audio_streamer.DesktopAudioStreamer(
            host="127.0.0.1",
            port=0,
            encoder_factory=_FakeEncoder,
            capture_factory=lambda: _FakeCapture(
                frame_bytes=3840,
                active_flag=capture_started,
                closed_flag=capture_closed,
            ),
        )
        accept_thread = streamer.start_background()
        try:
            sock, ws_buf = _ws_connect(streamer.bound_port)
            try:
                sock.settimeout(3.0)
                opcode, _ = _ws_read_frame(sock, ws_buf)
                self.assertEqual(opcode, 0x01)

                # Build a masked RFC 6455 Ping frame and split it across >0.5s
                ping_payload = b"hi0-split-ping"
                mask_key = b"\x12\x34\x56\x78"
                masked_body = bytes(
                    b ^ mask_key[i & 3] for i, b in enumerate(ping_payload)
                )
                header = struct.pack("!BB", 0x89, 0x80 | len(ping_payload))

                sock.sendall(header)
                time.sleep(0.65)
                sock.sendall(mask_key + masked_body)

                pong_payload: bytes | None = None
                deadline = time.monotonic() + 3.0
                while time.monotonic() < deadline:
                    op, payload = _ws_read_frame(sock, ws_buf)
                    if op == 0x0A:
                        pong_payload = payload
                        break

                self.assertEqual(pong_payload, ping_payload)
                self.assertEqual(streamer.client_count, 1)

                # Confirm binary audio frames continue flowing after the split ping
                bin_op, _bin_payload = _ws_read_frame(sock, ws_buf)
                self.assertEqual(bin_op, 0x02)
            finally:
                sock.close()
        finally:
            streamer.request_shutdown()
            accept_thread.join(timeout=2.0)

    def test_wedged_capture_stream_is_closed_and_restarted_while_client_stays_connected(
        self,
    ) -> None:
        capture_starts = 0
        first_capture_closed = threading.Event()
        second_capture_started = threading.Event()

        class _WedgingCapture:
            def __init__(self, *, should_wedge: bool) -> None:
                self._should_wedge = should_wedge
                self._reads = 0
                self._stop = threading.Event()

            def read(self, size: int) -> bytes:
                if self._stop.is_set():
                    return b""
                self._reads += 1
                if self._should_wedge and self._reads > 2:
                    raise TimeoutError("simulated wedged PipeWire capture read")
                time.sleep(0.015)
                if self._stop.is_set():
                    return b""
                return b"\x01\x02" * (size // 2)

            def close(self) -> None:
                self._stop.set()
                if self._should_wedge:
                    first_capture_closed.set()

        def _make_capture() -> _WedgingCapture:
            nonlocal capture_starts
            capture_starts += 1
            if capture_starts == 1:
                return _WedgingCapture(should_wedge=True)
            second_capture_started.set()
            return _WedgingCapture(should_wedge=False)

        streamer = audio_streamer.DesktopAudioStreamer(
            host="127.0.0.1",
            port=0,
            encoder_factory=_FakeEncoder,
            capture_factory=_make_capture,
        )
        accept_thread = streamer.start_background()
        try:
            sock, ws_buf = _ws_connect(streamer.bound_port)
            try:
                sock.settimeout(4.0)
                opcode, _ = _ws_read_frame(sock, ws_buf)
                self.assertEqual(opcode, 0x01)

                # Read frames from capture #1, wait for wedge + restart, then read from capture #2
                self.assertTrue(first_capture_closed.wait(timeout=3.0))
                self.assertTrue(second_capture_started.wait(timeout=3.0))
                self.assertEqual(streamer.client_count, 1)

                # Drain frames until we see a frame produced after restart (seq >= 3)
                latest_seq = 0
                deadline = time.monotonic() + 3.0
                while latest_seq < 4 and time.monotonic() < deadline:
                    op, payload = _ws_read_frame(sock, ws_buf)
                    if op == 0x02:
                        _ver, _ch, _codec, _flags, seq, _ts, _opus = (
                            audio_streamer.unpack_audio_frame(payload)
                        )
                        latest_seq = seq
                self.assertGreaterEqual(latest_seq, 4)
                self.assertGreaterEqual(capture_starts, 2)
            finally:
                sock.close()
        finally:
            streamer.request_shutdown()
            accept_thread.join(timeout=2.0)

    def test_pipewire_capture_stream_times_out_on_wedged_stdout(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            fake_pw_cat = os.path.join(tmpdir, "fake-pw-cat")
            with open(fake_pw_cat, "w", encoding="utf-8") as f:
                f.write(f"#!{sys.executable}\nimport time\ntime.sleep(10)\n")
            os.chmod(fake_pw_cat, 0o755)

            stream = audio_streamer.PipeWireCaptureStream(
                pw_cat_bin=fake_pw_cat,
                read_timeout=0.15,
            )
            try:
                t0 = time.monotonic()
                with self.assertRaises(TimeoutError):
                    stream.read(3840)
                elapsed = time.monotonic() - t0
                self.assertLess(elapsed, 1.5)
            finally:
                stream.close()

    def test_start_background_is_non_blocking_and_retries_sink_setup_async(
        self,
    ) -> None:
        calls = 0
        succeeded = threading.Event()

        def flaky_sink(sink_name: str) -> bool:
            nonlocal calls
            self.assertEqual(sink_name, "test_sink")
            calls += 1
            if calls == 1:
                time.sleep(0.15)
                return False
            if calls >= 3:
                succeeded.set()
                return True
            return False

        with mock.patch.object(
            audio_streamer, "ensure_default_virtual_sink", side_effect=flaky_sink
        ):
            streamer = audio_streamer.DesktopAudioStreamer(
                host="127.0.0.1",
                port=0,
                sink_name="test_sink",
                sink_setup_max_wait_sec=2.0,
                sink_setup_retry_sec=0.02,
            )
            t0 = time.monotonic()
            accept_thread = streamer.start_background()
            bind_elapsed = time.monotonic() - t0
            try:
                self.assertGreater(streamer.bound_port, 0)
                self.assertLess(bind_elapsed, 0.1)
                self.assertTrue(succeeded.wait(timeout=2.0))
                self.assertTrue(streamer._default_sink_ensured.is_set())
                self.assertEqual(calls, 3)
            finally:
                streamer.request_shutdown()
                accept_thread.join(timeout=2.0)

        # Shutdown aborts async sink setup retry loop promptly
        with mock.patch.object(
            audio_streamer, "ensure_default_virtual_sink", return_value=False
        ):
            streamer2 = audio_streamer.DesktopAudioStreamer(
                host="127.0.0.1",
                port=0,
                sink_setup_max_wait_sec=5.0,
                sink_setup_retry_sec=0.02,
            )
            t1 = time.monotonic()
            accept_thread2 = streamer2.start_background()
            time.sleep(0.04)
            streamer2.request_shutdown()
            accept_thread2.join(timeout=2.0)
            assert streamer2._sink_init_thread is not None
            streamer2._sink_init_thread.join(timeout=1.0)
            self.assertFalse(streamer2._sink_init_thread.is_alive())
            self.assertLess(time.monotonic() - t1, 1.0)

    def test_capture_start_ensures_default_sink_if_still_unset(self) -> None:
        capture_started = threading.Event()
        capture_closed = threading.Event()
        sink_calls = 0

        def sink_ready_on_second_call(_sink_name: str) -> bool:
            nonlocal sink_calls
            sink_calls += 1
            return sink_calls >= 2

        with mock.patch.object(
            audio_streamer,
            "ensure_default_virtual_sink",
            side_effect=sink_ready_on_second_call,
        ):
            streamer = audio_streamer.DesktopAudioStreamer(
                host="127.0.0.1",
                port=0,
                encoder_factory=_FakeEncoder,
                capture_factory=lambda: _FakeCapture(
                    frame_bytes=3840,
                    active_flag=capture_started,
                    closed_flag=capture_closed,
                ),
                sink_setup_max_wait_sec=0.0,
                sink_setup_retry_sec=0.01,
            )
            accept_thread = streamer.start_background()
            try:
                assert streamer._sink_init_thread is not None
                streamer._sink_init_thread.join(timeout=1.0)
                self.assertEqual(sink_calls, 1)
                self.assertFalse(streamer._default_sink_ensured.is_set())

                sock, _ws_buf = _ws_connect(streamer.bound_port)
                try:
                    self.assertTrue(capture_started.wait(timeout=2.0))
                    self.assertTrue(streamer._default_sink_ensured.is_set())
                    self.assertEqual(sink_calls, 2)
                finally:
                    sock.close()
            finally:
                streamer.request_shutdown()
                accept_thread.join(timeout=2.0)

    def test_parse_args_flags_defaults_help_and_errors(self) -> None:
        with mock.patch.dict(
            os.environ,
            {
                "HI0_AUDIO_HOST": "127.0.0.1",
                "HI0_AUDIO_PORT": "49123",
                "HI0_AUDIO_SINK": "custom_env_sink",
            },
            clear=False,
        ):
            defaults = audio_streamer._parse_args([])
            self.assertEqual(defaults.host, "127.0.0.1")
            self.assertEqual(defaults.port, 49123)
            self.assertEqual(defaults.sink, "custom_env_sink")

        parsed = audio_streamer._parse_args(
            ["--host", "0.0.0.0", "--port=48999", "--sink", "my_sink"]
        )
        self.assertEqual(parsed.host, "0.0.0.0")
        self.assertEqual(parsed.port, 48999)
        self.assertEqual(parsed.sink, "my_sink")

        for help_flag in ("-h", "--help"):
            buf = io.StringIO()
            with (
                mock.patch.object(sys, "stdout", buf),
                self.assertRaises(SystemExit) as ctx,
            ):
                audio_streamer._parse_args([help_flag])
            self.assertEqual(ctx.exception.code, 0)
            self.assertIn("--host", buf.getvalue())
            self.assertIn("--port", buf.getvalue())
            self.assertIn("--sink", buf.getvalue())

        for bad_argv in (
            ["--unknown", "1"],
            ["--port"],
            ["--port", "not-an-int"],
            ["extra"],
        ):
            err_buf = io.StringIO()
            with (
                mock.patch.object(sys, "stderr", err_buf),
                self.assertRaises(SystemExit) as ctx,
            ):
                audio_streamer._parse_args(bad_argv)
            self.assertEqual(ctx.exception.code, 2)

    def test_immediate_eof_applies_bounded_exponential_backoff_and_resets_after_valid_frame(
        self,
    ) -> None:
        attempt_times: list[float] = []
        attempt_reached = {i: threading.Event() for i in range(1, 6)}
        stop_after_five = threading.Event()

        class _ScriptedEofCapture:
            def __init__(self, attempt: int) -> None:
                self._attempt = attempt
                self._yielded_frame = False
                self._stop = threading.Event()

            def interrupt(self) -> None:
                self._stop.set()

            def read(self, size: int) -> bytes:
                if self._stop.is_set():
                    return b""
                # Attempts 1-3: immediate EOF (no valid frames)
                if self._attempt <= 3:
                    return b""
                # Attempt 4: yield one valid PCM frame, then EOF (should reset backoff)
                if self._attempt == 4:
                    if not self._yielded_frame:
                        self._yielded_frame = True
                        return b"\x01\x02" * (size // 2)
                    return b""
                # Attempt 5+: wait until interrupted/stopped
                stop_after_five.wait(timeout=2.0)
                return b""

            def close(self) -> None:
                self._stop.set()

        def _make_capture() -> _ScriptedEofCapture:
            attempt_times.append(time.monotonic())
            idx = len(attempt_times)
            if idx in attempt_reached:
                attempt_reached[idx].set()
            return _ScriptedEofCapture(idx)

        streamer = audio_streamer.DesktopAudioStreamer(
            host="127.0.0.1",
            port=0,
            encoder_factory=_FakeEncoder,
            capture_factory=_make_capture,
            sink_setup_max_wait_sec=0.0,
            capture_retry_backoff_initial_sec=0.05,
            capture_retry_backoff_max_sec=0.12,
        )
        accept_thread = streamer.start_background()
        try:
            sock, ws_buf = _ws_connect(streamer.bound_port)
            try:
                sock.settimeout(3.0)
                opcode, _ = _ws_read_frame(sock, ws_buf)
                self.assertEqual(opcode, 0x01)

                self.assertTrue(attempt_reached[5].wait(timeout=3.0))
                gap_1_2 = attempt_times[1] - attempt_times[0]
                gap_2_3 = attempt_times[2] - attempt_times[1]
                gap_3_4 = attempt_times[3] - attempt_times[2]
                gap_4_5 = attempt_times[4] - attempt_times[3]

                # Backoff sequence: 0.05s -> 0.10s -> 0.12s (capped) -> valid frame resets to 0.05s
                self.assertGreaterEqual(gap_1_2, 0.04)
                self.assertGreaterEqual(gap_2_3, 0.08)
                self.assertGreaterEqual(gap_3_4, 0.10)
                self.assertLess(gap_3_4, 0.25)
                self.assertGreaterEqual(gap_4_5, 0.04)
                self.assertLess(gap_4_5, 0.10)
            finally:
                stop_after_five.set()
                sock.close()
        finally:
            stop_after_five.set()
            streamer.request_shutdown()
            accept_thread.join(timeout=2.0)

        # Client disconnecting during retry backoff must exit backoff cleanly without respawning
        disconnect_attempts = 0
        first_eof_seen = threading.Event()

        class _ImmediateEofCapture:
            def read(self, _size: int) -> bytes:
                first_eof_seen.set()
                return b""

            def close(self) -> None:
                return None

        def _make_eof_capture() -> _ImmediateEofCapture:
            nonlocal disconnect_attempts
            disconnect_attempts += 1
            return _ImmediateEofCapture()

        streamer2 = audio_streamer.DesktopAudioStreamer(
            host="127.0.0.1",
            port=0,
            encoder_factory=_FakeEncoder,
            capture_factory=_make_eof_capture,
            sink_setup_max_wait_sec=0.0,
            capture_retry_backoff_initial_sec=0.5,
            capture_retry_backoff_max_sec=1.0,
        )
        accept_thread2 = streamer2.start_background()
        try:
            sock2, ws_buf2 = _ws_connect(streamer2.bound_port)
            sock2.settimeout(3.0)
            op2, _ = _ws_read_frame(sock2, ws_buf2)
            self.assertEqual(op2, 0x01)
            self.assertTrue(first_eof_seen.wait(timeout=2.0))
            sock2.close()
            time.sleep(0.2)
            self.assertEqual(disconnect_attempts, 1)
            self.assertFalse(streamer2.is_capturing)
        finally:
            streamer2.request_shutdown()
            accept_thread2.join(timeout=2.0)

    def test_default_sink_ensured_resets_after_unexpected_eof(self) -> None:
        sink_calls = 0
        second_capture_started = threading.Event()
        stop_second = threading.Event()
        capture_attempts = 0

        def _ensure_sink(_sink_name: str) -> bool:
            nonlocal sink_calls
            sink_calls += 1
            return True

        class _EofThenHoldCapture:
            def __init__(self, attempt: int) -> None:
                self._attempt = attempt
                self._stop = threading.Event()

            def interrupt(self) -> None:
                self._stop.set()

            def read(self, _size: int) -> bytes:
                if self._attempt == 1:
                    return b""
                second_capture_started.set()
                stop_second.wait(timeout=2.0)
                return b""

            def close(self) -> None:
                self._stop.set()

        def _make_capture() -> _EofThenHoldCapture:
            nonlocal capture_attempts
            capture_attempts += 1
            return _EofThenHoldCapture(capture_attempts)

        with mock.patch.object(
            audio_streamer, "ensure_default_virtual_sink", side_effect=_ensure_sink
        ):
            streamer = audio_streamer.DesktopAudioStreamer(
                host="127.0.0.1",
                port=0,
                encoder_factory=_FakeEncoder,
                capture_factory=_make_capture,
                sink_setup_max_wait_sec=1.0,
                sink_setup_retry_sec=0.02,
                capture_retry_backoff_initial_sec=0.02,
                capture_retry_backoff_max_sec=0.05,
            )
            accept_thread = streamer.start_background()
            try:
                assert streamer._sink_init_thread is not None
                streamer._sink_init_thread.join(timeout=1.0)
                self.assertTrue(streamer._default_sink_ensured.is_set())
                self.assertEqual(sink_calls, 1)

                sock, ws_buf = _ws_connect(streamer.bound_port)
                try:
                    sock.settimeout(3.0)
                    op, _ = _ws_read_frame(sock, ws_buf)
                    self.assertEqual(op, 0x01)
                    self.assertTrue(second_capture_started.wait(timeout=2.0))
                    # Unexpected EOF on capture #1 cleared _default_sink_ensured and re-ran setup before capture #2
                    self.assertGreaterEqual(sink_calls, 2)
                    self.assertTrue(streamer._default_sink_ensured.is_set())
                finally:
                    stop_second.set()
                    sock.close()
            finally:
                stop_second.set()
                streamer.request_shutdown()
                accept_thread.join(timeout=2.0)

    def test_signal_shutdown_does_not_deadlock_while_holding_active_capture_lock(
        self,
    ) -> None:
        import signal as sig_mod

        created: list[audio_streamer.DesktopAudioStreamer] = []
        signal_delivered = threading.Event()
        test_case = self

        class _HookedStreamer(audio_streamer.DesktopAudioStreamer):
            def __init__(self, **kwargs: object) -> None:
                super().__init__(
                    host=str(kwargs.get("host", "127.0.0.1")),
                    port=0,
                    sink_name=str(kwargs.get("sink_name", "test_sink")),
                    encoder_factory=_FakeEncoder,
                    sink_setup_max_wait_sec=0.0,
                )
                created.append(self)

            def run(self) -> int:
                orig_wait = self._stop_event.wait
                triggered = False

                def _wait_and_signal(timeout: float | None = None) -> bool:
                    nonlocal triggered
                    if not triggered:
                        triggered = True
                        # Hold non-reentrant _active_capture_lock on the main thread when SIGTERM arrives
                        with self._active_capture_lock:
                            os.kill(os.getpid(), sig_mod.SIGTERM)
                            test_case.assertTrue(self._stop_event.is_set())
                            signal_delivered.set()
                        return True
                    return orig_wait(timeout)

                with mock.patch.object(
                    self._stop_event, "wait", side_effect=_wait_and_signal
                ):
                    return super().run()

        prev_handlers = {
            s: sig_mod.getsignal(s)
            for s in (sig_mod.SIGTERM, sig_mod.SIGINT, sig_mod.SIGHUP)
        }
        try:
            with (
                mock.patch.object(
                    audio_streamer, "DesktopAudioStreamer", _HookedStreamer
                ),
                mock.patch.object(
                    audio_streamer, "ensure_default_virtual_sink", return_value=False
                ),
            ):
                rc = audio_streamer.main(["--host", "127.0.0.1", "--port", "0"])
            self.assertEqual(rc, 0)
            self.assertTrue(signal_delivered.is_set())
            self.assertEqual(len(created), 1)
            self.assertTrue(created[0]._stop_event.is_set())
            assert created[0]._capture_thread is not None
            self.assertFalse(created[0]._capture_thread.is_alive())
        finally:
            for s, h in prev_handlers.items():
                sig_mod.signal(s, h)

    def test_pipewire_capture_interrupt_and_safe_descriptor_teardown(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            fake_pw_cat = os.path.join(tmpdir, "fake-pw-cat-ignore-term")
            with open(fake_pw_cat, "w", encoding="utf-8") as f:
                f.write(
                    f"#!{sys.executable}\n"
                    "import signal, time\n"
                    "signal.signal(signal.SIGTERM, signal.SIG_IGN)\n"
                    "time.sleep(10)\n"
                )
            os.chmod(fake_pw_cat, 0o755)

            stream = audio_streamer.PipeWireCaptureStream(
                pw_cat_bin=fake_pw_cat,
                read_timeout=2.0,
            )
            read_result: list[bytes] = []
            read_errors: list[BaseException] = []
            read_started = threading.Event()
            stdout_closed_after_interrupt: list[bool] = []

            def _reader() -> None:
                read_started.set()
                try:
                    read_result.append(stream.read(3840))
                except BaseException as exc:  # noqa: BLE001
                    read_errors.append(exc)
                finally:
                    stream.close()

            reader_thread = threading.Thread(target=_reader, daemon=True)
            reader_thread.start()
            self.assertTrue(read_started.wait(timeout=1.0))
            time.sleep(0.08)

            t0 = time.monotonic()
            stream.interrupt()
            assert stream._proc.stdout is not None
            stdout_closed_after_interrupt.append(stream._proc.stdout.closed)
            reader_thread.join(timeout=3.0)
            elapsed = time.monotonic() - t0

            self.assertFalse(reader_thread.is_alive())
            self.assertEqual(read_errors, [])
            self.assertEqual(read_result, [b""])
            # interrupt() must not close proc.stdout from the external thread
            self.assertEqual(stdout_closed_after_interrupt, [False])
            # Reader thread's finally block escalated to SIGKILL and closed proc.stdout
            self.assertIsNotNone(stream._proc.poll())
            self.assertTrue(stream._proc.stdout.closed)
            # Interrupted promptly (did not wait for 2.0s read_timeout + 10s sleep)
            self.assertLess(elapsed, 2.0)

        # Verify request_shutdown() leaves _server_sock ownership to _accept_loop
        with mock.patch.object(
            audio_streamer, "ensure_default_virtual_sink", return_value=False
        ):
            streamer = audio_streamer.DesktopAudioStreamer(
                host="127.0.0.1",
                port=0,
                sink_setup_max_wait_sec=0.0,
            )
            accept_thread = streamer.start_background()
            srv_sock = streamer._server_sock
            assert srv_sock is not None
            try:
                # request_shutdown() must not synchronously close srv_sock while _accept_loop selects on it
                streamer.request_shutdown()
                accept_thread.join(timeout=2.0)
                self.assertFalse(accept_thread.is_alive())
                self.assertEqual(srv_sock.fileno(), -1)
                self.assertIsNone(streamer._server_sock)
            finally:
                streamer.request_shutdown()
                accept_thread.join(timeout=2.0)

    def test_no_heavy_eager_imports(self) -> None:
        code = (
            "import json, sys\n"
            f"sys.path.insert(0, {CONTAINER_DIR!r})\n"
            "import hi0_guest.audio_streamer\n"
            "heavy = ['argparse', 'ctypes', 'ctypes.util', 'shutil']\n"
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

    def test_dev_ports_blocks_audio_port_48082_and_custom_audio_port(self) -> None:
        self.assertFalse(dev_ports._is_allowed_dev_port(48082))
        self.assertTrue(dev_ports._is_allowed_dev_port(5173))
        with mock.patch.dict(os.environ, {"HI0_AUDIO_PORT": "49282"}, clear=False):
            self.assertFalse(dev_ports._is_allowed_dev_port(49282))


if __name__ == "__main__":
    unittest.main()
