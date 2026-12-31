/**
 * Guest-side Python `stream_pipe` helper interpolated into `CODE_MODE_DISPATCHER_PY`.
 *
 * Reads child stdout/stderr in 64 KiB blocks, coalesces immediately available live bytes
 * up to a 64 KiB per-stream live budget, then drains remaining bytes until EOF while
 * maintaining a fixed-size 24 KiB raw UTF-8 trailing byte ring buffer. On EOF of a
 * truncated stream, emits one final frame with a line-bounded truncation marker and the
 * decoded tail so the host preserves at least 6,000 trailing characters (including
 * multi-byte UTF-8 sequences split across read boundaries) without flooding the bridge.
 */
export const CODE_MODE_STREAM_PIPE_PY = String.raw`
_STREAM_READ_BYTES = 65536
_STREAM_LIVE_BUDGET_BYTES = 65536
_STREAM_TAIL_BYTES = 24576


def _stream_pipe(pipe, prefix, run_id):
    decoder = codecs.getincrementaldecoder("utf-8")(errors="replace")
    live_bytes = 0
    suppressed = 0
    truncated = False
    tail_chunks = deque()
    tail_len = 0
    use_select = os.name != "nt"

    def push_tail(data):
        nonlocal tail_len
        n = len(data)
        if n >= _STREAM_TAIL_BYTES:
            tail_chunks.clear()
            tail_chunks.append(data)
            tail_len = n
            return
        tail_chunks.append(data)
        tail_len += n
        while len(tail_chunks) > 1 and tail_len - len(tail_chunks[0]) >= _STREAM_TAIL_BYTES:
            tail_len -= len(tail_chunks.popleft())

    try:
        fd = pipe.fileno()
        while True:
            chunk = os.read(fd, _STREAM_READ_BYTES)
            if not chunk:
                if truncated:
                    raw = b"".join(tail_chunks)
                    if len(raw) > _STREAM_TAIL_BYTES:
                        raw = raw[-_STREAM_TAIL_BYTES:]
                    skip = 0
                    while skip < 3 and skip < len(raw) and (raw[skip] & 0xC0) == 0x80:
                        skip += 1
                    tail_text = raw[skip:].decode("utf-8", errors="replace")
                    emit(
                        prefix,
                        {
                            "runId": run_id,
                            "chunk": f"\n...[truncated {suppressed} bytes]...\n{tail_text}",
                        },
                    )
                else:
                    tail = decoder.decode(b"", final=True)
                    if tail:
                        emit(prefix, {"runId": run_id, "chunk": tail})
                break
            push_tail(chunk)
            if truncated:
                suppressed += len(chunk)
                continue
            rem = _STREAM_LIVE_BUDGET_BYTES - live_bytes
            parts = []
            while True:
                if len(chunk) <= rem:
                    parts.append(chunk)
                    live_bytes += len(chunk)
                    rem -= len(chunk)
                    if not use_select or rem <= 0 or not select.select([fd], [], [], 0)[0]:
                        break
                    chunk = os.read(fd, _STREAM_READ_BYTES)
                    if not chunk:
                        break
                    push_tail(chunk)
                else:
                    if rem > 0:
                        parts.append(chunk[:rem])
                        live_bytes += rem
                    suppressed += len(chunk) - rem
                    truncated = True
                    break
            if parts:
                text = decoder.decode(b"".join(parts), final=False)
                if text:
                    emit(prefix, {"runId": run_id, "chunk": text})
    except Exception:
        pass
`;
