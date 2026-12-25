"""Lightweight PipeWire -> Opus WebSocket streamer for Hi0 guest desktop audio.

Runs as unprivileged `guiuser` (UID 1000) under `session_supervisor.py` and
listens on `0.0.0.0:${HI0_AUDIO_PORT}` (default 48082).

Design highlights:
- Viewer-gated capture: `pw-cat --record` and Opus encoding ONLY run while at
  least one WebSocket client (the host hub AudioMux) is connected. When all
  clients disconnect, capture stops immediately so idle containers use ~0% CPU.
- 20 ms 48 kHz stereo Opus frames packed in a compact 16-byte `HI0A` v1 header
  with explicit channel identifiers (`audio.desktop`, reserved `audio.per_app`
  and `audio.uplink`) leaving room for future microphone uplink and per-app
  routing.
- Zero external Python dependencies (pure stdlib RFC 6455 WebSocket + `ctypes`
  binding to system `libopus.so.0`).
"""

from __future__ import annotations

import base64
import contextlib
import hashlib
import json
import os
import queue
import selectors
import signal
import socket
import struct
import subprocess
import sys
import threading
import time
from collections.abc import Callable
from typing import TYPE_CHECKING, Protocol

if TYPE_CHECKING:
    import ctypes

DEFAULT_AUDIO_HOST = "0.0.0.0"
DEFAULT_AUDIO_PORT = 48082
DEFAULT_SINK_NAME = "hi0_virtual_sink"
DEFAULT_SAMPLE_RATE = 48000
DEFAULT_CHANNELS = 2
DEFAULT_FRAME_DURATION_MS = 20
DEFAULT_BITRATE_BPS = 96000
DEFAULT_SILENCE_HANGOVER_FRAMES = 10
DEFAULT_CLIENT_SEND_QUEUE_SIZE = 16
DEFAULT_CLIENT_MAX_CONSECUTIVE_DROPS = 25

FRAME_MAGIC = b"HI0A"
FRAME_VERSION = 1
CHANNEL_DESKTOP = 0x01
CHANNEL_PER_APP = 0x02
CHANNEL_UPLINK = 0x03
CODEC_OPUS = 0x01
FLAG_SILENCE = 0x01

HEADER_STRUCT = struct.Struct(">4sBBBBII")
WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"

OPUS_APPLICATION_AUDIO = 2049
OPUS_SET_BITRATE_REQUEST = 4002
OPUS_SET_SIGNAL_REQUEST = 4024
OPUS_SIGNAL_MUSIC = 3002


def _log(msg: str) -> None:
    sys.stderr.write(f"[hi0-audio] {msg}\n")
    sys.stderr.flush()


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


def pack_audio_frame(
    payload: bytes,
    *,
    seq: int,
    timestamp_ms: int,
    channel: int = CHANNEL_DESKTOP,
    codec: int = CODEC_OPUS,
    flags: int = 0,
) -> bytes:
    """Pack a single encoded audio packet into a HI0A v1 binary frame."""
    header = HEADER_STRUCT.pack(
        FRAME_MAGIC,
        FRAME_VERSION,
        channel & 0xFF,
        codec & 0xFF,
        flags & 0xFF,
        seq & 0xFFFFFFFF,
        timestamp_ms & 0xFFFFFFFF,
    )
    return header + payload


def unpack_audio_frame(data: bytes) -> tuple[int, int, int, int, int, int, bytes]:
    """Unpack a HI0A v1 binary frame into (version, channel, codec, flags, seq, ts_ms, payload)."""
    if len(data) < HEADER_STRUCT.size:
        raise ValueError("HI0A frame too short")
    magic, version, channel, codec, flags, seq, ts_ms = HEADER_STRUCT.unpack_from(
        data, 0
    )
    if magic != FRAME_MAGIC:
        raise ValueError(f"Invalid HI0A magic: {magic!r}")
    if version != FRAME_VERSION:
        raise ValueError(f"Unsupported HI0A version: {version}")
    return version, channel, codec, flags, seq, ts_ms, data[HEADER_STRUCT.size :]


def is_pcm_silence(pcm: bytes, threshold: int = 4) -> bool:
    """Return True if 16-bit signed little-endian PCM frame is effectively silent."""
    if not pcm:
        return True
    sample_count = len(pcm) // 2
    if sample_count == 0:
        return True
    # Sample every 16th value for fast silence detection across 1920 samples.
    step = 32
    for offset in range(0, len(pcm) - 1, step):
        sample = struct.unpack_from("<h", pcm, offset)[0]
        if sample > threshold or sample < -threshold:
            return False
    return True


def build_ws_frame(payload: bytes, *, opcode: int = 0x02) -> bytes:
    """Encode a server-to-client unmasked RFC 6455 WebSocket frame."""
    length = len(payload)
    first_byte = 0x80 | (opcode & 0x0F)
    if length < 126:
        header = struct.pack("!BB", first_byte, length)
    elif length < 65536:
        header = struct.pack("!BBH", first_byte, 126, length)
    else:
        header = struct.pack("!BBQ", first_byte, 127, length)
    return header + payload


def compute_ws_accept_key(sec_websocket_key: str) -> str:
    digest = hashlib.sha1(
        (sec_websocket_key.strip() + WS_GUID).encode("ascii")
    ).digest()
    return base64.b64encode(digest).decode("ascii")


class OpusEncoderProtocol(Protocol):
    def encode(self, pcm: bytes, frame_size: int) -> bytes: ...

    def close(self) -> None: ...


class LibOpusEncoder:
    """Minimal ctypes wrapper around system `libopus.so.0` for 20 ms stereo Opus frames."""

    def __init__(
        self,
        sample_rate: int = DEFAULT_SAMPLE_RATE,
        channels: int = DEFAULT_CHANNELS,
        bitrate: int = DEFAULT_BITRATE_BPS,
    ) -> None:
        import ctypes

        try:
            self._lib = ctypes.CDLL("libopus.so.0")
        except OSError:
            import ctypes.util

            lib_name = ctypes.util.find_library("opus")
            if not lib_name:
                raise
            self._lib = ctypes.CDLL(lib_name)

        self._create_string_buffer = ctypes.create_string_buffer
        self._memmove = ctypes.memmove
        self._memset = ctypes.memset
        self._addressof = ctypes.addressof
        self._lib.opus_encoder_create.argtypes = [
            ctypes.c_int32,
            ctypes.c_int,
            ctypes.c_int,
            ctypes.POINTER(ctypes.c_int),
        ]
        self._lib.opus_encoder_create.restype = ctypes.c_void_p
        self._lib.opus_encoder_destroy.argtypes = [ctypes.c_void_p]
        self._lib.opus_encoder_destroy.restype = None
        self._lib.opus_encode.argtypes = [
            ctypes.c_void_p,
            ctypes.c_void_p,
            ctypes.c_int,
            ctypes.c_void_p,
            ctypes.c_int32,
        ]
        self._lib.opus_encode.restype = ctypes.c_int32
        self._lib.opus_encoder_ctl.argtypes = [
            ctypes.c_void_p,
            ctypes.c_int,
            ctypes.c_int32,
        ]
        self._lib.opus_encoder_ctl.restype = ctypes.c_int

        err = ctypes.c_int(0)
        state = self._lib.opus_encoder_create(
            sample_rate,
            channels,
            OPUS_APPLICATION_AUDIO,
            ctypes.byref(err),
        )
        if not state or err.value != 0:
            raise RuntimeError(f"opus_encoder_create failed (err={err.value})")
        self._state: ctypes.c_void_p | None = state
        self._channels = channels
        self._in_buf_size = (
            ((sample_rate * DEFAULT_FRAME_DURATION_MS) // 1000) * channels * 2
        )
        self._in_buf = self._create_string_buffer(self._in_buf_size)
        self._out_buf = (ctypes.c_ubyte * 4000)()
        with contextlib.suppress(Exception):
            self._lib.opus_encoder_ctl(
                self._state, OPUS_SET_BITRATE_REQUEST, ctypes.c_int32(bitrate)
            )
            self._lib.opus_encoder_ctl(
                self._state, OPUS_SET_SIGNAL_REQUEST, ctypes.c_int32(OPUS_SIGNAL_MUSIC)
            )

    def encode(self, pcm: bytes, frame_size: int) -> bytes:
        if self._state is None:
            raise RuntimeError("Opus encoder is closed")
        expected = frame_size * self._channels * 2
        if expected > self._in_buf_size:
            self._in_buf = self._create_string_buffer(expected)
            self._in_buf_size = expected
        pcm_len = len(pcm)
        if pcm_len >= expected:
            self._memmove(self._in_buf, pcm, expected)
        else:
            if pcm_len > 0:
                self._memmove(self._in_buf, pcm, pcm_len)
            self._memset(
                self._addressof(self._in_buf) + pcm_len,
                0,
                expected - pcm_len,
            )
        nbytes = int(
            self._lib.opus_encode(
                self._state,
                self._in_buf,
                frame_size,
                self._out_buf,
                len(self._out_buf),
            )
        )
        if nbytes < 0:
            raise RuntimeError(f"opus_encode failed (err={nbytes})")
        return bytes(self._out_buf[:nbytes])

    def close(self) -> None:
        if self._state is not None:
            with contextlib.suppress(Exception):
                self._lib.opus_encoder_destroy(self._state)
            self._state = None


class CaptureStreamProtocol(Protocol):
    def read(self, size: int) -> bytes: ...

    def close(self) -> None: ...


class PipeWireCaptureStream:
    """Captures raw 48 kHz S16LE stereo PCM from the PipeWire virtual sink monitor."""

    def __init__(
        self,
        *,
        sink_name: str = DEFAULT_SINK_NAME,
        sample_rate: int = DEFAULT_SAMPLE_RATE,
        channels: int = DEFAULT_CHANNELS,
        latency_ms: int = DEFAULT_FRAME_DURATION_MS,
        pw_cat_bin: str = "pw-cat",
    ) -> None:
        cmd = [
            pw_cat_bin,
            "--record",
            "--raw",
            "--rate",
            str(sample_rate),
            "--channels",
            str(channels),
            "--format",
            "s16",
            "--latency",
            f"{latency_ms}ms",
            "-P",
            "{ stream.capture.sink=true }",
            "--target",
            sink_name,
            "-",
        ]
        self.cmd = cmd
        self._proc = subprocess.Popen(
            cmd,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
        )

    def read(self, size: int) -> bytes:
        stdout = self._proc.stdout
        if stdout is None:
            return b""
        buf = bytearray()
        while len(buf) < size:
            chunk = stdout.read(size - len(buf))
            if not chunk:
                break
            buf.extend(chunk)
        return bytes(buf)

    def close(self) -> None:
        proc = self._proc
        if proc.poll() is None:
            with contextlib.suppress(OSError):
                proc.terminate()
            try:
                proc.wait(timeout=1.0)
            except subprocess.SubprocessError:
                with contextlib.suppress(OSError):
                    proc.kill()
                with contextlib.suppress(OSError, subprocess.SubprocessError):
                    proc.wait(timeout=0.5)
        if proc.stdout is not None:
            with contextlib.suppress(OSError):
                proc.stdout.close()


class _WsClient:
    """Tracks a single connected RFC 6455 WebSocket client with a bounded send queue."""

    def __init__(
        self,
        sock: socket.socket,
        *,
        max_queue_size: int = DEFAULT_CLIENT_SEND_QUEUE_SIZE,
        max_consecutive_drops: int = DEFAULT_CLIENT_MAX_CONSECUTIVE_DROPS,
        on_close: Callable[[_WsClient], None] | None = None,
    ) -> None:
        self.sock = sock
        self._close_lock = threading.Lock()
        self.closed = False
        self._send_queue: queue.Queue[bytes | None] = queue.Queue(
            maxsize=max(1, max_queue_size)
        )
        self._max_consecutive_drops = max(1, max_consecutive_drops)
        self._consecutive_drops = 0
        self._on_close = on_close
        self._writer_thread: threading.Thread | None = None

    def start(self) -> None:
        if self._writer_thread is not None or self.closed:
            return
        self._writer_thread = threading.Thread(
            target=self._writer_loop,
            name="hi0-audio-client-writer",
            daemon=True,
        )
        self._writer_thread.start()

    def enqueue(self, frame: bytes) -> bool:
        """Non-blocking enqueue for the client writer thread.

        Returns False if the client is already closed or has exceeded its
        consecutive drop budget and been closed as stalled.
        """
        if self.closed:
            return False
        try:
            self._send_queue.put_nowait(frame)
            return True
        except queue.Full:
            self._consecutive_drops += 1
            if self._consecutive_drops >= self._max_consecutive_drops:
                self.close()
                return False
            return True

    def _writer_loop(self) -> None:
        try:
            while not self.closed:
                try:
                    frame = self._send_queue.get(timeout=0.25)
                except queue.Empty:
                    continue
                if frame is None:
                    break
                try:
                    self.sock.sendall(frame)
                    self._consecutive_drops = 0
                except OSError:
                    break
        finally:
            self.close()
            if self._on_close is not None:
                with contextlib.suppress(Exception):
                    self._on_close(self)

    def close(self) -> None:
        with self._close_lock:
            if self.closed:
                return
            self.closed = True
            with contextlib.suppress(queue.Full):
                self._send_queue.put_nowait(None)
            with contextlib.suppress(OSError):
                self.sock.shutdown(socket.SHUT_RDWR)
            with contextlib.suppress(OSError):
                self.sock.close()


class DesktopAudioStreamer:
    """Viewer-gated PipeWire -> Opus WebSocket server."""

    def __init__(
        self,
        *,
        host: str = DEFAULT_AUDIO_HOST,
        port: int = DEFAULT_AUDIO_PORT,
        sink_name: str = DEFAULT_SINK_NAME,
        sample_rate: int = DEFAULT_SAMPLE_RATE,
        channels: int = DEFAULT_CHANNELS,
        frame_duration_ms: int = DEFAULT_FRAME_DURATION_MS,
        silence_hangover_frames: int = DEFAULT_SILENCE_HANGOVER_FRAMES,
        client_queue_size: int = DEFAULT_CLIENT_SEND_QUEUE_SIZE,
        client_max_consecutive_drops: int = DEFAULT_CLIENT_MAX_CONSECUTIVE_DROPS,
        encoder_factory: Callable[[], OpusEncoderProtocol] | None = None,
        capture_factory: Callable[[], CaptureStreamProtocol] | None = None,
        sink_setup_max_wait_sec: float = 10.0,
        sink_setup_retry_sec: float = 0.25,
    ) -> None:
        self.host = host
        self.port = port
        self.sink_name = sink_name
        self.sample_rate = sample_rate
        self.channels = channels
        self.frame_duration_ms = frame_duration_ms
        self.silence_hangover_frames = max(0, silence_hangover_frames)
        self._client_queue_size = max(1, client_queue_size)
        self._client_max_consecutive_drops = max(1, client_max_consecutive_drops)
        self.frame_samples = (sample_rate * frame_duration_ms) // 1000
        self.frame_bytes = self.frame_samples * channels * 2
        self._sink_setup_max_wait_sec = sink_setup_max_wait_sec
        self._sink_setup_retry_sec = sink_setup_retry_sec
        self._encoder_factory = encoder_factory or (
            lambda: LibOpusEncoder(sample_rate=sample_rate, channels=channels)
        )
        self._capture_factory = capture_factory or (
            lambda: PipeWireCaptureStream(
                sink_name=sink_name,
                sample_rate=sample_rate,
                channels=channels,
                latency_ms=frame_duration_ms,
            )
        )

        self._stop_event = threading.Event()
        self._clients_lock = threading.Lock()
        self._clients: set[_WsClient] = set()
        self._clients_snapshot: tuple[_WsClient, ...] = ()
        self._has_clients_event = threading.Event()
        self._capture_active = threading.Event()
        self._default_sink_ensured = threading.Event()
        self._sink_lock = threading.Lock()
        self._sink_init_thread: threading.Thread | None = None
        self._server_sock: socket.socket | None = None
        self._bound_port: int = port
        self._capture_thread: threading.Thread | None = None
        self._seq = 0
        self._active_capture: CaptureStreamProtocol | None = None
        self._active_capture_lock = threading.Lock()

    @property
    def bound_port(self) -> int:
        return self._bound_port

    @property
    def client_count(self) -> int:
        with self._clients_lock:
            return len(self._clients)

    @property
    def is_capturing(self) -> bool:
        return self._capture_active.is_set()

    def request_shutdown(self) -> None:
        self._stop_event.set()
        self._has_clients_event.set()
        self._close_active_capture()
        if self._server_sock is not None:
            with contextlib.suppress(OSError):
                self._server_sock.close()

    def _close_active_capture(self) -> None:
        with self._active_capture_lock:
            cap = self._active_capture
            self._active_capture = None
        if cap is not None:
            with contextlib.suppress(Exception):
                cap.close()

    def _config_message(self) -> bytes:
        payload = json.dumps(
            {
                "type": "audio.config",
                "channel": "audio.desktop",
                "codec": "opus",
                "sampleRate": self.sample_rate,
                "channels": self.channels,
                "frameDurationMs": self.frame_duration_ms,
                "sink": self.sink_name,
            }
        ).encode("utf-8")
        return build_ws_frame(payload, opcode=0x01)

    def _add_client(self, client: _WsClient) -> None:
        with self._clients_lock:
            self._clients.add(client)
            self._clients_snapshot = tuple(self._clients)
            self._has_clients_event.set()

    def _remove_client(self, client: _WsClient) -> None:
        should_stop_capture = False
        with self._clients_lock:
            if client in self._clients:
                self._clients.discard(client)
                self._clients_snapshot = tuple(self._clients)
                if not self._clients:
                    self._has_clients_event.clear()
                    should_stop_capture = True
        client.close()
        if should_stop_capture:
            self._close_active_capture()

    def _broadcast_binary(self, payload: bytes) -> None:
        frame = build_ws_frame(payload, opcode=0x02)
        targets = self._clients_snapshot
        dead: list[_WsClient] = []
        for client in targets:
            if not client.enqueue(frame):
                dead.append(client)
        for client in dead:
            self._remove_client(client)

    def _handle_client(self, sock: socket.socket) -> None:
        sock.settimeout(5.0)
        try:
            raw_req = b""
            while b"\r\n\r\n" not in raw_req and len(raw_req) < 8192:
                chunk = sock.recv(4096)
                if not chunk:
                    sock.close()
                    return
                raw_req += chunk
            header_text = raw_req.split(b"\r\n\r\n", 1)[0].decode(
                "latin1", errors="replace"
            )
            headers: dict[str, str] = {}
            for line in header_text.split("\r\n")[1:]:
                if ":" in line:
                    k, v = line.split(":", 1)
                    headers[k.strip().lower()] = v.strip()
            ws_key = headers.get("sec-websocket-key")
            if not ws_key:
                sock.sendall(b"HTTP/1.1 400 Bad Request\r\nContent-Length: 0\r\n\r\n")
                sock.close()
                return
            if self.client_count >= 8:
                sock.sendall(
                    b"HTTP/1.1 503 Service Unavailable\r\nContent-Length: 0\r\n\r\n"
                )
                sock.close()
                return
            accept_key = compute_ws_accept_key(ws_key)
            response = (
                "HTTP/1.1 101 Switching Protocols\r\n"
                "Upgrade: websocket\r\n"
                "Connection: Upgrade\r\n"
                f"Sec-WebSocket-Accept: {accept_key}\r\n\r\n"
            ).encode("ascii")
            sock.sendall(response)
        except OSError:
            with contextlib.suppress(OSError):
                sock.close()
            return

        sock.settimeout(0.5)
        client = _WsClient(
            sock,
            max_queue_size=self._client_queue_size,
            max_consecutive_drops=self._client_max_consecutive_drops,
            on_close=self._remove_client,
        )
        if not client.enqueue(self._config_message()):
            client.close()
            return
        client.start()
        self._add_client(client)

        try:
            while not self._stop_event.is_set() and not client.closed:
                try:
                    header = sock.recv(2)
                except TimeoutError:
                    continue
                except OSError:
                    break
                if len(header) < 2:
                    break
                opcode = header[0] & 0x0F
                masked = (header[1] & 0x80) != 0
                length = header[1] & 0x7F
                if length == 126:
                    ext = sock.recv(2)
                    if len(ext) < 2:
                        break
                    length = struct.unpack("!H", ext)[0]
                elif length == 127:
                    ext = sock.recv(8)
                    if len(ext) < 8:
                        break
                    length = struct.unpack("!Q", ext)[0]
                if length > 4096:
                    break
                mask_key = b""
                if masked:
                    mask_key = sock.recv(4)
                    if len(mask_key) < 4:
                        break
                body = bytearray()
                while len(body) < length:
                    part = sock.recv(min(4096, length - len(body)))
                    if not part:
                        break
                    body.extend(part)
                if len(body) < length:
                    break
                if masked and mask_key:
                    for idx in range(len(body)):
                        body[idx] ^= mask_key[idx & 3]
                if opcode == 0x08:  # Close
                    break
                if opcode == 0x09:  # Ping -> Pong
                    client.enqueue(build_ws_frame(bytes(body), opcode=0x0A))
        finally:
            self._remove_client(client)

    def _ensure_default_sink_once(self) -> bool:
        if self._default_sink_ensured.is_set():
            return True
        with self._sink_lock:
            if self._default_sink_ensured.is_set():
                return True
            if ensure_default_virtual_sink(self.sink_name):
                self._default_sink_ensured.set()
                return True
            return False

    def _start_sink_setup(self) -> threading.Thread:
        def _worker() -> None:
            deadline = time.monotonic() + self._sink_setup_max_wait_sec
            while not self._stop_event.is_set():
                if self._ensure_default_sink_once():
                    return
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    return
                step = min(self._sink_setup_retry_sec, remaining)
                if self._stop_event.wait(step):
                    return

        thread = threading.Thread(
            target=_worker,
            name="hi0-audio-sink-init",
            daemon=True,
        )
        thread.start()
        return thread

    def _capture_loop(self) -> None:
        start_monotonic = time.monotonic()
        while not self._stop_event.is_set():
            if not self._has_clients_event.wait(timeout=0.25):
                continue
            if self._stop_event.is_set() or self.client_count == 0:
                continue

            if not self._default_sink_ensured.is_set():
                self._ensure_default_sink_once()

            encoder: OpusEncoderProtocol | None = None
            capture: CaptureStreamProtocol | None = None
            try:
                encoder = self._encoder_factory()
                capture = self._capture_factory()
                with self._active_capture_lock:
                    self._active_capture = capture
                self._capture_active.set()

                silent_frames = 0
                dtx_suppressed = False
                while not self._stop_event.is_set() and self.client_count > 0:
                    pcm = capture.read(self.frame_bytes)
                    if not pcm:
                        break
                    if len(pcm) < self.frame_bytes:
                        pcm = pcm + b"\x00" * (self.frame_bytes - len(pcm))
                    if is_pcm_silence(pcm):
                        silent_frames += 1
                        if dtx_suppressed:
                            continue
                        if silent_frames > self.silence_hangover_frames:
                            self._seq = (self._seq + 1) & 0xFFFFFFFF
                            ts_ms = (
                                int((time.monotonic() - start_monotonic) * 1000)
                                & 0xFFFFFFFF
                            )
                            marker = pack_audio_frame(
                                b"",
                                seq=self._seq,
                                timestamp_ms=ts_ms,
                                channel=CHANNEL_DESKTOP,
                                codec=CODEC_OPUS,
                                flags=FLAG_SILENCE,
                            )
                            self._broadcast_binary(marker)
                            dtx_suppressed = True
                            continue
                    else:
                        silent_frames = 0
                        dtx_suppressed = False

                    encoded = encoder.encode(pcm, self.frame_samples)
                    if not encoded:
                        continue
                    self._seq = (self._seq + 1) & 0xFFFFFFFF
                    ts_ms = (
                        int((time.monotonic() - start_monotonic) * 1000) & 0xFFFFFFFF
                    )
                    packet = pack_audio_frame(
                        encoded,
                        seq=self._seq,
                        timestamp_ms=ts_ms,
                        channel=CHANNEL_DESKTOP,
                        codec=CODEC_OPUS,
                        flags=0,
                    )
                    self._broadcast_binary(packet)
            except (
                OSError,
                RuntimeError,
                ValueError,
                subprocess.SubprocessError,
            ) as exc:
                if not self._stop_event.is_set() and self.client_count > 0:
                    _log(f"capture/encode error: {exc}; retrying")
                    self._stop_event.wait(0.5)
            finally:
                self._capture_active.clear()
                self._close_active_capture()
                if encoder is not None:
                    with contextlib.suppress(Exception):
                        encoder.close()

    def start_background(self) -> threading.Thread:
        """Bind socket and start server + capture threads in background (useful for tests)."""
        srv = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        srv.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        srv.bind((self.host, self.port))
        srv.listen(16)
        srv.setblocking(False)
        self._server_sock = srv
        self._bound_port = int(srv.getsockname()[1])

        self._sink_init_thread = self._start_sink_setup()

        self._capture_thread = threading.Thread(
            target=self._capture_loop,
            name="hi0-audio-capture",
            daemon=True,
        )
        self._capture_thread.start()

        accept_thread = threading.Thread(
            target=self._accept_loop,
            name="hi0-audio-accept",
            daemon=True,
        )
        accept_thread.start()
        return accept_thread

    def _accept_loop(self) -> None:
        srv = self._server_sock
        if srv is None:
            return
        sel = selectors.DefaultSelector()
        sel.register(srv, selectors.EVENT_READ)
        try:
            while not self._stop_event.is_set():
                try:
                    events = sel.select(timeout=0.2)
                except (OSError, ValueError):
                    break
                for _key, _mask in events:
                    try:
                        conn, _addr = srv.accept()
                    except OSError:
                        continue
                    threading.Thread(
                        target=self._handle_client,
                        args=(conn,),
                        name="hi0-audio-client",
                        daemon=True,
                    ).start()
        finally:
            sel.close()
            with contextlib.suppress(OSError):
                srv.close()
            with self._clients_lock:
                remaining = list(self._clients)
                self._clients.clear()
                self._clients_snapshot = ()
                self._has_clients_event.clear()
            for client in remaining:
                client.close()
            self._close_active_capture()

    def run(self) -> int:
        accept_thread = self.start_background()
        _log(
            f"listening on ws://{self.host}:{self._bound_port}/ws "
            f"(sink={self.sink_name}, {self.sample_rate}Hz {self.channels}ch Opus {self.frame_duration_ms}ms)"
        )
        try:
            while not self._stop_event.is_set():
                self._stop_event.wait(0.5)
        finally:
            self.request_shutdown()
            accept_thread.join(timeout=2.0)
            if self._capture_thread is not None:
                self._capture_thread.join(timeout=2.0)
            if self._sink_init_thread is not None:
                self._sink_init_thread.join(timeout=1.0)
        return 0


def ensure_default_virtual_sink(sink_name: str = DEFAULT_SINK_NAME) -> bool:
    """Best-effort ensure the virtual sink is marked default in WirePlumber/PipeWire."""
    wpctl = _which("wpctl")
    if not wpctl:
        return False
    try:
        res = subprocess.run(
            [wpctl, "status"],
            check=False,
            capture_output=True,
            text=True,
            timeout=2.0,
        )
        if res.returncode != 0:
            return False
        for line in res.stdout.splitlines():
            if sink_name in line or "Hi0 Desktop Audio" in line:
                stripped = line.lstrip(" │├└─*")
                token = stripped.split(".", 1)[0].strip()
                if token.isdigit():
                    subprocess.run(
                        [wpctl, "set-default", token],
                        check=False,
                        stdout=subprocess.DEVNULL,
                        stderr=subprocess.DEVNULL,
                        timeout=2.0,
                    )
                    return True
    except (OSError, subprocess.SubprocessError):
        return False
    return False


class _AudioStreamerArgs:
    __slots__ = ("host", "port", "sink")

    def __init__(self) -> None:
        self.host: str = os.environ.get("HI0_AUDIO_HOST", DEFAULT_AUDIO_HOST)
        self.port: int = int(os.environ.get("HI0_AUDIO_PORT", str(DEFAULT_AUDIO_PORT)))
        self.sink: str = os.environ.get("HI0_AUDIO_SINK", DEFAULT_SINK_NAME)


_HELP_TEXT = """usage: audio_streamer.py [-h] [--host HOST] [--port PORT] [--sink SINK]

Hi0 guest PipeWire Opus audio WebSocket streamer

options:
  -h, --help   show this help message and exit
  --host HOST  Bind host address (default: 0.0.0.0)
  --port PORT  TCP port for audio WebSocket server (default: 48082)
  --sink SINK  PipeWire virtual sink name (default: hi0_virtual_sink)
"""


def _parse_args(argv: list[str] | None = None) -> _AudioStreamerArgs:
    tokens = list(sys.argv[1:] if argv is None else argv)
    args = _AudioStreamerArgs()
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

        if flag == "--host":
            args.host = value
        elif flag == "--port":
            try:
                args.port = int(value)
            except ValueError:
                sys.stderr.write(
                    f"error: argument {flag}: invalid int value: {value!r}\n"
                )
                raise SystemExit(2) from None
        elif flag == "--sink":
            args.sink = value
        else:
            sys.stderr.write(f"error: unrecognized arguments: {flag}\n")
            raise SystemExit(2)
    return args


def main(argv: list[str] | None = None) -> int:
    args = _parse_args(argv)
    streamer = DesktopAudioStreamer(host=args.host, port=args.port, sink_name=args.sink)

    def _handle_signal(_signum: int, _frame: object) -> None:
        streamer.request_shutdown()

    for sig in (signal.SIGTERM, signal.SIGINT, signal.SIGHUP):
        signal.signal(sig, _handle_signal)

    return streamer.run()


if __name__ == "__main__":
    raise SystemExit(main())
