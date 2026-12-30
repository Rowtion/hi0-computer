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

/**
 * Tiny (~320-byte) stdin bootstrapper passed via `python3 -u -c` so spawning the
 * persistent Code Mode supervisor never exceeds Windows' 32 KiB `CreateProcess`
 * command-line limit (neither in local tests nor through `wsl.exe` in production).
 * Reads the single initial JSON `init` line from raw fd 0 and passes both the
 * parsed `init` object and any read-ahead bytes directly into `CODE_MODE_DISPATCHER_PY`.
 */
export const CODE_MODE_BOOTSTRAP_PY =
  'import json,os\n' +
  'b=bytearray()\n' +
  'while True:\n' +
  " i=b.find(b'\\n')\n" +
  ' if i>=0:break\n' +
  ' c=os.read(0,65536)\n' +
  ' if not c:break\n' +
  ' b.extend(c)\n' +
  'if b:\n' +
  " i=b.find(b'\\n')\n" +
  " l,r=(bytes(b[:i]),bytes(b[i+1:])) if i>=0 else (bytes(b),b'')\n" +
  " m=json.loads(l.decode('utf-8','replace'))\n" +
  " s=m.get('dispatcherPy')\n" +
  ' if isinstance(s,str) and s:\n' +
  "  exec(compile(s,'<hi0-cm>','exec'),{'__name__':'__main__','_HI0_INIT_MSG':m,'_HI0_STDIN_PREBUF':r})\n";

export const HI0_PYTHON_SDK_SOURCE = String.raw`
import json
import os
import socket
import threading
import time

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
    sock_path = os.environ.get("HI0_RPC_SOCK", "")
    if not sock_path:
        raise Hi0RpcError("HI0_RPC_SOCK not configured")
    if sock_path.startswith("tcp://"):
        _hp = sock_path[len("tcp://"):]
        _h, _p = _hp.rsplit(":", 1)
        s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        try:
            s.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
        except OSError:
            pass
        s.connect((_h, int(_p)))
        return s
    s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    s.connect(sock_path)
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
    if not os.environ.get("HI0_RPC_SOCK", ""):
        raise Hi0RpcError("HI0_RPC_SOCK not configured")
    with _STATE_LOCK:
        _NEXT_ID += 1
        req_id = f"py_{os.getpid()}_{_NEXT_ID}"
    frame_obj = {"id": req_id, "method": method, "params": params or {}}
    run_token = os.environ.get("HI0_RUN_TOKEN", "")
    if run_token:
        frame_obj["runId"] = os.environ.get("HI0_RUN_ID", "")
        frame_obj["token"] = run_token
    payload = (json.dumps(frame_obj, ensure_ascii=False) + "\n").encode("utf-8")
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

    def batch(self, steps, stop_on_error=True):
        """Execute a compact multi-step UI action sequence in one Hub round-trip with per-step elapsed_ms, pre-step assertions, and fail-fast abort."""
        normalized = []
        for raw in list(steps)[:20]:
            if not isinstance(raw, dict):
                continue
            step_copy = dict(raw)
            action = str(step_copy.pop("action", "click"))
            nested_params = step_copy.pop("params", None)
            params = dict(nested_params) if isinstance(nested_params, dict) else {}
            entry = {"action": action}
            for akey in (
                "id",
                "assertBefore",
                "assertUrlContains",
                "assert_url_contains",
                "assertTitleContains",
                "assert_title_contains",
                "assertRef",
                "assert_ref",
                "requireNoActiveDialog",
                "settleMs",
                "settle_ms",
            ):
                if akey in step_copy:
                    entry[akey] = step_copy.pop(akey)
            for k, v in step_copy.items():
                if k not in params:
                    params[k] = v
            entry["params"] = params
            normalized.append(entry)
        return _rpc("__hi0_ui_batch__", {"steps": normalized, "stopOnError": bool(stop_on_error)})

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
    out_raw = raw
    if total_bytes > _MAX_RESULT_BYTES and total_bytes > (_MAX_RPC_FRAME_BYTES - 65536):
        value = _spill_result_locally(raw, total_bytes)
        out_raw = json.dumps(value, ensure_ascii=False)
    result_path = os.environ.get("HI0_RESULT_PATH", "")
    if result_path:
        tmp_path = f"{result_path}.{os.getpid()}.{threading.get_ident()}.tmp"
        fd = os.open(tmp_path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        try:
            f = os.fdopen(fd, "w", encoding="utf-8")
        except Exception:
            os.close(fd)
            raise
        try:
            with f:
                f.write(out_raw)
        except Exception:
            try:
                os.unlink(tmp_path)
            except OSError:
                pass
            raise
        os.replace(tmp_path, result_path)
        return {"recorded": True}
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
  const sockPath = process.env.HI0_RPC_SOCK || '';
  if (!sockPath) {
    throw new Error('HI0_RPC_SOCK not configured');
  }
  sharedBuf = '';
  const sock = sockPath.startsWith('tcp://')
    ? (() => {
        const u = new URL(sockPath);
        const s = net.createConnection({ host: u.hostname, port: Number(u.port) });
        s.setNoDelay(true);
        return s;
      })()
    : net.createConnection(sockPath);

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
    if (!process.env.HI0_RPC_SOCK) {
      reject(new Error('HI0_RPC_SOCK not configured'));
      return;
    }
    const id = 'js_' + process.pid + '_' + (++nextId);
    let frame;
    try {
      const frameObj = { id, method, params };
      const runToken = process.env.HI0_RUN_TOKEN || '';
      if (runToken) {
        frameObj.runId = process.env.HI0_RUN_ID || '';
        frameObj.token = runToken;
      }
      frame = JSON.stringify(frameObj) + '\n';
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
    batch: async (steps = [], opts = {}) => {
      const stopOnError =
        typeof opts === 'boolean'
          ? opts
          : opts && typeof opts === 'object'
            ? opts.stopOnError !== undefined
              ? opts.stopOnError !== false
              : opts.stop_on_error !== undefined
                ? opts.stop_on_error !== false
                : true
            : true;
      const rawSteps = Array.isArray(steps) ? steps.slice(0, 20) : [];
      const assertionKeys = [
        'id',
        'assertBefore',
        'assertUrlContains',
        'assert_url_contains',
        'assertTitleContains',
        'assert_title_contains',
        'assertRef',
        'assert_ref',
        'requireNoActiveDialog',
        'settleMs',
        'settle_ms',
      ];
      const reservedKeys = new Set(['action', 'params', ...assertionKeys]);
      const normalized = [];
      for (const raw of rawSteps) {
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
        const action = String(raw.action || 'click');
        const params =
          raw.params && typeof raw.params === 'object' && !Array.isArray(raw.params)
            ? { ...raw.params }
            : {};
        const entry = { action };
        for (const akey of assertionKeys) {
          if (Object.prototype.hasOwnProperty.call(raw, akey) && raw[akey] !== undefined) {
            entry[akey] = raw[akey];
          }
        }
        for (const [k, v] of Object.entries(raw)) {
          if (!reservedKeys.has(k) && !(k in params)) {
            params[k] = v;
          }
        }
        entry.params = params;
        normalized.push(entry);
      }
      return rpc('__hi0_ui_batch__', { steps: normalized, stopOnError });
    },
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
    if (raw === undefined) {
      safeValue = null;
      raw = 'null';
    }
    const totalBytes = Buffer.byteLength(raw, 'utf8');
    let outRaw = raw;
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
      outRaw = JSON.stringify(safeValue);
    }
    const resultPath = process.env.HI0_RESULT_PATH || '';
    if (resultPath) {
      const tmpPath = resultPath + '.' + process.pid + '.' + Math.random().toString(36).slice(2, 10) + '.tmp';
      try {
        fs.writeFileSync(tmpPath, outRaw, { encoding: 'utf8', mode: 0o600 });
        fs.renameSync(tmpPath, resultPath);
      } catch (err) {
        try { fs.unlinkSync(tmpPath); } catch {}
        throw err;
      }
      return Promise.resolve({ recorded: true });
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
import array
import codecs
from collections import deque
import glob
import hmac
import json
import os
import secrets
import select
import selectors
import shutil
import signal
import socket
import stat
import struct
import subprocess
import sys
import tempfile
import threading
import time

RPC_PREFIX = "${CODE_MODE_RPC_PREFIX}"
STDOUT_PREFIX = "${CODE_MODE_STDOUT_PREFIX}"
STDERR_PREFIX = "${CODE_MODE_STDERR_PREFIX}"
RESULT_PREFIX = "${CODE_MODE_RESULT_PREFIX}"
EXIT_PREFIX = "${CODE_MODE_EXIT_PREFIX}"
READY_PREFIX = "${CODE_MODE_READY_PREFIX}"
_MAX_RPC_FRAME_BYTES = 3_984_588

out_lock = threading.Lock()
runs_lock = threading.Lock()
runs = {}
global_shutdown = threading.Event()

_proxy_env_lock = threading.Lock()
_proxy_env_cache_key = None
_proxy_env_cache_val = {}
_ALLOWED_PROXY_KEYS = {
    "HI0_EGRESS_PROXY_URL",
    "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY",
    "http_proxy", "https_proxy", "all_proxy", "no_proxy",
}

_ZYGOTE_PY_SOURCE = """import array
import atexit
import json
import os
import select
import signal
import socket
import sys
import traceback
import hi0


def _close_extra_fds(keep_max=2):
    for fd_dir in ("/proc/self/fd", "/dev/fd"):
        if os.path.isdir(fd_dir):
            try:
                open_fds = [int(name) for name in os.listdir(fd_dir) if name.isdigit()]
            except OSError:
                open_fds = []
            for fd in open_fds:
                if fd > keep_max:
                    try:
                        os.close(fd)
                    except OSError:
                        pass
            return
    os.closerange(keep_max + 1, 256)


def _recv_request(sock):
    fds = array.array("i")
    cmsg_len = socket.CMSG_SPACE(2 * fds.itemsize)
    msg, ancdata, _flags, _addr = sock.recvmsg(1, cmsg_len)
    if not msg:
        return None, None
    for cmsg_level, cmsg_type, cmsg_data in ancdata:
        if cmsg_level == socket.SOL_SOCKET and cmsg_type == socket.SCM_RIGHTS:
            fds.frombytes(cmsg_data[: len(cmsg_data) - (len(cmsg_data) % fds.itemsize)])
    if len(fds) < 2:
        for fd in fds:
            try:
                os.close(fd)
            except OSError:
                pass
        return None, None
    buf = bytearray()
    while True:
        nl = buf.find(b"\\n")
        if nl != -1:
            raw = bytes(buf[:nl])
            break
        chunk = sock.recv(65536)
        if not chunk:
            for fd in fds:
                try:
                    os.close(fd)
                except OSError:
                    pass
            return None, None
        buf.extend(chunk)
    return json.loads(raw.decode("utf-8", errors="replace")), fds


def main():
    sock_path = sys.argv[1]
    sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    sock.connect(sock_path)
    wake_r, wake_w = os.pipe()
    os.set_blocking(wake_r, False)
    os.set_blocking(wake_w, False)

    def _sigchld_handler(_signum, _frame):
        pass

    signal.signal(signal.SIGCHLD, _sigchld_handler)
    signal.set_wakeup_fd(wake_w, warn_on_full_buffer=False)

    def _drain_wakeup():
        while True:
            try:
                data = os.read(wake_r, 4096)
                if not data:
                    break
            except BlockingIOError:
                break
            except OSError:
                break

    def _reap_children():
        while True:
            try:
                reaped_pid, status = os.waitpid(-1, os.WNOHANG)
            except ChildProcessError:
                break
            if reaped_pid <= 0:
                break
            exit_code = os.waitstatus_to_exitcode(status)
            sock.sendall((json.dumps({"pid": reaped_pid, "exitCode": exit_code}) + "\\n").encode("utf-8"))

    try:
        while True:
            try:
                readable, _, _ = select.select([sock, wake_r], [], [])
            except InterruptedError:
                continue
            if wake_r in readable:
                _drain_wakeup()
                _reap_children()
            if sock in readable:
                meta, fds = _recv_request(sock)
                if meta is None or fds is None:
                    break
                out_w, err_w = fds[0], fds[1]
                try:
                    pid = os.fork()
                except OSError:
                    for fd in fds:
                        try:
                            os.close(fd)
                        except OSError:
                            pass
                    raise
                if pid == 0:
                    try:
                        signal.set_wakeup_fd(-1)
                    except Exception:
                        pass
                    try:
                        signal.signal(signal.SIGCHLD, signal.SIG_DFL)
                    except Exception:
                        pass
                    try:
                        os.setsid()
                    except OSError:
                        pass
                    try:
                        signal.signal(signal.SIGPIPE, signal.SIG_DFL)
                    except Exception:
                        pass
                    try:
                        devnull_fd = os.open(os.devnull, os.O_RDONLY)
                        os.dup2(devnull_fd, 0)
                        if devnull_fd > 2:
                            os.close(devnull_fd)
                    except OSError:
                        pass
                    os.dup2(out_w, 1)
                    os.dup2(err_w, 2)
                    try:
                        sock.close()
                    except Exception:
                        pass
                    for fd in (wake_r, wake_w):
                        if fd > 2:
                            try:
                                os.close(fd)
                            except OSError:
                                pass
                    for fd in fds:
                        if fd > 2:
                            try:
                                os.close(fd)
                            except OSError:
                                pass
                    _close_extra_fds(2)
                    code_exit = 0
                    try:
                        work_cwd = meta.get("cwd") or "/"
                        os.chdir(work_cwd)
                        run_env = meta.get("env") or {}
                        os.environ.clear()
                        os.environ.update(run_env)
                        user_path = meta["userPath"]
                        sys.argv = [user_path]
                        with open(user_path, "r", encoding="utf-8") as _f:
                            _src = _f.read()
                        _ns = {"__name__": "__main__", "__file__": user_path, "hi0": hi0}
                        exec(compile(_src, user_path, "exec"), _ns)
                    except SystemExit as _se:
                        if _se.code is None:
                            code_exit = 0
                        elif isinstance(_se.code, int):
                            code_exit = _se.code
                        else:
                            try:
                                sys.stderr.write(str(_se.code) + "\\n")
                            except Exception:
                                pass
                            code_exit = 1
                    except BaseException:
                        traceback.print_exc()
                        code_exit = 1
                    finally:
                        try:
                            atexit._run_exitfuncs()
                        except Exception:
                            pass
                        try:
                            sys.stdout.flush()
                        except Exception:
                            pass
                        try:
                            sys.stderr.flush()
                        except Exception:
                            pass
                        os._exit(code_exit)
                for fd in fds:
                    try:
                        os.close(fd)
                    except OSError:
                        pass
                sock.sendall((json.dumps({"reqId": meta.get("reqId"), "pid": pid}) + "\\n").encode("utf-8"))
    finally:
        try:
            signal.set_wakeup_fd(-1)
        except Exception:
            pass
        for fd in (wake_r, wake_w):
            try:
                os.close(fd)
            except OSError:
                pass
        try:
            sock.close()
        except Exception:
            pass


if __name__ == "__main__":
    main()
"""

_STANDBY_NODE_SOURCE = """import { closeSync, writeSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import hi0 from './hi0.mjs';

globalThis.hi0 = hi0;

let buf = '';
let started = false;

async function runDescriptor(rawLine) {
  started = true;
  process.stdin.pause();
  process.stdin.destroy();
  let desc;
  try {
    desc = JSON.parse(rawLine);
  } catch (err) {
    console.error(err);
    process.exitCode = 1;
    return;
  }
  try {
    const nextEnv = desc.env || {};
    for (const k of Object.keys(process.env)) {
      if (!Object.prototype.hasOwnProperty.call(nextEnv, k)) {
        delete process.env[k];
      }
    }
    for (const [k, v] of Object.entries(nextEnv)) {
      process.env[k] = String(v);
    }
    if (desc.cwd) {
      process.chdir(desc.cwd);
    }
    await import(pathToFileURL(desc.entryPath).href);
  } catch (err) {
    console.error(err);
    process.exitCode = 1;
  }
}

process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  if (started) return;
  buf += chunk;
  const nl = buf.indexOf('\\n');
  if (nl !== -1) {
    const line = buf.slice(0, nl).trim();
    if (line) {
      void runDescriptor(line);
    } else {
      started = true;
      process.stdin.pause();
      process.stdin.destroy();
    }
  }
});
process.stdin.on('end', () => {
  if (started) return;
  const line = buf.trim();
  if (line) {
    void runDescriptor(line);
  }
});
const readyFdRaw = process.env.HI0_STANDBY_READY_FD;
delete process.env.HI0_STANDBY_READY_FD;
const readyFd = readyFdRaw ? Number(readyFdRaw) : NaN;
if (Number.isInteger(readyFd) && readyFd >= 3) {
  try {
    writeSync(readyFd, '__HI0_STANDBY_READY__\\n');
  } finally {
    try {
      closeSync(readyFd);
    } catch {}
  }
} else {
  process.stdout.write('__HI0_STANDBY_READY__\\n');
}
"""


def _load_proxy_env():
    global _proxy_env_cache_key, _proxy_env_cache_val
    proxy_env_path = "/run/hi0-proxy.env"
    try:
        st = os.lstat(proxy_env_path)
        if not stat.S_ISREG(st.st_mode):
            return {}
        key = (st.st_mtime_ns, st.st_size)
    except OSError:
        with _proxy_env_lock:
            _proxy_env_cache_key = None
            _proxy_env_cache_val = {}
        return {}
    with _proxy_env_lock:
        if _proxy_env_cache_key == key:
            return _proxy_env_cache_val
    parsed = {}
    try:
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
                if pk not in _ALLOWED_PROXY_KEYS:
                    continue
                pv = pv.strip()
                if len(pv) >= 2 and pv[0] == pv[-1] and pv[0] in ("'", '"'):
                    pv = pv[1:-1]
                if pv:
                    parsed[pk] = pv
    except OSError:
        return {}
    with _proxy_env_lock:
        _proxy_env_cache_key = key
        _proxy_env_cache_val = parsed
    return parsed


class _ZygoteProc:
    def __init__(self, pid, stdout, stderr):
        self.pid = pid
        self.stdout = stdout
        self.stderr = stderr
        self.returncode = None
        self._done = threading.Event()

    def poll(self):
        return self.returncode

    def kill(self):
        try:
            os.kill(self.pid, signal.SIGKILL)
        except OSError:
            pass

    def _set_exit(self, exit_code):
        if self.returncode is None:
            self.returncode = exit_code
        self._done.set()

    def wait(self, timeout=None):
        if not self._done.wait(timeout=timeout):
            raise subprocess.TimeoutExpired(cmd="zygote-child", timeout=timeout)
        return self.returncode if self.returncode is not None else -1


class _ZygoteManager:
    def __init__(self, tpl_dir, base_env):
        self.tpl_dir = tpl_dir
        self.base_env = base_env
        self._supported = (
            os.name != "nt"
            and hasattr(os, "fork")
            and hasattr(socket, "AF_UNIX")
            and hasattr(socket, "SCM_RIGHTS")
        )
        self._fork_lock = threading.Lock()
        self._state_lock = threading.Lock()
        self._proc = None
        self._conn = None
        self._spawning = False
        self._sock_seq = 0
        self._req_seq = 0
        self._pending_forks = {}
        self._active_procs = {}
        self._early_exits = {}

    def start(self, wait=False):
        if not self._supported or global_shutdown.is_set():
            return
        if wait:
            self._spawn_sync()
        else:
            self._schedule_respawn()

    def _schedule_respawn(self):
        if not self._supported or global_shutdown.is_set():
            return
        with self._state_lock:
            if self._spawning:
                return
            self._spawning = True
        threading.Thread(target=self._spawn_bg, daemon=True).start()

    def _spawn_bg(self):
        try:
            self._spawn_sync()
        finally:
            with self._state_lock:
                self._spawning = False

    def _reader_loop(self, conn):
        buf = bytearray()
        try:
            while True:
                chunk = conn.recv(65536)
                if not chunk:
                    break
                buf.extend(chunk)
                while True:
                    nl = buf.find(b"\n")
                    if nl == -1:
                        break
                    raw = bytes(buf[:nl])
                    del buf[: nl + 1]
                    if not raw:
                        continue
                    msg = json.loads(raw.decode("utf-8", errors="replace"))
                    if not isinstance(msg, dict):
                        continue
                    if "reqId" in msg:
                        req_id = msg.get("reqId")
                        child_pid = msg.get("pid")
                        with self._state_lock:
                            waiter = self._pending_forks.pop(req_id, None)
                        if waiter is not None:
                            if isinstance(child_pid, int):
                                waiter["pid"] = child_pid
                            else:
                                waiter["failed"] = True
                            waiter["event"].set()
                    elif "exitCode" in msg and isinstance(msg.get("pid"), int):
                        reaped_pid = msg["pid"]
                        exit_code = msg["exitCode"]
                        if not isinstance(exit_code, int):
                            exit_code = -1
                        with self._state_lock:
                            zproc = self._active_procs.pop(reaped_pid, None)
                            if zproc is None:
                                self._early_exits[reaped_pid] = exit_code
                        if zproc is not None:
                            zproc._set_exit(exit_code)
        except Exception:
            pass
        finally:
            self._handle_broken(expected_conn=conn)

    def _spawn_sync(self):
        if not self._supported or global_shutdown.is_set():
            return
        with self._state_lock:
            if self._conn is not None and self._proc is not None and self._proc.poll() is None:
                return
            self._sock_seq += 1
            sock_path = os.path.join(self.tpl_dir, f"zygote-{self._sock_seq}.sock")
        srv = None
        proc = None
        try:
            if os.path.exists(sock_path):
                os.unlink(sock_path)
            srv = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
            srv.bind(sock_path)
            try:
                os.chmod(sock_path, 0o600)
            except OSError:
                pass
            srv.listen(1)
            srv.settimeout(5.0)
            proc = subprocess.Popen(
                [sys.executable, "-u", os.path.join(self.tpl_dir, "zygote_py.py"), sock_path],
                cwd=self.tpl_dir,
                env=self.base_env,
                stdin=subprocess.DEVNULL,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                start_new_session=True,
            )
            conn, _ = srv.accept()
            conn.settimeout(None)
            should_cleanup = False
            with self._state_lock:
                if global_shutdown.is_set():
                    should_cleanup = True
                else:
                    self._proc = proc
                    self._conn = conn
            if should_cleanup:
                try:
                    conn.close()
                except Exception:
                    pass
                _cleanup_proc(proc)
                return
            threading.Thread(target=self._reader_loop, args=(conn,), daemon=True).start()
        except Exception:
            if proc is not None:
                _cleanup_proc(proc)
        finally:
            if srv is not None:
                try:
                    srv.close()
                except Exception:
                    pass
            try:
                if os.path.exists(sock_path):
                    os.unlink(sock_path)
            except OSError:
                pass

    def _handle_broken(self, expected_conn=None):
        with self._state_lock:
            if expected_conn is not None and self._conn is not expected_conn:
                return
            conn = self._conn
            proc = self._proc
            self._conn = None
            self._proc = None
            pending_forks = list(self._pending_forks.values())
            self._pending_forks.clear()
            active_procs = list(self._active_procs.values())
            self._active_procs.clear()
            self._early_exits.clear()
        for waiter in pending_forks:
            waiter["failed"] = True
            waiter["event"].set()
        for zproc in active_procs:
            _kill_proc(zproc)
            zproc._set_exit(-1)
        if conn is not None:
            try:
                conn.close()
            except Exception:
                pass
        if proc is not None:
            _cleanup_proc(proc)
        if not global_shutdown.is_set():
            self._schedule_respawn()

    def try_spawn(self, user_path, work_cwd, env):
        if not self._supported or global_shutdown.is_set():
            return None
        with self._fork_lock:
            with self._state_lock:
                conn = self._conn
                proc = self._proc
                if conn is None or proc is None or proc.poll() is not None:
                    need_broken = proc is not None and proc.poll() is not None
                    conn_ref = conn
                    req_id = None
                    waiter = None
                else:
                    need_broken = False
                    conn_ref = conn
                    self._req_seq += 1
                    req_id = self._req_seq
                    waiter = {"event": threading.Event(), "pid": None, "failed": False}
                    self._pending_forks[req_id] = waiter
            if waiter is None:
                if need_broken:
                    self._handle_broken(expected_conn=conn_ref)
                else:
                    self._schedule_respawn()
                return None
            out_r = out_w = err_r = err_w = -1
            try:
                out_r, out_w = os.pipe()
                err_r, err_w = os.pipe()
                meta_bytes = (
                    json.dumps({"reqId": req_id, "userPath": user_path, "cwd": work_cwd, "env": env}) + "\n"
                ).encode("utf-8")
                conn.sendmsg(
                    [b"R"],
                    [(socket.SOL_SOCKET, socket.SCM_RIGHTS, array.array("i", [out_w, err_w]))],
                )
                os.close(out_w)
                out_w = -1
                os.close(err_w)
                err_w = -1
                conn.sendall(meta_bytes)
                if not waiter["event"].wait(timeout=5.0) or waiter["failed"] or not isinstance(waiter["pid"], int):
                    raise RuntimeError("Invalid zygote pid response")
                child_pid = waiter["pid"]
                stdout_f = os.fdopen(out_r, "rb", 0)
                out_r = -1
                stderr_f = os.fdopen(err_r, "rb", 0)
                err_r = -1
                zproc = _ZygoteProc(child_pid, stdout_f, stderr_f)
                with self._state_lock:
                    early_code = self._early_exits.pop(child_pid, None)
                    if early_code is not None:
                        zproc._set_exit(early_code)
                    elif self._conn is not conn:
                        zproc._set_exit(-1)
                    else:
                        self._active_procs[child_pid] = zproc
                return zproc
            except Exception:
                with self._state_lock:
                    self._pending_forks.pop(req_id, None)
                for fd in (out_r, out_w, err_r, err_w):
                    if fd >= 0:
                        try:
                            os.close(fd)
                        except OSError:
                            pass
                self._handle_broken(expected_conn=conn)
                return None

    def close(self):
        with self._state_lock:
            conn = self._conn
            proc = self._proc
            self._conn = None
            self._proc = None
            pending_forks = list(self._pending_forks.values())
            self._pending_forks.clear()
            active_procs = list(self._active_procs.values())
            self._active_procs.clear()
            self._early_exits.clear()
        for waiter in pending_forks:
            waiter["failed"] = True
            waiter["event"].set()
        for zproc in active_procs:
            _kill_proc(zproc)
            zproc._set_exit(-1)
        if conn is not None:
            try:
                conn.close()
            except Exception:
                pass
        if proc is not None:
            _cleanup_proc(proc)


_NODE_STANDBY_READY_SENTINEL = "__HI0_STANDBY_READY__"
_NODE_STANDBY_READY_TIMEOUT_SEC = 5.0
_NODE_STANDBY_DEFAULT_POOL_SIZE = 3
_NODE_STANDBY_DEFAULT_BURST_POOL_SIZE = 8
_NODE_STANDBY_HARD_MAX_POOL_SIZE = 16
_NODE_STANDBY_DEFAULT_IDLE_DECAY_SEC = 30.0
_NODE_STANDBY_MIN_IDLE_DECAY_SEC = 0.05
_NODE_STANDBY_MAX_IDLE_DECAY_SEC = 600.0
_NODE_STANDBY_DEFAULT_TAKE_WAIT_MS = 120.0
_NODE_STANDBY_MAX_TAKE_WAIT_MS = 200.0
_NODE_STANDBY_BURST_WINDOW_SEC = 2.0
_NODE_STANDBY_MAX_CONCURRENT_SPAWNS = 3
_NODE_STANDBY_BURST_MAX_CONCURRENT_SPAWNS = 6
_NODE_STANDBY_REPLENISH_COALESCE_SEC = 0.050


def _parse_node_standby_pool_size(base_env):
    raw = base_env.get("HI0_NODE_STANDBY_POOL_SIZE")
    if raw is None or str(raw).strip() == "":
        return _NODE_STANDBY_DEFAULT_POOL_SIZE
    try:
        parsed = int(str(raw).strip())
    except (ValueError, TypeError):
        return _NODE_STANDBY_DEFAULT_POOL_SIZE
    return max(0, min(_NODE_STANDBY_HARD_MAX_POOL_SIZE, parsed))


def _parse_node_standby_burst_pool_size(base_env, base_size):
    if base_size <= 0:
        return 0
    raw = base_env.get("HI0_NODE_STANDBY_BURST_POOL_SIZE")
    if raw is None or str(raw).strip() == "":
        parsed = _NODE_STANDBY_DEFAULT_BURST_POOL_SIZE
    else:
        try:
            parsed = int(str(raw).strip())
        except (ValueError, TypeError):
            parsed = _NODE_STANDBY_DEFAULT_BURST_POOL_SIZE
    return max(base_size, min(_NODE_STANDBY_HARD_MAX_POOL_SIZE, parsed))


def _parse_node_standby_idle_decay_sec(base_env):
    raw = base_env.get("HI0_NODE_STANDBY_IDLE_DECAY_SEC")
    if raw is None or str(raw).strip() == "":
        return _NODE_STANDBY_DEFAULT_IDLE_DECAY_SEC
    try:
        parsed = float(str(raw).strip())
    except (ValueError, TypeError):
        return _NODE_STANDBY_DEFAULT_IDLE_DECAY_SEC
    if parsed != parsed:
        return _NODE_STANDBY_DEFAULT_IDLE_DECAY_SEC
    return max(_NODE_STANDBY_MIN_IDLE_DECAY_SEC, min(_NODE_STANDBY_MAX_IDLE_DECAY_SEC, parsed))


def _parse_node_standby_take_wait_sec(base_env):
    raw = base_env.get("HI0_NODE_STANDBY_TAKE_WAIT_MS")
    if raw is None or str(raw).strip() == "":
        return _NODE_STANDBY_DEFAULT_TAKE_WAIT_MS / 1000.0
    try:
        parsed = float(str(raw).strip())
    except (ValueError, TypeError):
        return _NODE_STANDBY_DEFAULT_TAKE_WAIT_MS / 1000.0
    if parsed != parsed:
        return _NODE_STANDBY_DEFAULT_TAKE_WAIT_MS / 1000.0
    return max(0.0, min(_NODE_STANDBY_MAX_TAKE_WAIT_MS, parsed)) / 1000.0


class _NodeStandbyManager:
    def __init__(self, tpl_dir, base_env):
        self.tpl_dir = tpl_dir
        self.base_env = base_env
        self._base_size = _parse_node_standby_pool_size(base_env)
        self._max_burst_size = _parse_node_standby_burst_pool_size(base_env, self._base_size)
        self._target_size = self._base_size
        self._idle_decay_sec = _parse_node_standby_idle_decay_sec(base_env)
        self._take_wait_sec = _parse_node_standby_take_wait_sec(base_env)
        self._ready_timeout_sec = _NODE_STANDBY_READY_TIMEOUT_SEC
        self._cond = threading.Condition(threading.Lock())
        self._ready = deque()
        self._inflight = set()
        self._inflight_slots = 0
        self._spawning_count = 0
        self._active_runs = 0
        self._last_take_ts = 0.0
        self._decay_timer = None
        self._closed = False

    def start(self):
        self._schedule_replenish()

    def wait_ready(self, timeout_sec=None):
        if self._base_size <= 0 or global_shutdown.is_set():
            return
        timeout = self._ready_timeout_sec if timeout_sec is None else max(0.0, float(timeout_sec))
        deadline = time.monotonic() + timeout
        with self._cond:
            while (
                not self._closed
                and not global_shutdown.is_set()
                and len(self._ready) < self._base_size
                and self._spawning_count > 0
            ):
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    break
                self._cond.wait(timeout=remaining)

    def _cleanup_proc(self, proc, close_output=True):
        _cleanup_proc(proc, close_output=close_output, wait_timeout=0.5 if close_output else None)

    def _ensure_decay_timer_locked(self, delay_sec=None):
        if self._closed or global_shutdown.is_set() or self._target_size <= self._base_size:
            return
        if self._decay_timer is not None:
            return
        delay = self._idle_decay_sec if delay_sec is None else max(0.01, delay_sec)
        timer = threading.Timer(delay, self._decay_idle)
        timer.daemon = True
        self._decay_timer = timer
        timer.start()

    def _decay_idle(self):
        retired = []
        with self._cond:
            self._decay_timer = None
            if self._closed or global_shutdown.is_set() or self._target_size <= self._base_size:
                return
            elapsed = time.monotonic() - self._last_take_ts
            remaining = self._idle_decay_sec - elapsed
            if remaining > 0.005:
                self._ensure_decay_timer_locked(remaining)
                return
            self._target_size = self._base_size
            while len(self._ready) > self._target_size:
                retired.append(self._ready.pop())
        for p in retired:
            self._cleanup_proc(p, close_output=True)

    def _maybe_expand_locked(self, now, was_empty):
        if self._max_burst_size <= self._base_size:
            return
        recent_burst = self._last_take_ts > 0.0 and (now - self._last_take_ts) <= _NODE_STANDBY_BURST_WINDOW_SEC
        if was_empty or (recent_burst and len(self._ready) < self._target_size):
            if was_empty:
                next_target = max(self._target_size + 3, self._base_size * 2)
            else:
                next_target = self._target_size + 2
            self._target_size = min(self._max_burst_size, next_target)
        if self._target_size > self._base_size:
            self._ensure_decay_timer_locked()

    def _wait_for_ready(self, proc, ready_fd=None):
        expected = (_NODE_STANDBY_READY_SENTINEL + "\n").encode("utf-8")
        buf = bytearray()
        if ready_fd is not None:
            deadline = time.monotonic() + self._ready_timeout_sec
            while True:
                if global_shutdown.is_set() or self._closed:
                    return False
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    return False
                try:
                    ready_r, _, _ = select.select([ready_fd], [], [], min(0.1, remaining))
                except (OSError, ValueError):
                    return False
                if not ready_r:
                    if proc.poll() is not None:
                        return False
                    continue
                try:
                    chunk = os.read(ready_fd, 64)
                except OSError:
                    return False
                if not chunk:
                    return bytes(buf) == expected
                buf.extend(chunk)
                nl = buf.find(b"\n")
                if nl != -1:
                    return bytes(buf[: nl + 1]) == expected
                if len(buf) > len(expected):
                    return False

        if proc.stdout is None:
            return False
        if os.name != "nt":
            deadline = time.monotonic() + self._ready_timeout_sec
            try:
                fd = proc.stdout.fileno()
            except Exception:
                return False
            while True:
                if global_shutdown.is_set() or self._closed:
                    return False
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    return False
                try:
                    ready_r, _, _ = select.select([fd], [], [], min(0.1, remaining))
                except (OSError, ValueError):
                    return False
                if not ready_r:
                    if proc.poll() is not None:
                        return False
                    continue
                need = len(expected) - len(buf)
                if need <= 0:
                    return False
                try:
                    chunk = os.read(fd, need)
                except OSError:
                    return False
                if not chunk:
                    return False
                buf.extend(chunk)
                nl = buf.find(b"\n")
                if nl != -1:
                    return bytes(buf[: nl + 1]) == expected and nl + 1 == len(buf)
                if len(buf) >= len(expected):
                    return False
        else:
            timed_out = threading.Event()

            def _on_timeout():
                timed_out.set()
                _kill_proc(proc)

            timer = threading.Timer(self._ready_timeout_sec, _on_timeout)
            timer.daemon = True
            timer.start()
            try:
                fd = proc.stdout.fileno()
                while True:
                    if global_shutdown.is_set() or self._closed or timed_out.is_set():
                        return False
                    need = len(expected) - len(buf)
                    if need <= 0:
                        return False
                    try:
                        chunk = os.read(fd, need)
                    except OSError:
                        return False
                    if not chunk:
                        return False
                    buf.extend(chunk)
                    nl = buf.find(b"\n")
                    if nl != -1:
                        return bytes(buf[: nl + 1]) == expected and nl + 1 == len(buf)
                    if len(buf) >= len(expected):
                        return False
            finally:
                timer.cancel()

    def _compute_replenish_locked(self):
        dead = []
        if self._closed or global_shutdown.is_set() or self._target_size <= 0:
            return dead, 0
        live = deque()
        while self._ready:
            candidate = self._ready.popleft()
            if candidate.poll() is None:
                live.append(candidate)
            else:
                dead.append(candidate)
        self._ready = live
        deficit = self._target_size - (len(self._ready) + self._spawning_count)
        if deficit > 0:
            spawn_cap = (
                min(
                    _NODE_STANDBY_BURST_MAX_CONCURRENT_SPAWNS,
                    max(_NODE_STANDBY_MAX_CONCURRENT_SPAWNS, os.cpu_count() or _NODE_STANDBY_MAX_CONCURRENT_SPAWNS),
                )
                if self._target_size > self._base_size
                else _NODE_STANDBY_MAX_CONCURRENT_SPAWNS
            )
            max_workers = max(1, min(spawn_cap, self._target_size))
            slots = max(0, max_workers - self._spawning_count)
            to_spawn = min(deficit, slots)
            if to_spawn > 0:
                self._spawning_count += to_spawn
                return dead, to_spawn
        return dead, 0

    def _schedule_replenish(self):
        if global_shutdown.is_set() or self._base_size <= 0:
            return
        with self._cond:
            dead, to_spawn = self._compute_replenish_locked()
            if len(self._ready) + self._inflight_slots < self._target_size:
                self._cond.notify_all()
        for p in dead:
            self._cleanup_proc(p)
        for _ in range(to_spawn):
            threading.Thread(target=self._replenish_bg, daemon=True).start()

    def _replenish_bg(self):
        try:
            while True:
                proc = None
                ready_r = None
                ready_w = None
                reserved = False
                try:
                    with self._cond:
                        if self._closed or global_shutdown.is_set():
                            return
                        if len(self._ready) + self._inflight_slots >= self._target_size:
                            return
                        is_burst_refill = (
                            self._target_size > self._base_size
                            and len(self._ready) + self._inflight_slots < self._target_size
                        )
                        if not is_burst_refill and (
                            len(self._ready) >= self._base_size
                            or (len(self._ready) >= 2 and self._active_runs >= 2)
                        ):
                            self._cond.wait(timeout=_NODE_STANDBY_REPLENISH_COALESCE_SEC)
                            if (
                                self._closed
                                or global_shutdown.is_set()
                                or len(self._ready) + self._inflight_slots >= self._target_size
                            ):
                                return
                        self._inflight_slots += 1
                        reserved = True

                    popen_kwargs = {
                        "cwd": self.tpl_dir,
                        "stdin": subprocess.PIPE,
                        "stdout": subprocess.PIPE,
                        "stderr": subprocess.PIPE,
                        "start_new_session": (os.name != "nt"),
                    }
                    if os.name != "nt":
                        ready_r, ready_w = os.pipe()
                        child_env = self.base_env.copy()
                        child_env["HI0_STANDBY_READY_FD"] = str(ready_w)
                        popen_kwargs["env"] = child_env
                        popen_kwargs["pass_fds"] = (ready_w,)
                    else:
                        popen_kwargs["env"] = self.base_env

                    try:
                        proc = subprocess.Popen(
                            ["node", os.path.join(self.tpl_dir, "standby_node.mjs")],
                            **popen_kwargs,
                        )
                    finally:
                        if ready_w is not None:
                            try:
                                os.close(ready_w)
                            except OSError:
                                pass
                            ready_w = None

                    with self._cond:
                        if self._closed or global_shutdown.is_set():
                            should_abort = True
                        else:
                            self._inflight.add(proc)
                            should_abort = False
                    if should_abort:
                        return

                    ready = self._wait_for_ready(proc, ready_fd=ready_r)
                    with self._cond:
                        self._inflight.discard(proc)
                        if reserved:
                            self._inflight_slots = max(0, self._inflight_slots - 1)
                            reserved = False
                        if (
                            ready
                            and not self._closed
                            and not global_shutdown.is_set()
                            and proc.poll() is None
                            and len(self._ready) < self._target_size
                        ):
                            self._ready.append(proc)
                            proc = None
                            self._cond.notify_all()
                        elif not ready:
                            return
                except Exception:
                    return
                finally:
                    if reserved:
                        with self._cond:
                            self._inflight_slots = max(0, self._inflight_slots - 1)
                    if ready_r is not None:
                        try:
                            os.close(ready_r)
                        except OSError:
                            pass
                    if ready_w is not None:
                        try:
                            os.close(ready_w)
                        except OSError:
                            pass
                    if proc is not None:
                        with self._cond:
                            self._inflight.discard(proc)
                        self._cleanup_proc(proc)
        finally:
            with self._cond:
                self._spawning_count = max(0, self._spawning_count - 1)
                self._cond.notify_all()

    def _pop_live_ready_locked(self, dead):
        while self._ready:
            candidate = self._ready.popleft()
            if candidate.poll() is None:
                return candidate
            dead.append(candidate)
        return None

    def release_active(self):
        with self._cond:
            self._active_runs = max(0, self._active_runs - 1)
            if self._active_runs < 2:
                self._cond.notify_all()

    def take(self):
        if self._base_size <= 0 or global_shutdown.is_set():
            return None
        proc = None
        dead = []
        to_spawn = 0
        waited_take = False
        now = time.monotonic()
        with self._cond:
            if self._closed or global_shutdown.is_set():
                return None
            proc = self._pop_live_ready_locked(dead)
            if proc is not None:
                self._active_runs += 1
            self._maybe_expand_locked(now, was_empty=(proc is None))
            self._last_take_ts = now
            replenish_dead, to_spawn = self._compute_replenish_locked()
            dead.extend(replenish_dead)
            if len(self._ready) + self._inflight_slots < self._target_size:
                self._cond.notify_all()

        for _ in range(to_spawn):
            threading.Thread(target=self._replenish_bg, daemon=True).start()

        if proc is None and self._take_wait_sec > 0.0:
            deadline = time.monotonic() + self._take_wait_sec
            with self._cond:
                while (
                    proc is None
                    and not self._closed
                    and not global_shutdown.is_set()
                    and self._spawning_count > 0
                ):
                    proc = self._pop_live_ready_locked(dead)
                    if proc is not None:
                        self._active_runs += 1
                        waited_take = True
                        break
                    remaining = deadline - time.monotonic()
                    if remaining <= 0:
                        break
                    self._cond.wait(timeout=remaining)

        for p in dead:
            self._cleanup_proc(p)
        if waited_take:
            self._schedule_replenish()
        return proc

    def close(self):
        ready_procs = []
        inflight_procs = []
        timer = None
        with self._cond:
            self._closed = True
            timer = self._decay_timer
            self._decay_timer = None
            while self._ready:
                ready_procs.append(self._ready.popleft())
            inflight_procs = list(self._inflight)
            self._inflight.clear()
            self._cond.notify_all()
        if timer is not None:
            timer.cancel()
        for proc in ready_procs:
            self._cleanup_proc(proc, close_output=True)
        for proc in inflight_procs:
            self._cleanup_proc(proc, close_output=False)


def emit(prefix, obj):
    data = (prefix + json.dumps(obj, ensure_ascii=False) + "\n").encode("utf-8", errors="replace")
    with out_lock:
        sys.stdout.buffer.write(data)
        sys.stdout.buffer.flush()


_stdin_buf = bytearray(globals().get("_HI0_STDIN_PREBUF", b""))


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


def _cleanup_proc(proc, close_output=True, wait_timeout=0.5):
    if proc is None:
        return
    stdin = getattr(proc, "stdin", None)
    if stdin is not None:
        try:
            stdin.close()
        except Exception:
            pass
    _kill_proc(proc)
    if wait_timeout is not None:
        try:
            proc.wait(timeout=wait_timeout)
        except Exception:
            pass
    if close_output:
        for stream_name in ("stdout", "stderr"):
            stream = getattr(proc, stream_name, None)
            if stream is not None:
                try:
                    stream.close()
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

    node_cache_dir = os.path.join(tpl_dir, "node-compile-cache")
    try:
        os.makedirs(node_cache_dir, mode=0o700, exist_ok=True)
        os.chmod(node_cache_dir, 0o700)
        env["NODE_COMPILE_CACHE"] = node_cache_dir
    except OSError:
        pass
    return env


def _verify_peer_uid(conn):
    if os.name == "nt" or not hasattr(socket, "AF_UNIX") or conn.family != socket.AF_UNIX:
        return True
    expected_uid = os.geteuid()
    if hasattr(socket, "SO_PEERCRED"):
        try:
            creds = conn.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, struct.calcsize("iII"))
            _pid, uid, _gid = struct.unpack("iII", creds)
            return uid == expected_uid
        except OSError:
            return False
    if hasattr(conn, "getpeereid"):
        try:
            uid, _gid = conn.getpeereid()
            return uid == expected_uid
        except OSError:
            return False
    if sys.platform == "darwin":
        try:
            creds = conn.getsockopt(0, 0x001, 76)
            cr_version, uid = struct.unpack("II", creds[:8])
            return cr_version == 0 and uid == expected_uid
        except OSError:
            return False
    return True


class _RpcConnState:
    __slots__ = (
        "conn",
        "buf",
        "run_id",
        "closed",
        "accepted_at",
        "out_queue",
        "out_offset",
        "out_bytes",
        "write_stalled_since",
        "events",
    )

    def __init__(self, conn):
        self.conn = conn
        self.buf = bytearray()
        self.run_id = None
        self.closed = False
        self.accepted_at = time.monotonic()
        self.out_queue = deque()
        self.out_offset = 0
        self.out_bytes = 0
        self.write_stalled_since = None
        self.events = selectors.EVENT_READ


_MAX_RPC_CONNS = 128
_UNAUTH_CONN_TTL_SEC = 5.0
_RPC_WRITE_STALL_TIMEOUT_SEC = 5.0
_MAX_RPC_OUTBUF_BYTES = 8 * 1024 * 1024


class _SharedRpcServer:
    def __init__(self, tpl_dir):
        self._lock = threading.Lock()
        self._closed = False
        self._pending_close = deque()
        self._pending_writes = deque()
        self._sel = selectors.DefaultSelector()
        self._sock_path = os.path.join(tpl_dir, "rpc.sock")
        if os.name != "nt" and hasattr(socket, "AF_UNIX"):
            self._srv = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
            self._srv.bind(self._sock_path)
            try:
                os.chmod(self._sock_path, 0o600)
            except OSError:
                pass
            self.endpoint = self._sock_path
        else:
            self._srv = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
            self._srv.bind(("127.0.0.1", 0))
            self.endpoint = f"tcp://127.0.0.1:{self._srv.getsockname()[1]}"
        self._srv.listen(64)
        self._srv.setblocking(False)
        self._sel.register(self._srv, selectors.EVENT_READ, data="accept")

        self._wake_is_socket = os.name == "nt"
        if not self._wake_is_socket:
            self._wake_r, self._wake_w = os.pipe()
            os.set_blocking(self._wake_r, False)
            os.set_blocking(self._wake_w, False)
            self._sel.register(self._wake_r, selectors.EVENT_READ, data="wake")
        else:
            self._wake_r, self._wake_w = socket.socketpair()
            self._wake_r.setblocking(False)
            self._wake_w.setblocking(False)
            self._sel.register(self._wake_r, selectors.EVENT_READ, data="wake")

        self._thread = threading.Thread(target=self._loop, daemon=True)
        self._thread.start()

    def _wake(self):
        try:
            if self._wake_is_socket:
                self._wake_w.send(b"\x01")
            else:
                os.write(self._wake_w, b"\x01")
        except OSError:
            pass

    def _drain_wake(self):
        while True:
            try:
                data = self._wake_r.recv(4096) if self._wake_is_socket else os.read(self._wake_r, 4096)
                if not data:
                    break
            except BlockingIOError:
                break
            except OSError:
                break

    def _close_conn_on_loop(self, cstate):
        if cstate.closed:
            return
        cstate.closed = True
        cstate.out_queue.clear()
        cstate.out_offset = 0
        cstate.out_bytes = 0
        cstate.write_stalled_since = None
        cstate.events = 0
        conn = cstate.conn
        run_id = cstate.run_id
        try:
            self._sel.unregister(conn)
        except Exception:
            pass
        try:
            conn.close()
        except Exception:
            pass
        if run_id:
            with runs_lock:
                st = runs.get(run_id)
            if st is not None:
                with st["pending_lock"]:
                    st["conns"].discard(cstate)

    def _set_conn_events_on_loop(self, cstate, events):
        if cstate.closed or cstate.events == events:
            return
        try:
            self._sel.modify(cstate.conn, events, data=cstate)
            cstate.events = events
        except Exception:
            self._close_conn_on_loop(cstate)

    def enqueue_reply(self, cstate, data):
        if not data:
            return
        with self._lock:
            if self._closed:
                return
            self._pending_writes.append((cstate, data))
        self._wake()

    def _enqueue_write_on_loop(self, cstate, data):
        if cstate.closed or not data:
            return
        if cstate.out_bytes + len(data) > _MAX_RPC_OUTBUF_BYTES:
            self._close_conn_on_loop(cstate)
            return
        was_empty = not cstate.out_queue
        cstate.out_queue.append(data)
        cstate.out_bytes += len(data)
        if was_empty:
            self._handle_write(cstate)

    def _handle_write(self, cstate):
        if cstate.closed:
            return
        conn = cstate.conn
        made_progress = False
        while cstate.out_queue:
            head = cstate.out_queue[0]
            view = memoryview(head)[cstate.out_offset:]
            try:
                n = conn.send(view)
            except BlockingIOError:
                break
            except OSError:
                self._close_conn_on_loop(cstate)
                return
            if n <= 0:
                self._close_conn_on_loop(cstate)
                return
            made_progress = True
            cstate.out_offset += n
            cstate.out_bytes -= n
            if cstate.out_offset >= len(head):
                cstate.out_queue.popleft()
                cstate.out_offset = 0
        if not cstate.out_queue:
            cstate.out_bytes = 0
            cstate.out_offset = 0
            cstate.write_stalled_since = None
            self._set_conn_events_on_loop(cstate, selectors.EVENT_READ)
        else:
            if made_progress or cstate.write_stalled_since is None:
                cstate.write_stalled_since = time.monotonic()
            self._set_conn_events_on_loop(cstate, selectors.EVENT_READ | selectors.EVENT_WRITE)

    def disconnect_conns(self, cstates):
        if not cstates:
            return
        with self._lock:
            if self._closed:
                return
            self._pending_close.extend(cstates)
        self._wake()

    def _accept_pending(self):
        while True:
            try:
                conn, _ = self._srv.accept()
            except BlockingIOError:
                break
            except OSError:
                break
            if not _verify_peer_uid(conn):
                try:
                    conn.close()
                except Exception:
                    pass
                continue
            active_conns = sum(1 for k in self._sel.get_map().values() if isinstance(k.data, _RpcConnState))
            if active_conns >= _MAX_RPC_CONNS:
                try:
                    conn.close()
                except Exception:
                    pass
                continue
            try:
                conn.setblocking(False)
                cstate = _RpcConnState(conn)
                self._sel.register(conn, selectors.EVENT_READ, data=cstate)
            except Exception:
                try:
                    conn.close()
                except Exception:
                    pass

    def _handle_read(self, cstate):
        conn = cstate.conn
        try:
            chunk = conn.recv(65536)
        except BlockingIOError:
            return
        except OSError:
            self._close_conn_on_loop(cstate)
            return
        if not chunk:
            self._close_conn_on_loop(cstate)
            return
        buf = cstate.buf
        buf.extend(chunk)
        while True:
            nl = buf.find(b"\n")
            if nl == -1:
                if len(buf) > _MAX_RPC_FRAME_BYTES:
                    self._close_conn_on_loop(cstate)
                return
            if nl > _MAX_RPC_FRAME_BYTES:
                self._close_conn_on_loop(cstate)
                return
            raw_bytes = bytes(buf[:nl])
            del buf[: nl + 1]
            raw = raw_bytes.decode("utf-8", errors="replace").strip()
            if not raw:
                continue
            try:
                req = json.loads(raw)
            except Exception:
                self._close_conn_on_loop(cstate)
                return
            if not isinstance(req, dict):
                self._close_conn_on_loop(cstate)
                return
            req_id = req.get("id")
            req_run_id = req.get("runId")
            req_token = req.get("token")
            if (
                not isinstance(req_id, str)
                or not req_id
                or not isinstance(req_run_id, str)
                or not req_run_id
                or not isinstance(req_token, str)
                or not req_token
            ):
                self._close_conn_on_loop(cstate)
                return
            if cstate.run_id is not None and cstate.run_id != req_run_id:
                self._close_conn_on_loop(cstate)
                return
            with runs_lock:
                st = runs.get(req_run_id)
            if st is None or st["aborted"] or st["shutdown"].is_set():
                self._close_conn_on_loop(cstate)
                return
            if not hmac.compare_digest(req_token, st["token"]):
                self._close_conn_on_loop(cstate)
                return
            with st["pending_lock"]:
                if st["aborted"] or st["shutdown"].is_set():
                    self._close_conn_on_loop(cstate)
                    return
                if cstate.run_id is None:
                    cstate.run_id = req_run_id
                    st["conns"].add(cstate)
                st["pending"][req_id] = cstate
            framed_req = {
                "id": req_id,
                "runId": req_run_id,
                "method": req.get("method"),
                "params": req.get("params") if isinstance(req.get("params"), dict) else {},
            }
            emit(RPC_PREFIX, framed_req)

    def _loop(self):
        try:
            while not self._closed and not global_shutdown.is_set():
                try:
                    events = self._sel.select(timeout=0.5)
                except OSError:
                    break
                for key, mask in events:
                    tag = key.data
                    if tag == "wake":
                        self._drain_wake()
                    elif tag == "accept":
                        self._accept_pending()
                    else:
                        if mask & selectors.EVENT_READ:
                            self._handle_read(tag)
                        if not tag.closed and (mask & selectors.EVENT_WRITE):
                            self._handle_write(tag)
                while True:
                    with self._lock:
                        if not self._pending_close:
                            break
                        cstate = self._pending_close.popleft()
                    self._close_conn_on_loop(cstate)
                while True:
                    with self._lock:
                        if not self._pending_writes:
                            break
                        cstate, data = self._pending_writes.popleft()
                    self._enqueue_write_on_loop(cstate, data)
                now = time.monotonic()
                for key in list(self._sel.get_map().values()):
                    st_conn = key.data
                    if not isinstance(st_conn, _RpcConnState):
                        continue
                    if st_conn.run_id is None and (now - st_conn.accepted_at) > _UNAUTH_CONN_TTL_SEC:
                        self._close_conn_on_loop(st_conn)
                    elif st_conn.write_stalled_since is not None and (now - st_conn.write_stalled_since) > _RPC_WRITE_STALL_TIMEOUT_SEC:
                        self._close_conn_on_loop(st_conn)
        finally:
            with self._lock:
                self._pending_writes.clear()
                self._pending_close.clear()
            try:
                for key in list(self._sel.get_map().values()):
                    if isinstance(key.data, _RpcConnState):
                        self._close_conn_on_loop(key.data)
            except Exception:
                pass
            try:
                self._sel.close()
            except Exception:
                pass
            try:
                self._srv.close()
            except Exception:
                pass
            for w in (self._wake_r, self._wake_w):
                try:
                    if self._wake_is_socket:
                        w.close()
                    else:
                        os.close(w)
                except Exception:
                    pass

    def close(self):
        with self._lock:
            if self._closed:
                return
            self._closed = True
        self._wake()
        try:
            self._thread.join(timeout=1.0)
        except Exception:
            pass
        try:
            if os.path.exists(self._sock_path):
                os.unlink(self._sock_path)
        except OSError:
            pass


def _safe_run_stem(run_id):
    safe = "".join(c if (c.isalnum() or c in "._-") else "_" for c in str(run_id)).strip("._-")[:96]
    return safe or f"run_{os.getpid()}"


def _run_job(run_id, lang, code, cwd, tpl_dir, runs_dir, rpc_server, base_env, extra_env=None, zygote_mgr=None, node_mgr=None):
    run_token = secrets.token_hex(32)
    run_stem = f"{_safe_run_stem(run_id)}_{run_token[:8]}"
    result_path = os.path.join(runs_dir, f"{run_stem}.result.json")
    script_path = None
    run_shutdown = threading.Event()
    pending_lock = threading.Lock()
    state = {
        "proc": None,
        "token": run_token,
        "shutdown": run_shutdown,
        "pending_lock": pending_lock,
        "pending": {},
        "conns": set(),
        "aborted": False,
    }
    with runs_lock:
        runs[run_id] = state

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
    took_node_standby = False
    t_out = None
    t_err = None
    has_result_payload = False
    result_payload = None
    try:
        env = base_env.copy()
        for pk in _ALLOWED_PROXY_KEYS:
            env.pop(pk, None)
        proxy_env = _load_proxy_env()
        if proxy_env:
            env.update(proxy_env)
        if isinstance(extra_env, dict):
            for ek, ev in extra_env.items():
                if isinstance(ek, str) and isinstance(ev, str) and ek:
                    env[ek] = ev
        env["HI0_RPC_SOCK"] = rpc_server.endpoint
        env["HI0_RUN_ID"] = run_id
        env["HI0_RUN_TOKEN"] = run_token
        env["HI0_RESULT_PATH"] = result_path

        work_cwd = cwd if os.path.isdir(cwd) else "/workspace" if os.path.isdir("/workspace") else tpl_dir

        proc = None
        if lang in ("js", "javascript", "node", "ts", "typescript"):
            entry_path = os.path.join(runs_dir, f"{run_stem}.script.mjs")
            script_path = entry_path
            stripped = code.strip()
            if stripped.startswith("export default "):
                stripped = stripped[len("export default "):].strip()
            is_fn_expr = stripped.startswith("async (") or stripped.startswith("async(") or stripped.startswith("async function")
            body = f"const __fn = ({stripped});\nconst __res = await __fn();" if is_fn_expr else f"const __res = await (async () => {{\n{code}\n}})();"

            if state["aborted"]:
                return

            standby = node_mgr.take() if node_mgr is not None else None
            took_node_standby = standby is not None
            if state["aborted"]:
                if standby is not None:
                    node_mgr._cleanup_proc(standby)
                return
            if standby is not None:
                try:
                    wrapper = (
                        "const hi0 = globalThis.hi0;\n"
                        + body + "\n"
                        "if (__res !== undefined) { await hi0.result(__res); }\n"
                    )
                    with open(entry_path, "w", encoding="utf-8") as f:
                        f.write(wrapper)
                    desc = (json.dumps({"entryPath": entry_path, "cwd": work_cwd, "env": env}) + "\n").encode("utf-8")
                    standby.stdin.write(desc)
                    standby.stdin.flush()
                    standby.stdin.close()
                    proc = standby
                except Exception:
                    node_mgr._cleanup_proc(standby)
                    proc = None

            if proc is None:
                wrapper = (
                    "import hi0 from '../hi0.mjs';\n"
                    "globalThis.hi0 = hi0;\n"
                    + body + "\n"
                    "if (__res !== undefined) { await hi0.result(__res); }\n"
                )
                with open(entry_path, "w", encoding="utf-8") as f:
                    f.write(wrapper)
                cmd = ["node", entry_path]
                proc = subprocess.Popen(
                    cmd,
                    cwd=work_cwd,
                    env=env,
                    stdin=subprocess.DEVNULL,
                    stdout=subprocess.PIPE,
                    stderr=subprocess.PIPE,
                    start_new_session=(os.name != "nt"),
                )
        else:
            user_path = os.path.join(runs_dir, f"{run_stem}.py")
            script_path = user_path
            with open(user_path, "w", encoding="utf-8") as f:
                f.write(code)

            if state["aborted"]:
                return

            if zygote_mgr is not None:
                proc = zygote_mgr.try_spawn(user_path, work_cwd, env)
            if proc is None:
                cmd = [sys.executable, "-u", os.path.join(tpl_dir, "run_py.py"), user_path]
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
        for p_stream in (proc.stdout, proc.stderr):
            try:
                if p_stream is not None:
                    p_stream.close()
            except Exception:
                pass
        has_result_payload = False
        result_payload = None
        if not state["aborted"]:
            rfd = None
            try:
                open_flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0)
                rfd = os.open(result_path, open_flags)
                rst = os.fstat(rfd)
                if stat.S_ISREG(rst.st_mode) and rst.st_size <= _MAX_RPC_FRAME_BYTES:
                    chunks = []
                    total_read = 0
                    while True:
                        part = os.read(rfd, 65536)
                        if not part:
                            break
                        total_read += len(part)
                        if total_read > _MAX_RPC_FRAME_BYTES:
                            chunks = None
                            break
                        chunks.append(part)
                    if chunks:
                        raw_res = b"".join(chunks).decode("utf-8", errors="replace")
                        if raw_res:
                            result_payload = json.loads(raw_res)
                            has_result_payload = True
            except FileNotFoundError:
                pass
            except Exception:
                pass
            finally:
                if rfd is not None:
                    try:
                        os.close(rfd)
                    except OSError:
                        pass
                try:
                    os.unlink(result_path)
                except OSError:
                    pass
    except Exception as exc:
        emit(STDERR_PREFIX, {"runId": run_id, "chunk": f"{exc}\n"})
        exit_code = 1
        has_result_payload = False
        result_payload = None
    finally:
        if took_node_standby and node_mgr is not None:
            node_mgr.release_active()
        run_shutdown.set()
        proc = state.get("proc")
        if proc is not None:
            if proc.poll() is None:
                _cleanup_proc(proc, close_output=False)
            for t in (t_out, t_err):
                if t is not None and t.is_alive():
                    try:
                        t.join(timeout=2.0)
                    except Exception:
                        pass
            for stream_name in ("stdin", "stdout", "stderr"):
                stream = getattr(proc, stream_name, None)
                if stream is not None:
                    try:
                        stream.close()
                    except Exception:
                        pass
        with pending_lock:
            conns_to_close = list(state["conns"])
            state["conns"].clear()
            state["pending"].clear()
        with runs_lock:
            runs.pop(run_id, None)
        if conns_to_close:
            rpc_server.disconnect_conns(conns_to_close)
        if has_result_payload and not state["aborted"]:
            out_frames = (
                RESULT_PREFIX + json.dumps({"runId": run_id, "value": result_payload}, ensure_ascii=False) + "\n"
                + EXIT_PREFIX + json.dumps({"runId": run_id, "exitCode": exit_code}, ensure_ascii=False) + "\n"
            ).encode("utf-8", errors="replace")
            with out_lock:
                sys.stdout.buffer.write(out_frames)
                sys.stdout.buffer.flush()
        else:
            emit(EXIT_PREFIX, {"runId": run_id, "exitCode": exit_code})
        if script_path is not None:
            try:
                os.unlink(script_path)
            except OSError:
                pass
        try:
            os.unlink(result_path)
        except OSError:
            pass
        for tmp_res in glob.glob(f"{result_path}.*.tmp"):
            try:
                os.unlink(tmp_res)
            except OSError:
                pass


def main():
    init = globals().pop("_HI0_INIT_MSG", None)
    if not isinstance(init, dict):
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
    runs_dir = os.path.join(tpl_dir, "runs")
    os.makedirs(runs_dir, mode=0o700, exist_ok=True)
    try:
        os.chmod(runs_dir, 0o700)
    except OSError:
        pass
    zygote_mgr = None
    node_mgr = None
    rpc_server = None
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
        with open(os.path.join(tpl_dir, "zygote_py.py"), "w", encoding="utf-8") as f:
            f.write(_ZYGOTE_PY_SOURCE)
        with open(os.path.join(tpl_dir, "standby_node.mjs"), "w", encoding="utf-8") as f:
            f.write(_STANDBY_NODE_SOURCE)
        try:
            with open(os.path.join(tpl_dir, "matplotlibrc"), "w", encoding="utf-8") as f:
                f.write("font.sans-serif: Noto Sans CJK JP, Noto Sans CJK SC, WenQuanYi Zen Hei, DejaVu Sans\naxes.unicode_minus: False\n")
        except OSError:
            pass

        rpc_server = _SharedRpcServer(tpl_dir)
        base_env = _build_base_env(tpl_dir)
        node_mgr = _NodeStandbyManager(tpl_dir, base_env)
        node_mgr.start()
        zygote_mgr = _ZygoteManager(tpl_dir, base_env)
        zygote_mgr.start(wait=True)
        node_mgr.wait_ready()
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
                    args=(run_id, lang, code, cwd, tpl_dir, runs_dir, rpc_server, base_env, extra_env, zygote_mgr, node_mgr),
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
                    cstate = entry
                    reply_obj = {k: v for k, v in msg.items() if k not in ("type", "runId")}
                    try:
                        data = (json.dumps(reply_obj, ensure_ascii=False) + "\n").encode("utf-8")
                        rpc_server.enqueue_reply(cstate, data)
                    except Exception:
                        rpc_server.disconnect_conns([cstate])
    finally:
        global_shutdown.set()
        if rpc_server is not None:
            rpc_server.close()
        if zygote_mgr is not None:
            zygote_mgr.close()
        if node_mgr is not None:
            node_mgr.close()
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
  hi0.ui.batch(steps, stop_on_error=True)              # Execute compact multi-step UI action sequence in one turn with per-step elapsed_ms & fail-fast assertions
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
