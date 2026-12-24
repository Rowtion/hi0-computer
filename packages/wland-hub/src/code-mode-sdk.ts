/**
 * Hi0 Code Mode Guest SDKs & Supervisor Runner
 *
 * Zero-dependency Python (`hi0.py`) and Node ESM (`hi0.mjs`) SDKs injected per-run
 * into a private temp dir inside the Hi0 isolated Linux container. Every `hi0.*`
 * call travels over a per-run Unix domain socket -> supervisor stdio framing ->
 * Hi0 Hub Arbiter & execution kernel (zero open ports, works identically on
 * Apple Container, Docker, and WSL).
 */

export const CODE_MODE_RPC_PREFIX = '__HI0_RPC_REQ__';
export const CODE_MODE_STDOUT_PREFIX = '__HI0_STDOUT__';
export const CODE_MODE_STDERR_PREFIX = '__HI0_STDERR__';
export const CODE_MODE_RESULT_PREFIX = '__HI0_RESULT__';
export const CODE_MODE_EXIT_PREFIX = '__HI0_EXIT__';
export const CODE_MODE_READY_PREFIX = '__HI0_READY__';

export const HI0_PYTHON_SDK_SOURCE = String.raw`
import json
import os
import socket
import threading
import time

_SOCK_PATH = os.environ.get("HI0_RPC_SOCK", "")
_NEXT_ID = 0
_STATE_LOCK = threading.Lock()
_WRITE_LOCK = threading.Lock()
_RPC_SOCK = None
_READER_THREAD = None
_PENDING = {}
_MAX_RPC_FRAME_BYTES = 3_984_588  # 3.8 MiB pre-check below host 4 MiB NDJSON line cap
_MAX_RESULT_BYTES = 48 * 1024
_MAX_SPILL_PREVIEW_CHARS = 2000


class Hi0RpcError(RuntimeError):
    def __init__(self, message, code=None, data=None):
        super().__init__(message)
        self.code = code
        self.data = data


def _open_rpc_sock():
    if _SOCK_PATH.startswith("tcp://"):
        _hp = _SOCK_PATH[len("tcp://"):]
        _h, _p = _hp.rsplit(":", 1)
        s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        try:
            s.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
        except OSError:
            pass
        s.connect((_h, int(_p)))
        return s
    s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    s.connect(_SOCK_PATH)
    return s


def _fail_rpc_sock(sock, err):
    global _RPC_SOCK, _READER_THREAD
    to_fail = []
    with _STATE_LOCK:
        if _RPC_SOCK is sock:
            _RPC_SOCK = None
            _READER_THREAD = None
        for req_id in list(_PENDING.keys()):
            if _PENDING[req_id]["sock"] is sock:
                to_fail.append(_PENDING.pop(req_id))
    if sock is not None:
        try:
            sock.shutdown(socket.SHUT_RDWR)
        except OSError:
            pass
        try:
            sock.close()
        except Exception:
            pass
    for entry in to_fail:
        entry["error"] = err
        entry["event"].set()


def _rpc_reader_loop(sock):
    buf = bytearray()
    err = ConnectionError("RPC socket closed")
    try:
        while True:
            chunk = sock.recv(65536)
            if not chunk:
                break
            buf.extend(chunk)
            while True:
                nl = buf.find(b"\n")
                if nl == -1:
                    break
                raw_line = bytes(buf[:nl]).decode("utf-8", errors="replace").strip()
                del buf[: nl + 1]
                if not raw_line:
                    continue
                try:
                    resp = json.loads(raw_line)
                except Exception:
                    continue
                req_id = resp.get("id") if isinstance(resp, dict) else None
                if not req_id:
                    continue
                with _STATE_LOCK:
                    entry = _PENDING.pop(req_id, None)
                if entry is not None:
                    entry["resp"] = resp
                    entry["event"].set()
    except OSError as exc:
        err = ConnectionError(f"RPC socket closed: {exc}")
    finally:
        _fail_rpc_sock(sock, err)


def _ensure_rpc_sock():
    global _RPC_SOCK, _READER_THREAD
    with _STATE_LOCK:
        if _RPC_SOCK is not None:
            return _RPC_SOCK
    sock = _open_rpc_sock()
    reader = threading.Thread(target=_rpc_reader_loop, args=(sock,), daemon=True)
    with _STATE_LOCK:
        _RPC_SOCK = sock
        _READER_THREAD = reader
    reader.start()
    return sock


def _rpc(method, params=None):
    global _NEXT_ID
    if not _SOCK_PATH:
        raise Hi0RpcError("HI0_RPC_SOCK not configured")
    with _STATE_LOCK:
        _NEXT_ID += 1
        req_id = f"py_{os.getpid()}_{_NEXT_ID}"
    payload = (json.dumps({"id": req_id, "method": method, "params": params or {}}, ensure_ascii=False) + "\n").encode("utf-8")
    if len(payload) > _MAX_RPC_FRAME_BYTES:
        raise Hi0RpcError(
            f"RPC payload for {method} ({len(payload)} bytes) exceeds 3.8 MiB single-call limit; write large files directly via open() in /workspace or /projects instead.",
            code="PAYLOAD_TOO_LARGE",
        )
    entry = None
    for attempt in range(2):
        entry = {"event": threading.Event(), "resp": None, "error": None, "sock": None}
        with _WRITE_LOCK:
            sock = _ensure_rpc_sock()
            with _STATE_LOCK:
                if _RPC_SOCK is not sock:
                    sock = None
                else:
                    entry["sock"] = sock
                    _PENDING[req_id] = entry
            if sock is None:
                if attempt == 1:
                    raise ConnectionError("RPC socket closed")
                continue
            try:
                sock.sendall(payload)
                break
            except OSError as exc:
                with _STATE_LOCK:
                    _PENDING.pop(req_id, None)
                _fail_rpc_sock(sock, ConnectionError(f"RPC socket closed: {exc}"))
                if attempt == 1:
                    raise
    entry["event"].wait()
    if entry["error"] is not None:
        raise entry["error"]
    resp = entry["resp"]
    if resp is None:
        raise Hi0RpcError(f"Empty RPC response for {method}")
    if not resp.get("ok"):
        err = resp.get("error") or {}
        msg = err.get("message") if isinstance(err, dict) else str(err or "RPC failed")
        code = err.get("code") if isinstance(err, dict) else None
        raise Hi0RpcError(msg, code=code, data=resp.get("data"))
    return resp.get("data")


class _AppNamespace:
    def list(self):
        return _rpc("app_list", {})

    def launch(self, app, args=None, layout=None, bounds=None, include_observe=False, **extra):
        if isinstance(app, (list, tuple)):
            return self.open_sources(list(app))
        params = {"app": app, **extra}
        if args is not None:
            params["args"] = args
        if layout is not None:
            params["layout"] = layout
        if bounds is not None:
            params["bounds"] = bounds
        if include_observe:
            params["includeObserve"] = True
        return _rpc("app_launch", params)

    def open_sources(self, urls=None, replace_active=False, query=None, queries=None):
        """Open 2-6 complementary web URLs and/or search queries concurrently in side-by-side Niri stage columns without screen-flashing and return {'ok': True, 'sources': [...]} with each page's DOM summary."""
        if isinstance(urls, str):
            urls = [urls]
        params = {
            "urls": [str(u) for u in (urls or [])],
            "replaceActive": bool(replace_active),
        }
        if query is not None and str(query).strip():
            params["query"] = str(query).strip()
        if queries is not None:
            q_list = [queries] if isinstance(queries, str) else list(queries)
            params["queries"] = [str(q).strip() for q in q_list if str(q).strip()]
        return _rpc("__hi0_browser_open_sources__", params)

    def window(self, action, app=None, window_id=None, layout=None, bounds=None, url=None, **extra):
        params = {"action": action, **extra}
        if app is not None:
            params["app"] = app
        if window_id is not None:
            params["windowId"] = window_id
        if layout is not None:
            params["layout"] = layout
        if bounds is not None:
            params["bounds"] = bounds
        if url is not None:
            params["url"] = url
        return _rpc("app_window", params)

    def expose(self, name, port):
        """Register a named portless preview URL (http://<name>.hi0.localhost:<hubPort>) for a container server port."""
        return _rpc("__hi0_dev_port_expose__", {"name": str(name), "port": int(port)})

    def unexpose(self, name):
        """Remove a previously registered named portless preview alias."""
        return _rpc("__hi0_dev_port_unexpose__", {"name": str(name)})

    def allow_oauth_callback(self, port, ttl_sec=300):
        """Temporarily tunnel Host Browser OAuth redirects to http://localhost:<port>/* into container 127.0.0.1:<port>."""
        return _rpc("__hi0_oauth_callback__", {"port": int(port), "ttlSeconds": int(ttl_sec)})

    def revoke_oauth_callback(self, port):
        """Immediately revoke a temporary container OAuth loopback callback tunnel."""
        return _rpc("__hi0_oauth_callback__", {"port": int(port), "revoke": True})


class _UiNamespace:
    def observe(self, app=None, query=None, channel=None, max_nodes=80, fmt=None, **extra):
        params = {"maxNodes": max_nodes, **extra}
        if app is not None:
            params["app"] = app
        if query is not None:
            params["query"] = query
        if channel is not None:
            params["channel"] = channel
        if fmt is not None:
            params["format"] = fmt
        return _rpc("ui_observe", params)

    def snapshot(self, app=None, query=None, channel=None, max_nodes=80, **extra):
        """Compact line-oriented @e accessibility/DOM snapshot (~60% fewer tokens than JSON)."""
        return self.observe(app=app, query=query, channel=channel, max_nodes=max_nodes, fmt="compact", **extra)

    def act(self, action, ref=None, query=None, x=None, y=None, text=None, key=None, app=None, **extra):
        params = {"action": action, **extra}
        if ref is not None:
            params["ref"] = ref
        if query is not None:
            params["query"] = query
        if x is not None:
            params["x"] = x
        if y is not None:
            params["y"] = y
        if text is not None:
            params["text"] = text
        if key is not None:
            params["key"] = key
        if app is not None:
            params["app"] = app
        return _rpc("ui_act", params)

    def click(self, target=None, x=None, y=None, app=None, **extra):
        params = {"action": "click", **extra}
        if (
            isinstance(target, (int, float))
            and not isinstance(target, bool)
            and isinstance(x, (int, float))
            and not isinstance(x, bool)
            and (y is None or (isinstance(y, str) and app is None))
        ):
            params["x"] = target
            params["y"] = x
            if isinstance(y, str) and app is None:
                app = y
        elif isinstance(target, str):
            if target.startswith("@"):
                params["ref"] = target
            else:
                params["query"] = target
        elif isinstance(target, dict):
            params.update(target)
        if x is not None and "x" not in params:
            params["x"] = x
        if y is not None and "y" not in params:
            params["y"] = y
        if app is not None:
            params["app"] = app
        return _rpc("ui_act", params)

    def press(self, key, app=None, **extra):
        params = {"action": "press", "key": str(key), **extra}
        if app is not None:
            params["app"] = app
        return _rpc("ui_act", params)

    def fill(self, target, text, app=None, **extra):
        params = {"action": "fill", "text": text, **extra}
        if isinstance(target, str):
            if target.startswith("@"):
                params["ref"] = target
            else:
                params["query"] = target
        if app is not None:
            params["app"] = app
        return _rpc("ui_act", params)

    def click_text(self, query, app=None, window_id=None, **extra):
        """Locate and click a semantic control by visible label/name text in one call."""
        params = {"action": "click", "query": str(query), **extra}
        if app is not None:
            params["app"] = app
        if window_id is not None:
            params["windowId"] = window_id
        return _rpc("ui_act", params)

    def fill_label(self, query, text, app=None, window_id=None, **extra):
        """Locate and fill an input/combobox by visible label/placeholder text in one call."""
        params = {"action": "fill", "query": str(query), "text": str(text), **extra}
        if app is not None:
            params["app"] = app
        if window_id is not None:
            params["windowId"] = window_id
        return _rpc("ui_act", params)

    def type(self, text, clear=False, submit=False, press_enter=False, app=None, **extra):
        press_enter_extra = extra.pop("pressEnter", False)
        params = {"text": text, **extra}
        if clear:
            params["clear"] = True
        if submit or press_enter or press_enter_extra:
            params["submit"] = True
            params["pressEnter"] = True
        if app is not None:
            params["app"] = app
        return _rpc("ui_type", params)

    def pointer(self, action, **extra):
        return _rpc("ui_pointer", {"action": action, **extra})

    def wait(self, ms=500, **extra):
        # Pure delay sleeps locally with 0 RPC calls so scripts never burn RPC budget on pauses
        if not extra:
            try:
                delay_ms = max(0, min(30_000, int(ms)))
            except Exception:
                delay_ms = 500
            if delay_ms > 0:
                time.sleep(delay_ms / 1000.0)
            return {"waitedMs": delay_ms, "local": True}
        return _rpc("ui_wait", {"ms": ms, **extra})

    def screenshot(self, target=None, scope=None, app=None, save_as=None, region=None, **extra):
        resolved_target = target if target is not None else (scope if scope is not None else "desktop")
        params = {"target": resolved_target, **extra}
        if app is not None:
            params["app"] = app
        if save_as is not None:
            params["saveAs"] = save_as
        if region is not None:
            params["region"] = region
        return _rpc("ui_screenshot", params)

    def console(self, level=None, limit=50, clear=False, since_seq=None, target_id=None):
        params = {"limit": limit, "clear": bool(clear)}
        if level is not None:
            params["level"] = str(level)
        if since_seq is not None:
            params["sinceSeq"] = int(since_seq)
        if target_id is not None:
            params["targetId"] = str(target_id)
        return _rpc("__hi0_browser_console__", params)

    def network(self, failed_only=False, status_min=None, limit=50, clear=False, since_seq=None, target_id=None):
        params = {"failedOnly": bool(failed_only), "limit": limit, "clear": bool(clear)}
        if status_min is not None:
            params["statusMin"] = int(status_min)
        if since_seq is not None:
            params["sinceSeq"] = int(since_seq)
        if target_id is not None:
            params["targetId"] = str(target_id)
        return _rpc("__hi0_browser_network__", params)

    def dialogs(self, limit=20, clear=False, action=None, prompt_text=None, target_id=None):
        params = {"limit": limit, "clear": bool(clear)}
        if action is not None:
            params["action"] = str(action)
        if prompt_text is not None:
            params["promptText"] = str(prompt_text)
        if target_id is not None:
            params["targetId"] = str(target_id)
        return _rpc("__hi0_browser_dialogs__", params)

    def eval(self, expression, target_id=None, await_promise=True, app=None, window_id=None, cdp_port=None):
        params = {"expression": str(expression), "awaitPromise": bool(await_promise)}
        if target_id is not None:
            params["targetId"] = str(target_id)
        if app is not None:
            params["app"] = str(app)
        if window_id is not None:
            params["windowId"] = str(window_id)
        if cdp_port is not None:
            params["cdpPort"] = int(cdp_port)
        return _rpc("__hi0_browser_eval__", params)


class _FilesNamespace:
    def list(self, path="/workspace"):
        return _rpc("workspace_files", {"action": "list", "path": path})

    def read(self, path, max_bytes=None):
        params = {"action": "read", "path": path}
        if max_bytes is not None:
            params["maxBytes"] = max_bytes
        return _rpc("workspace_files", params)

    def write(self, path, content):
        return _rpc("workspace_files", {"action": "write", "path": path, "content": content})

    def edit(self, path, edits):
        return _rpc("workspace_files", {"action": "edit", "path": path, "edits": edits})

    def link_host_folder(self, host_path, name=None, reason=None):
        params = {"action": "link_host_folder", "hostPath": str(host_path)}
        if name is not None:
            params["name"] = str(name)
        if reason is not None:
            params["reason"] = str(reason)
        return _rpc("workspace_files", params)


class _DesktopNamespace:
    def list(self):
        """List all live desktop widgets currently pinned to the host wallpaper stage."""
        return _rpc("__hi0_desktop_customize__", {"action": "list"})

    def pin_widget(
        self,
        widget_or_id=None,
        kind=None,
        slot=None,
        tone=None,
        title=None,
        subtitle=None,
        badge=None,
        width=None,
        height=None,
        offset_x=None,
        offset_y=None,
        apps=None,
        items=None,
        html=None,
        ui=None,
        **extra,
    ):
        """Grow or update a live desktop widget on the host wallpaper stage."""
        params = {"action": "upsert_widget"}
        if isinstance(widget_or_id, dict):
            params.update(widget_or_id)
        elif widget_or_id is not None:
            params["id"] = str(widget_or_id)
        params.update(extra)
        if kind is not None:
            params["kind"] = str(kind)
        if slot is not None:
            params["slot"] = str(slot)
        if tone is not None:
            params["tone"] = str(tone)
        if title is not None:
            params["title"] = str(title)
        if subtitle is not None:
            params["subtitle"] = str(subtitle)
        if badge is not None:
            params["badge"] = str(badge)
        if width is not None:
            params["width"] = int(width)
        if height is not None:
            params["height"] = int(height)
        if offset_x is not None:
            params["offsetX"] = int(offset_x)
        if offset_y is not None:
            params["offsetY"] = int(offset_y)
        if apps is not None:
            params["apps"] = list(apps)
        if items is not None:
            params["items"] = list(items)
        if html is not None:
            params["html"] = str(html)
        if ui is not None:
            params["ui"] = ui
        if "kind" not in params:
            params["kind"] = "intelligent-ui" if "ui" in params else "feed-card"
        return _rpc("__hi0_desktop_customize__", params)

    def pin_ui(
        self,
        id_or_doc=None,
        ui=None,
        slot=None,
        tone=None,
        title=None,
        subtitle=None,
        badge=None,
        width=None,
        **extra,
    ):
        """Pin or update a native interactive hi0-ui component tree on the host desktop stage."""
        params = {"action": "upsert_widget", "kind": "intelligent-ui", **extra}
        doc = ui
        if isinstance(id_or_doc, dict) and ui is None:
            doc = id_or_doc
            if "id" in id_or_doc and "id" not in params:
                params["id"] = str(id_or_doc["id"])
        elif id_or_doc is not None:
            params["id"] = str(id_or_doc)
        if doc is None:
            raise ValueError("hi0.desktop.pin_ui requires a Hi0UiDocument dict (ui)")
        params["ui"] = doc
        resolved_slot = slot if slot is not None else (doc.get("slot") if isinstance(doc, dict) else None)
        resolved_tone = tone if tone is not None else (doc.get("tone") if isinstance(doc, dict) else None)
        if resolved_slot is not None:
            params["slot"] = str(resolved_slot)
        if resolved_tone is not None:
            params["tone"] = str(resolved_tone)
        if title is not None:
            params["title"] = str(title)
        if subtitle is not None:
            params["subtitle"] = str(subtitle)
        if badge is not None:
            params["badge"] = str(badge)
        if width is not None:
            params["width"] = int(width)
        return _rpc("__hi0_desktop_customize__", params)

    def remove(self, widget_id):
        """Remove a desktop widget by ID."""
        return _rpc("__hi0_desktop_customize__", {"action": "remove_widget", "id": str(widget_id)})

    def clear(self):
        """Remove all desktop widgets and return the host stage to Day-0 purity."""
        return _rpc("__hi0_desktop_customize__", {"action": "clear_widgets"})


app = _AppNamespace()
ui = _UiNamespace()
files = _FilesNamespace()
desktop = _DesktopNamespace()


def call(tool, params=None):
    return _rpc(tool, params or {})


def phase(title):
    """Record a clear milestone phase on Hi0 Dynamic Island."""
    return _rpc("__hi0_phase__", {"title": str(title)})


def deliver(path, title):
    """Publish a final user-facing deliverable into Hi0 Outputs Library with a human-readable title."""
    return _rpc("__hi0_deliver__", {"path": str(path), "title": str(title)})


def _spill_result_locally(raw_json, total_bytes):
    run_id = os.environ.get("HI0_RUN_ID", "").strip() or f"py_{os.getpid()}_{int(time.time() * 1000)}"
    safe_id = "".join(c if (c.isalnum() or c in "._-") else "_" for c in run_id).strip("._-")[:96] or f"py_{os.getpid()}"
    file_name = f"{safe_id}.json"
    if os.path.isdir("/workspace"):
        spill_dir = "/workspace/.hi0/tool-results"
        spilled_to = f"/workspace/.hi0/tool-results/{file_name}"
    else:
        spill_dir = os.path.join(os.getcwd(), ".hi0", "tool-results")
        spilled_to = f"/workspace/.hi0/tool-results/{file_name}"
    os.makedirs(spill_dir, exist_ok=True)
    target = os.path.join(spill_dir, file_name)
    tmp_path = os.path.join(spill_dir, f".{file_name}.{os.getpid()}.tmp")
    with open(tmp_path, "w", encoding="utf-8") as f:
        f.write(raw_json)
    os.replace(tmp_path, target)
    preview = raw_json if len(raw_json) <= _MAX_SPILL_PREVIEW_CHARS else raw_json[:_MAX_SPILL_PREVIEW_CHARS] + "..."
    return {
        "truncated": True,
        "spilledTo": spilled_to,
        "totalBytes": total_bytes,
        "preview": preview,
        "hint": f"Full unmodified JSON payload ({total_bytes} bytes) saved to {spilled_to}. Read slices with read_file or inspect with hi0_execute.",
    }


def result(value):
    """Set the concise structured return payload for hi0_execute."""
    try:
        raw = json.dumps(value, ensure_ascii=False, default=str)
    except Exception:
        value = str(value)
        raw = json.dumps(value, ensure_ascii=False)
    total_bytes = len(raw.encode("utf-8"))
    if total_bytes > _MAX_RESULT_BYTES and total_bytes > (_MAX_RPC_FRAME_BYTES - 65536):
        value = _spill_result_locally(raw, total_bytes)
    return _rpc("__hi0_result__", {"value": value})


def out_path(filename):
    """Resolve a writable output file path (/projects/<name> when in a linked project, else /workspace/out) and ensure parent dirs exist."""
    rel = str(filename or "").strip().lstrip("/")
    if not rel:
        raise ValueError("filename is required")
    cwd = os.getcwd()
    if cwd.startswith("/projects/"):
        base = cwd
    elif os.path.isdir("/workspace"):
        base = "/workspace/out"
    else:
        base = cwd
    full = os.path.normpath(os.path.join(base, rel))
    base_norm = os.path.normpath(base)
    if full != base_norm and not full.startswith(base_norm + os.sep):
        raise ValueError(f"Output path escapes base directory: {filename}")
    os.makedirs(os.path.dirname(full) or base_norm, exist_ok=True)
    return full
`;

export const HI0_JS_SDK_SOURCE = String.raw`
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';

const SOCK_PATH = process.env.HI0_RPC_SOCK || '';
const MAX_RPC_FRAME_BYTES = 3_984_588; // 3.8 MiB pre-check below host 4 MiB NDJSON line cap
const MAX_RESULT_BYTES = 48 * 1024;
const MAX_SPILL_PREVIEW_CHARS = 2000;
let nextId = 0;
let sharedSock = null;
let sharedBuf = '';
const pending = new Map();

function rejectAllPending(err) {
  for (const [, entry] of pending) {
    entry.reject(err);
  }
  pending.clear();
}

function getSharedSocket() {
  if (sharedSock && !sharedSock.destroyed) {
    sharedSock.ref();
    return sharedSock;
  }
  sharedBuf = '';
  const sock = SOCK_PATH.startsWith('tcp://')
    ? (() => {
        const u = new URL(SOCK_PATH);
        const s = net.createConnection({ host: u.hostname, port: Number(u.port) });
        s.setNoDelay(true);
        return s;
      })()
    : net.createConnection(SOCK_PATH);

  sock.on('data', (chunk) => {
    sharedBuf += chunk.toString('utf8');
    let nl = sharedBuf.indexOf('\n');
    while (nl !== -1) {
      const line = sharedBuf.slice(0, nl).trim();
      sharedBuf = sharedBuf.slice(nl + 1);
      if (line) {
        try {
          const resp = JSON.parse(line);
          const entry = pending.get(resp.id);
          if (entry) {
            pending.delete(resp.id);
            if (pending.size === 0) sock.unref();
            if (!resp.ok) {
              const msg = resp.error?.message || String(resp.error || 'RPC failed');
              const e = new Error(msg);
              e.code = resp.error?.code;
              entry.reject(e);
            } else {
              entry.resolve(resp.data);
            }
          }
        } catch {
          // Ignore malformed frame
        }
      }
      nl = sharedBuf.indexOf('\n');
    }
  });

  sock.on('error', (err) => {
    if (sharedSock === sock) sharedSock = null;
    rejectAllPending(err);
  });

  sock.on('close', () => {
    if (sharedSock === sock) sharedSock = null;
    if (pending.size > 0) {
      rejectAllPending(new Error('RPC socket closed before response'));
    }
  });

  sharedSock = sock;
  return sock;
}

function rpc(method, params = {}) {
  return new Promise((resolve, reject) => {
    if (!SOCK_PATH) {
      reject(new Error('HI0_RPC_SOCK not configured'));
      return;
    }
    const id = 'js_' + process.pid + '_' + (++nextId);
    let frame;
    try {
      frame = JSON.stringify({ id, method, params }) + '\n';
    } catch (err) {
      reject(err);
      return;
    }
    if (Buffer.byteLength(frame, 'utf8') > MAX_RPC_FRAME_BYTES) {
      const err = new Error(
        'RPC payload for ' +
          method +
          ' exceeds 3.8 MiB single-call limit; write large files directly via fs in /workspace or /projects instead.',
      );
      err.code = 'PAYLOAD_TOO_LARGE';
      reject(err);
      return;
    }
    const sock = getSharedSocket();
    pending.set(id, { resolve, reject });
    try {
      sock.write(frame);
    } catch (err) {
      pending.delete(id);
      if (pending.size === 0) sock.unref();
      reject(err);
    }
  });
}

const hi0 = {
  app: {
    list: () => rpc('app_list', {}),
    launch: (app, opts = {}) => {
      if (Array.isArray(app)) return rpc('__hi0_browser_open_sources__', { urls: app });
      if (typeof opts === 'string') return rpc('app_launch', { app, args: [opts] });
      if (Array.isArray(opts)) return rpc('app_launch', { app, args: opts });
      return rpc('app_launch', { app, ...opts });
    },
    openSources: (urls, opts = {}) => {
      if (urls && typeof urls === 'object' && !Array.isArray(urls)) {
        return rpc('__hi0_browser_open_sources__', urls);
      }
      return rpc('__hi0_browser_open_sources__', {
        urls: urls == null ? [] : Array.isArray(urls) ? urls : [urls],
        ...(opts || {}),
      });
    },
    open_sources: (urls, opts = {}) => {
      if (urls && typeof urls === 'object' && !Array.isArray(urls)) {
        return rpc('__hi0_browser_open_sources__', urls);
      }
      return rpc('__hi0_browser_open_sources__', {
        urls: urls == null ? [] : Array.isArray(urls) ? urls : [urls],
        ...(opts || {}),
      });
    },
    window: (action, opts = {}) => rpc('app_window', { action, ...opts }),
    expose: (name, port) => rpc('__hi0_dev_port_expose__', { name: String(name), port: Number(port) }),
    unexpose: (name) => rpc('__hi0_dev_port_unexpose__', { name: String(name) }),
    allowOAuthCallback: (port, opts = {}) =>
      rpc('__hi0_oauth_callback__', {
        port: Number(port),
        ...(typeof opts === 'number' ? { ttlSeconds: opts } : opts),
      }),
    revokeOAuthCallback: (port) =>
      rpc('__hi0_oauth_callback__', { port: Number(port), revoke: true }),
  },
  ui: {
    observe: (opts = {}) => rpc('ui_observe', typeof opts === 'string' ? { app: opts } : opts),
    snapshot: (opts = {}) =>
      rpc('ui_observe', { ...(typeof opts === 'string' ? { app: opts } : opts), format: 'compact' }),
    act: (action, opts = {}) => rpc('ui_act', { action, ...opts }),
    press: (key, opts = {}) =>
      rpc('ui_act', {
        action: 'press',
        key: String(key),
        ...(typeof opts === 'string' ? { app: opts } : opts),
      }),
    click: (target, opts = {}, extra = {}) => {
      if (typeof target === 'number' && typeof opts === 'number') {
        const rest = typeof extra === 'string' ? { app: extra } : (extra || {});
        return rpc('ui_act', { action: 'click', x: target, y: opts, ...rest });
      }
      const base = typeof target === 'string'
        ? (target.startsWith('@') ? { ref: target } : { query: target })
        : (target && typeof target === 'object' ? target : {});
      return rpc('ui_act', { action: 'click', ...base, ...opts });
    },
    fill: (target, text, opts = {}) => {
      const base = typeof target === 'string'
        ? (target.startsWith('@') ? { ref: target } : { query: target })
        : {};
      return rpc('ui_act', { action: 'fill', ...base, text, ...opts });
    },
    clickText: (query, opts = {}) => rpc('ui_act', { action: 'click', query: String(query), ...opts }),
    fillLabel: (query, text, opts = {}) => rpc('ui_act', { action: 'fill', query: String(query), text: String(text), ...opts }),
    type: (text, opts = {}) => {
      const submit = Boolean(opts.submit || opts.pressEnter || opts.press_enter);
      const { press_enter: _ignored, ...rest } = opts;
      return rpc('ui_type', {
        text,
        ...rest,
        ...(submit ? { submit: true, pressEnter: true } : {}),
      });
    },
    pointer: (action, opts = {}) => rpc('ui_pointer', { action, ...opts }),
    wait: async (ms = 500, opts = {}) => {
      if (!opts || Object.keys(opts).length === 0) {
        const delayMs = Math.max(0, Math.min(30000, Number(ms) || 0));
        if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
        return { waitedMs: delayMs, local: true };
      }
      return rpc('ui_wait', { ms, ...opts });
    },
    screenshot: (opts = {}) => {
      const target = opts.target ?? opts.scope ?? 'desktop';
      return rpc('ui_screenshot', { ...opts, target });
    },
    console: (opts = {}) => rpc('__hi0_browser_console__', typeof opts === 'string' ? { level: opts } : opts),
    network: (opts = {}) => rpc('__hi0_browser_network__', opts),
    dialogs: (opts = {}) => rpc('__hi0_browser_dialogs__', opts),
    eval: (expression, opts = {}) =>
      rpc('__hi0_browser_eval__', {
        expression: String(expression),
        ...(typeof opts === 'string' ? { targetId: opts } : opts),
      }),
  },
  files: {
    list: (path = '/workspace') => rpc('workspace_files', { action: 'list', path }),
    read: (path, opts = {}) => rpc('workspace_files', { action: 'read', path, ...opts }),
    write: (path, content) => rpc('workspace_files', { action: 'write', path, content }),
    edit: (path, edits) => rpc('workspace_files', { action: 'edit', path, edits }),
    linkHostFolder: (hostPath, opts = {}) => rpc('workspace_files', { action: 'link_host_folder', hostPath, ...opts }),
  },
  desktop: {
    list: () => rpc('__hi0_desktop_customize__', { action: 'list' }),
    pinWidget: (widgetOrId, opts = {}) => {
      const base =
        widgetOrId && typeof widgetOrId === 'object'
          ? { ...widgetOrId, ...opts }
          : { ...(widgetOrId ? { id: String(widgetOrId) } : {}), ...opts };
      if (!base.kind) {
        base.kind = base.ui ? 'intelligent-ui' : 'feed-card';
      }
      return rpc('__hi0_desktop_customize__', { action: 'upsert_widget', ...base });
    },
    pin_widget: (widgetOrId, opts = {}) => hi0.desktop.pinWidget(widgetOrId, opts),
    pinUi: (idOrDoc, uiOrOpts = {}, maybeOpts = {}) => {
      if (idOrDoc && typeof idOrDoc === 'object') {
        const doc = idOrDoc;
        return rpc('__hi0_desktop_customize__', {
          action: 'upsert_widget',
          kind: 'intelligent-ui',
          ...(doc.id ? { id: String(doc.id) } : {}),
          ...(doc.slot ? { slot: String(doc.slot) } : {}),
          ...(doc.tone ? { tone: String(doc.tone) } : {}),
          ...uiOrOpts,
          ui: doc,
        });
      }
      return rpc('__hi0_desktop_customize__', {
        action: 'upsert_widget',
        kind: 'intelligent-ui',
        ...(idOrDoc ? { id: String(idOrDoc) } : {}),
        ...maybeOpts,
        ui: uiOrOpts,
      });
    },
    pin_ui: (idOrDoc, uiOrOpts = {}, maybeOpts = {}) =>
      hi0.desktop.pinUi(idOrDoc, uiOrOpts, maybeOpts),
    remove: (widgetId) =>
      rpc('__hi0_desktop_customize__', { action: 'remove_widget', id: String(widgetId) }),
    clear: () => rpc('__hi0_desktop_customize__', { action: 'clear_widgets' }),
  },
  call: (tool, params = {}) => rpc(tool, params),
  phase: (title) => rpc('__hi0_phase__', { title: String(title) }),
  deliver: (path, title) => rpc('__hi0_deliver__', { path: String(path), title: String(title) }),
  result: (value) => {
    let safeValue = value;
    let raw;
    try {
      raw = JSON.stringify(value ?? null);
    } catch {
      safeValue = String(value);
      raw = JSON.stringify(safeValue);
    }
    const totalBytes = raw ? Buffer.byteLength(raw, 'utf8') : 0;
    if (totalBytes > MAX_RESULT_BYTES && totalBytes > MAX_RPC_FRAME_BYTES - 65536) {
      const rawRunId = (process.env.HI0_RUN_ID || '').trim() || ('js_' + process.pid + '_' + Date.now());
      const safeId = rawRunId.replace(/[^a-zA-Z0-9._-]+/g, '_').replace(/^[._-]+|[._-]+$/g, '').slice(0, 96) || ('js_' + process.pid);
      const fileName = safeId + '.json';
      const spillDir = fs.existsSync('/workspace')
        ? '/workspace/.hi0/tool-results'
        : path.join(process.cwd(), '.hi0', 'tool-results');
      const spilledTo = '/workspace/.hi0/tool-results/' + fileName;
      fs.mkdirSync(spillDir, { recursive: true });
      const targetPath = path.join(spillDir, fileName);
      const tmpPath = path.join(spillDir, '.' + fileName + '.' + process.pid + '.tmp');
      fs.writeFileSync(tmpPath, raw, 'utf8');
      fs.renameSync(tmpPath, targetPath);
      const preview = raw.length <= MAX_SPILL_PREVIEW_CHARS ? raw : raw.slice(0, MAX_SPILL_PREVIEW_CHARS) + '...';
      safeValue = {
        truncated: true,
        spilledTo,
        totalBytes,
        preview,
        hint: 'Full unmodified JSON payload (' + totalBytes + ' bytes) saved to ' + spilledTo + '. Read slices with read_file or inspect with hi0_execute.',
      };
    }
    return rpc('__hi0_result__', { value: safeValue });
  },
  outPath: (filename) => {
    const rel = String(filename || '').trim().replace(/^\/+/, '');
    if (!rel) throw new Error('filename is required');
    const cwd = process.cwd();
    const base = cwd.startsWith('/projects/')
      ? cwd
      : fs.existsSync('/workspace')
        ? '/workspace/out'
        : cwd;
    const baseNorm = path.resolve(base);
    const full = path.resolve(baseNorm, rel);
    if (full !== baseNorm && !full.startsWith(baseNorm + path.sep)) {
      throw new Error('Output path escapes base directory: ' + filename);
    }
    fs.mkdirSync(path.dirname(full), { recursive: true });
    return full;
  },
};

export default hi0;
export { hi0 };
`;

/**
 * Stateless persistent guest dispatcher (`guiuser` bare stdlib Python).
 * Keeps the container exec/wsl stdio channel open across hi0_execute calls to eliminate
 * 200-600ms shell spawn + supervisor startup latency, while ALWAYS spawning a brand-new
 * isolated OS child process per run (zero state pollution, zero fork deadlock risk).
 */
export const CODE_MODE_DISPATCHER_PY = String.raw`
import codecs
import glob
import json
import os
import shutil
import signal
import socket
import subprocess
import sys
import tempfile
import threading

RPC_PREFIX = "${CODE_MODE_RPC_PREFIX}"
STDOUT_PREFIX = "${CODE_MODE_STDOUT_PREFIX}"
STDERR_PREFIX = "${CODE_MODE_STDERR_PREFIX}"
EXIT_PREFIX = "${CODE_MODE_EXIT_PREFIX}"
READY_PREFIX = "${CODE_MODE_READY_PREFIX}"

out_lock = threading.Lock()
runs_lock = threading.Lock()
runs = {}
global_shutdown = threading.Event()


def emit(prefix, obj):
    data = (prefix + json.dumps(obj, ensure_ascii=False) + "\n").encode("utf-8", errors="replace")
    with out_lock:
        sys.stdout.buffer.write(data)
        sys.stdout.buffer.flush()


_stdin_buf = bytearray()


def _read_stdin_line():
    while True:
        nl = _stdin_buf.find(b"\n")
        if nl != -1:
            raw = bytes(_stdin_buf[: nl + 1])
            del _stdin_buf[: nl + 1]
            return raw
        try:
            chunk = os.read(0, 65536)
        except OSError:
            chunk = b""
        if not chunk:
            if _stdin_buf:
                raw = bytes(_stdin_buf)
                _stdin_buf.clear()
                return raw
            return b""
        _stdin_buf.extend(chunk)


def _kill_proc(proc):
    if proc is None:
        return
    try:
        if os.name != "nt":
            os.killpg(os.getpgid(proc.pid), signal.SIGKILL)
        else:
            proc.kill()
    except Exception:
        try:
            proc.kill()
        except Exception:
            pass


def _build_base_env(tpl_dir):
    env = os.environ.copy()
    env["PYTHONUTF8"] = "1"
    env["PYTHONIOENCODING"] = "utf-8"
    env["PYTHONUNBUFFERED"] = "1"
    user_apps = env.setdefault("HI0_USER_APPS_DIR", "/opt/hi0-apps/user")
    py_user_base = env.setdefault("PYTHONUSERBASE", os.path.join(user_apps, "python"))
    npm_prefix = env.setdefault("NPM_CONFIG_PREFIX", os.path.join(user_apps, "npm-global"))
    bun_install = env.setdefault("BUN_INSTALL", os.path.join(user_apps, "bun"))
    env.setdefault("PIPX_HOME", os.path.join(user_apps, "pipx"))
    env.setdefault("PIPX_BIN_DIR", os.path.join(user_apps, "bin"))
    env.setdefault("UV_TOOL_DIR", os.path.join(user_apps, "uv", "tools"))
    env.setdefault("UV_TOOL_BIN_DIR", os.path.join(user_apps, "bin"))
    env.setdefault("UV_CACHE_DIR", os.path.join(user_apps, "uv", "cache"))
    env.setdefault("PIP_USER", "1")
    env.setdefault("PIP_BREAK_SYSTEM_PACKAGES", "1")
    env.setdefault("UV_BREAK_SYSTEM_PACKAGES", "1")
    env.setdefault("R_LIBS_USER", os.path.join(user_apps, "R", "library"))

    extra_bins = [
        os.path.join(user_apps, "bin"),
        os.path.join(py_user_base, "bin"),
        os.path.join(npm_prefix, "bin"),
        os.path.join(bun_install, "bin"),
    ]
    cur_path_parts = [p for p in env.get("PATH", "").split(os.pathsep) if p]
    env["PATH"] = os.pathsep.join([p for p in extra_bins if p not in cur_path_parts] + cur_path_parts)

    py_site_dirs = sorted(glob.glob(os.path.join(py_user_base, "lib", "python*", "site-packages")))
    pp_parts = [tpl_dir] + [d for d in py_site_dirs if os.path.isdir(d)]
    prev_pp = env.get("PYTHONPATH", "")
    if prev_pp:
        pp_parts.extend([p for p in prev_pp.split(os.pathsep) if p and p not in pp_parts])
    env["PYTHONPATH"] = os.pathsep.join(pp_parts)

    npm_mods = os.path.join(npm_prefix, "lib", "node_modules")
    if os.path.isdir(npm_mods):
        prev_np = env.get("NODE_PATH", "")
        np_parts = [npm_mods] + ([p for p in prev_np.split(os.pathsep) if p and p != npm_mods] if prev_np else [])
        env["NODE_PATH"] = os.pathsep.join(np_parts)

    mpl_rc_path = os.path.join(tpl_dir, "matplotlibrc")
    if os.path.isfile(mpl_rc_path):
        env.setdefault("MATPLOTLIBRC", mpl_rc_path)
    return env


def _run_job(run_id, lang, code, cwd, tpl_dir, base_env, extra_env=None):
    run_dir = tempfile.mkdtemp(prefix="hi0-cm-")
    try:
        os.chmod(run_dir, 0o700)
    except OSError:
        pass
    sock_path = os.path.join(run_dir, "rpc.sock")
    run_shutdown = threading.Event()
    pending_lock = threading.Lock()
    state = {
        "proc": None,
        "shutdown": run_shutdown,
        "pending_lock": pending_lock,
        "pending": {},
        "conns": set(),
        "aborted": False,
    }
    with runs_lock:
        runs[run_id] = state

    def handle_rpc_conn(conn):
        conn_lock = threading.Lock()
        with pending_lock:
            state["conns"].add(conn)
        buf = bytearray()
        try:
            while not run_shutdown.is_set() and not global_shutdown.is_set():
                chunk = conn.recv(65536)
                if not chunk:
                    break
                buf.extend(chunk)
                while True:
                    nl = buf.find(b"\n")
                    if nl == -1:
                        break
                    raw = bytes(buf[:nl]).decode("utf-8", errors="replace").strip()
                    del buf[: nl + 1]
                    if not raw:
                        continue
                    req = json.loads(raw)
                    req_id = req.get("id")
                    if not req_id:
                        continue
                    with pending_lock:
                        state["pending"][req_id] = (conn, conn_lock)
                    framed_req = {
                        "id": req_id,
                        "runId": run_id,
                        "method": req.get("method"),
                        "params": req.get("params") if isinstance(req.get("params"), dict) else {},
                    }
                    emit(RPC_PREFIX, framed_req)
        except Exception:
            pass
        finally:
            with pending_lock:
                state["conns"].discard(conn)
            try:
                conn.close()
            except Exception:
                pass

    def rpc_server(srv):
        try:
            while not run_shutdown.is_set() and not global_shutdown.is_set():
                try:
                    conn, _ = srv.accept()
                except socket.timeout:
                    continue
                except OSError:
                    break
                threading.Thread(target=handle_rpc_conn, args=(conn,), daemon=True).start()
        finally:
            try:
                srv.close()
            except Exception:
                pass

    def stream_pipe(pipe, prefix):
        decoder = codecs.getincrementaldecoder("utf-8")(errors="replace")
        try:
            fd = pipe.fileno()
            while True:
                chunk = os.read(fd, 4096)
                if not chunk:
                    tail = decoder.decode(b"", final=True)
                    if tail:
                        emit(prefix, {"runId": run_id, "chunk": tail})
                    break
                text = decoder.decode(chunk, final=False)
                if text:
                    emit(prefix, {"runId": run_id, "chunk": text})
        except Exception:
            pass

    exit_code = -1
    try:
        if os.name != "nt" and hasattr(socket, "AF_UNIX"):
            srv = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
            srv.bind(sock_path)
            try:
                os.chmod(sock_path, 0o600)
            except OSError:
                pass
            rpc_endpoint = sock_path
        else:
            srv = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
            srv.bind(("127.0.0.1", 0))
            rpc_endpoint = f"tcp://127.0.0.1:{srv.getsockname()[1]}"
        srv.listen(32)
        srv.settimeout(0.25)
        threading.Thread(target=rpc_server, args=(srv,), daemon=True).start()

        env = base_env.copy()
        try:
            proxy_env_path = "/run/hi0-proxy.env"
            if os.path.isfile(proxy_env_path) and not os.path.islink(proxy_env_path):
                allowed_proxy_keys = {
                    "HI0_EGRESS_PROXY_URL",
                    "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY",
                    "http_proxy", "https_proxy", "all_proxy", "no_proxy",
                }
                with open(proxy_env_path, "r", encoding="utf-8", errors="ignore") as pf:
                    for raw_line in pf:
                        line = raw_line.strip()
                        if not line or line.startswith("#"):
                            continue
                        if line.startswith("export "):
                            line = line[len("export "):].strip()
                        if "=" not in line:
                            continue
                        pk, pv = line.split("=", 1)
                        pk = pk.strip()
                        if pk not in allowed_proxy_keys:
                            continue
                        pv = pv.strip()
                        if len(pv) >= 2 and pv[0] == pv[-1] and pv[0] in ("'", '"'):
                            pv = pv[1:-1]
                        if pv:
                            env[pk] = pv
        except OSError:
            pass
        if isinstance(extra_env, dict):
            for ek, ev in extra_env.items():
                if isinstance(ek, str) and isinstance(ev, str) and ek:
                    env[ek] = ev
        env["HI0_RPC_SOCK"] = rpc_endpoint
        env["HI0_RUN_ID"] = run_id

        work_cwd = cwd if os.path.isdir(cwd) else "/workspace" if os.path.isdir("/workspace") else run_dir

        if lang in ("js", "javascript", "node", "ts", "typescript"):
            js_dst = os.path.join(run_dir, "hi0.mjs")
            js_src = os.path.join(tpl_dir, "hi0.mjs")
            try:
                os.symlink(js_src, js_dst)
            except OSError:
                shutil.copyfile(js_src, js_dst)
            entry_path = os.path.join(run_dir, "script.mjs")
            stripped = code.strip()
            if stripped.startswith("export default "):
                stripped = stripped[len("export default "):].strip()
            is_fn_expr = stripped.startswith("async (") or stripped.startswith("async(") or stripped.startswith("async function")
            body = f"const __fn = ({stripped});\nconst __res = await __fn();" if is_fn_expr else f"const __res = await (async () => {{\n{code}\n}})();"
            wrapper = (
                "import hi0 from './hi0.mjs';\n"
                "globalThis.hi0 = hi0;\n"
                + body + "\n"
                "if (__res !== undefined) { await hi0.result(__res); }\n"
            )
            with open(entry_path, "w", encoding="utf-8") as f:
                f.write(wrapper)
            cmd = ["node", entry_path]
        else:
            user_path = os.path.join(run_dir, "user_script.py")
            with open(user_path, "w", encoding="utf-8") as f:
                f.write(code)
            cmd = [sys.executable, "-u", os.path.join(tpl_dir, "run_py.py"), user_path]

        if state["aborted"]:
            return

        proc = subprocess.Popen(
            cmd,
            cwd=work_cwd,
            env=env,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            start_new_session=(os.name != "nt"),
        )
        state["proc"] = proc
        if state["aborted"]:
            _kill_proc(proc)

        t_out = threading.Thread(target=stream_pipe, args=(proc.stdout, STDOUT_PREFIX), daemon=True)
        t_err = threading.Thread(target=stream_pipe, args=(proc.stderr, STDERR_PREFIX), daemon=True)
        t_out.start()
        t_err.start()

        exit_code = proc.wait()
        t_out.join(timeout=2.0)
        t_err.join(timeout=2.0)
    except Exception as exc:
        emit(STDERR_PREFIX, {"runId": run_id, "chunk": f"{exc}\n"})
        exit_code = 1
    finally:
        run_shutdown.set()
        proc = state.get("proc")
        if proc is not None and proc.poll() is None:
            _kill_proc(proc)
        with pending_lock:
            for c in list(state["conns"]):
                try:
                    c.close()
                except Exception:
                    pass
            state["conns"].clear()
            state["pending"].clear()
        with runs_lock:
            runs.pop(run_id, None)
        shutil.rmtree(run_dir, ignore_errors=True)
        emit(EXIT_PREFIX, {"runId": run_id, "exitCode": exit_code})


def main():
    raw_init = _read_stdin_line()
    if not raw_init:
        return
    init = json.loads(raw_init.decode("utf-8", errors="replace"))
    if init.get("type") == "shutdown":
        return

    tpl_dir = tempfile.mkdtemp(prefix="hi0-cm-tpl-")
    try:
        os.chmod(tpl_dir, 0o700)
    except OSError:
        pass
    try:
        with open(os.path.join(tpl_dir, "hi0.py"), "w", encoding="utf-8") as f:
            f.write(str(init.get("pySdk") or ""))
        with open(os.path.join(tpl_dir, "hi0.mjs"), "w", encoding="utf-8") as f:
            f.write(str(init.get("jsSdk") or ""))
        with open(os.path.join(tpl_dir, "run_py.py"), "w", encoding="utf-8") as f:
            f.write(
                "import hi0, sys\n"
                "with open(sys.argv[1], 'r', encoding='utf-8') as _f:\n"
                "    _src = _f.read()\n"
                "_ns = {'__name__': '__main__', '__file__': sys.argv[1], 'hi0': hi0}\n"
                "exec(compile(_src, sys.argv[1], 'exec'), _ns)\n"
            )
        try:
            with open(os.path.join(tpl_dir, "matplotlibrc"), "w", encoding="utf-8") as f:
                f.write("font.sans-serif: Noto Sans CJK JP, Noto Sans CJK SC, WenQuanYi Zen Hei, DejaVu Sans\naxes.unicode_minus: False\n")
        except OSError:
            pass

        base_env = _build_base_env(tpl_dir)
        emit(READY_PREFIX, {"ok": True})

        while True:
            raw = _read_stdin_line()
            if not raw:
                break
            line = raw.decode("utf-8", errors="replace").strip()
            if not line:
                continue
            try:
                msg = json.loads(line)
            except Exception:
                continue
            mtype = msg.get("type")
            if mtype == "shutdown":
                break
            if mtype == "run":
                run_id = str(msg.get("runId") or "")
                if not run_id:
                    continue
                lang = str(msg.get("language") or "python").lower()
                code = str(msg.get("code") or "")
                cwd = str(msg.get("cwd") or "/workspace")
                extra_env = msg.get("extraEnv") if isinstance(msg.get("extraEnv"), dict) else None
                threading.Thread(
                    target=_run_job,
                    args=(run_id, lang, code, cwd, tpl_dir, base_env, extra_env),
                    daemon=True,
                ).start()
            elif mtype == "abort":
                run_id = str(msg.get("runId") or "")
                with runs_lock:
                    st = runs.get(run_id)
                if st is not None:
                    st["aborted"] = True
                    st["shutdown"].set()
                    _kill_proc(st.get("proc"))
            elif mtype == "rpc_reply":
                run_id = str(msg.get("runId") or "")
                req_id = msg.get("id")
                if not run_id or not req_id:
                    continue
                with runs_lock:
                    st = runs.get(run_id)
                if st is None:
                    continue
                with st["pending_lock"]:
                    entry = st["pending"].pop(req_id, None)
                if entry is not None:
                    conn, conn_lock = entry
                    reply_obj = {k: v for k, v in msg.items() if k not in ("type", "runId")}
                    try:
                        data = (json.dumps(reply_obj, ensure_ascii=False) + "\n").encode("utf-8")
                        with conn_lock:
                            conn.sendall(data)
                    except Exception:
                        try:
                            conn.close()
                        except Exception:
                            pass
    finally:
        global_shutdown.set()
        with runs_lock:
            active = list(runs.values())
        for st in active:
            st["aborted"] = True
            st["shutdown"].set()
            _kill_proc(st.get("proc"))
        shutil.rmtree(tpl_dir, ignore_errors=True)


if __name__ == "__main__":
    main()
`;

const HI0_SDK_BASE_QUICK_REFERENCE = `
hi0 SDK (pre-imported in hi0_execute for both Python and JavaScript):
  hi0.phase(title)                                     # Record milestone chapter on Hi0 Dynamic Island
  hi0.deliver(path, title)                             # Publish final user-facing deliverable to Hi0 Outputs Library (human title!)
  hi0.result(value)                                    # Return concise structured summary (JS can also just \`return value\`)
  hi0.app.list()                                       # Live windows[{windowId, appId, title, ...}], installed apps, linkedFolders, devPorts
  hi0.app.launch(app, args?, layout?, bounds?)         # Launch app/URL/file ("maximize"|"left"|"right"|"center")
  hi0.app.open_sources(urls?, query=?, queries=?)      # Open 2-6 URLs and/or search queries concurrently in parallel Niri columns without viewport flashing (JS: openSources)
  hi0.app.window(action, app?, windowId?, layout?)     # focus|close|minimize|maximize|bounds|navigate|list (accepts @w1 short refs!)
  hi0.app.expose(name, port) / hi0.app.unexpose(name)  # Bind/remove named preview URL \`http://<name>.hi0.localhost:<hubPort>\` for a container dev server
  hi0.app.allow_oauth_callback(port, ttl_sec=300)      # Tunnel Host Browser \`http://localhost:<port>/*\` OAuth callbacks safely into container \`127.0.0.1:<port>\` (JS: allowOAuthCallback / revokeOAuthCallback)
  hi0.ui.snapshot(app?, query?, channel?, max_nodes?)  # Compact line-oriented @e text snapshot (~60% fewer tokens; preferred for LLM inspection!)
  hi0.ui.observe(app?, query?, channel?, maxNodes?)    # Structured JSON accessibility/DOM tree (filter inside script — never dump raw tree to LLM!)
  hi0.ui.click(target_or_x, y?, app?)                  # Click an @e ref, visible text label, or logical coords (x, y) positionally or via x=, y=
  hi0.ui.click_text(query, app?, window_id?)           # Explicit alias to locate and click a semantic control by visible label/text (JS: clickText)
  hi0.ui.fill(target_or_ref, text, app?)               # Fill input field by @e ref or visible label/placeholder text
  hi0.ui.fill_label(query, text, app?, window_id?)     # Explicit alias to locate and fill an input/combobox by visible label (JS: fillLabel)
  hi0.out_path(filename)                               # Writable output path (/projects/<name> when in a linked project, else /workspace/out); creates parent dirs (JS: outPath)
  hi0.ui.press(key, app?) / hi0.ui.act("press", key=...) # Send key/shortcut ("ArrowLeft", "Return", "Tab", "Escape", "Ctrl+c", "Ctrl+s")
  hi0.ui.type(text, clear?, submit?, app?)             # Type UTF-8 text into focused control (accepts submit=True or press_enter=True / pressEnter: true)
  hi0.ui.pointer("drag", x=100, y=200, endX=300, endY=400, app?)  # Drag from (x,y) to (endX,endY); also "move"|"click"|"dblclick"|"right_click"|"wheel"|"key"|"stroke"
  hi0.ui.screenshot(target="desktop", app?, region?)   # Capture desktop or window screenshot (accepts target= or scope=)
  hi0.ui.eval(js_expr, target_id?, await_promise?)     # Evaluate JS expression in active browser page via CDP & return value directly (DOM, localStorage, <canvas> state in 1ms!)
  hi0.ui.console(level?, limit?, clear?)               # Read live browser console/exception logs (level="error"|"warning"|"all")
  hi0.ui.network(failed_only?, status_min?, limit?)    # Read live browser HTTP/network entries and failures (4xx/5xx/net errors)
  hi0.ui.dialogs(limit?, action?, prompt_text?)        # Read auto-handled alert/confirm/prompt logs or set policy ("dismiss"|"accept")
  hi0.ui.wait(ms)                                      # Pure delay sleeps locally (0 RPC cost!); pass settled=True / text="..." / window="..." for conditional wait
  hi0.files.list/read/write/edit/link_host_folder(...) # Or use native open()/fs directly on /workspace or linked /projects/<name>!
  hi0.desktop.list/pin_ui/pin_widget/remove/clear(...) # Grow, update, or clear live desktop widgets ("intelligent-ui", "system-stats", "feed-card", etc.) on the host wallpaper stage
`.trim();

export function getSdkQuickReference(): string {
  return HI0_SDK_BASE_QUICK_REFERENCE;
}
