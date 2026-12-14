/**
 * Minimal, unopinionated `hi0.studio` runtime helpers injected into the Hi0 Code Mode
 * Python SDK (`hi0.py`).
 *
 * Gives ANY external Agent clean process lifecycle & port health verification to serve
 * its OWN custom Deliverable Studio web UI + real container software backend (Blender,
 * FFmpeg, GIMP, Inkscape, LibreOffice, Python, DuckDB, Node, etc.), mounted beside the
 * chat via `hi0_present(title=..., app={"port": port, "path": "/"}, imagePath=..., files=[...])`.
 */

export const HI0_PYTHON_STUDIO_SDK_SOURCE = String.raw`
import re as _hi0_re
import socket as _hi0_socket
import subprocess as _hi0_subprocess
import urllib.error as _hi0_urllib_err
import urllib.request as _hi0_urllib_req


class _StudioNamespace:
    def serve_http(
        self,
        name,
        port,
        script_code,
        executable=None,
        args=None,
        env=None,
        health_path="/health",
        health_timeout=45.0,
    ):
        """Write, detach, and health-verify ANY custom Deliverable Studio HTTP server inside the container."""
        safe = _hi0_re.sub(r"[^a-zA-Z0-9_-]", "-", str(name or "studio")).strip("-")[:40] or "studio"
        port_i = int(port)
        studio_dir = os.path.join("/workspace/.hi0-studios", safe)
        os.makedirs(studio_dir, exist_ok=True)
        script_path = os.path.join(studio_dir, "server.py")
        log_path = f"/tmp/hi0-studio-{safe}.log"
        with open(script_path, "w", encoding="utf-8") as f:
            f.write(script_code)

        def _kill_pgid(_pgid, _sig):
            if not isinstance(_pgid, int) or _pgid <= 1 or _pgid == os.getpgrp():
                return False
            try:
                os.killpg(_pgid, _sig)
                return True
            except Exception:
                return False

        def _kill_proc_tree(_pid, _sig, _explicit_pgid=None):
            if _explicit_pgid is not None and _kill_pgid(_explicit_pgid, _sig):
                return
            if not isinstance(_pid, int) or _pid <= 1 or _pid == os.getpid():
                return
            try:
                _pgid = os.getpgid(_pid)
                if _kill_pgid(_pgid, _sig):
                    return
            except Exception:
                pass
            if _kill_pgid(_pid, _sig):
                return
            try:
                os.kill(_pid, _sig)
            except Exception:
                pass

        def _kill_matching_scripts(_script_path):
            if not _script_path:
                return
            _my_pid = os.getpid()
            _my_pgrp = os.getpgrp()
            _matched = []
            try:
                for _e in os.listdir("/proc"):
                    if not _e.isdigit():
                        continue
                    _p = int(_e)
                    if _p <= 1 or _p == _my_pid:
                        continue
                    try:
                        with open(f"/proc/{_p}/cmdline", "rb") as _cf:
                            _cmd = _cf.read().replace(b"\x00", b" ").decode("utf-8", errors="ignore")
                        if _script_path in _cmd:
                            _matched.append(_p)
                    except Exception:
                        continue
            except Exception:
                pass
            for _p in _matched:
                _kill_proc_tree(_p, 15)
            if _matched:
                time.sleep(0.25)
                for _p in _matched:
                    _kill_proc_tree(_p, 9)

        _kill_matching_scripts(script_path)

        # Enforce container-side LRU cap (max 3 concurrent studio backends) and evict any stale
        # studio previously bound to the exact same port (killing full process group incl. workers!).
        reg_path = "/tmp/hi0-studios-registry.json"
        reg = {}
        try:
            if os.path.exists(reg_path):
                with open(reg_path, "r", encoding="utf-8") as rf:
                    reg = json.load(rf) or {}
        except Exception:
            reg = {}
        # Drop entries whose leader exited, reaping any surviving child workers in their process group!
        _orphan_pgids = []
        for _k, _v in list(reg.items()):
            if not isinstance(_v, dict):
                reg.pop(_k, None)
                continue
            _pid = _v.get("pid")
            _pgid = _v.get("pgid") or _pid
            if isinstance(_pid, int) and _pid > 1 and not os.path.exists(f"/proc/{_pid}"):
                if isinstance(_pgid, int) and _pgid > 1 and _pgid != os.getpgrp():
                    try:
                        os.killpg(_pgid, 0)
                        _orphan_pgids.append(_pgid)
                    except Exception:
                        pass
                reg.pop(_k, None)
        if _orphan_pgids:
            for _pg in _orphan_pgids:
                _kill_pgid(_pg, 15)
            time.sleep(0.2)
            for _pg in _orphan_pgids:
                _kill_pgid(_pg, 9)
        for _k, _v in list(reg.items()):
            if isinstance(_v, dict) and int(_v.get("port") or 0) == port_i:
                _kill_matching_scripts(_v.get("scriptPath"))
                _kill_proc_tree(_v.get("pid"), 15, _v.get("pgid"))
                time.sleep(0.15)
                _kill_proc_tree(_v.get("pid"), 9, _v.get("pgid"))
                reg.pop(_k, None)
        reg = {k: v for k, v in reg.items() if isinstance(v, dict) and v.get("scriptPath") != script_path}
        while len(reg) >= 3:
            oldest_k = min(reg.keys(), key=lambda k: float(reg[k].get("ts") or 0))
            victim = reg.pop(oldest_k, None) or {}
            _kill_matching_scripts(victim.get("scriptPath"))
            _kill_proc_tree(victim.get("pid"), 15, victim.get("pgid"))
            time.sleep(0.15)
            _kill_proc_tree(victim.get("pid"), 9, victim.get("pgid"))

        # Pure-Python /proc/net/tcp port-owner eviction so unregistered stale servers on port_i
        # can NEVER hijack health checks and serve the wrong Studio!
        def _is_port_listening(_p):
            try:
                _s = _hi0_socket.socket(_hi0_socket.AF_INET, _hi0_socket.SOCK_STREAM)
                _s.settimeout(0.25)
                try:
                    return _s.connect_ex(("127.0.0.1", _p)) == 0
                finally:
                    _s.close()
            except Exception:
                return False

        def _evict_port_owners(_p, _sig=15):
            try:
                _hex_port = f"{_p:04X}"
                _inodes = set()
                for _tbl in ("/proc/net/tcp", "/proc/net/tcp6"):
                    if not os.path.exists(_tbl):
                        continue
                    with open(_tbl, "r", encoding="utf-8", errors="ignore") as _tf:
                        for _line in list(_tf)[1:]:
                            _cols = _line.split()
                            if len(_cols) >= 10 and _cols[3] == "0A" and _cols[1].endswith(":" + _hex_port):
                                _inodes.add(_cols[9])
                if not _inodes:
                    return
                _my_pid = os.getpid()
                for _entry in os.listdir("/proc"):
                    if not _entry.isdigit():
                        continue
                    _pid = int(_entry)
                    if _pid == _my_pid or _pid <= 1:
                        continue
                    _fd_dir = f"/proc/{_pid}/fd"
                    try:
                        for _fd in os.listdir(_fd_dir):
                            _link = os.readlink(f"{_fd_dir}/{_fd}")
                            if _link.startswith("socket:[") and _link[8:-1] in _inodes:
                                try:
                                    os.kill(_pid, _sig)
                                except Exception:
                                    pass
                                break
                    except Exception:
                        continue
            except Exception:
                pass

        if _is_port_listening(port_i):
            _evict_port_owners(port_i, 15)
            _wait_term = time.time() + 1.5
            while _is_port_listening(port_i) and time.time() < _wait_term:
                time.sleep(0.1)
            if _is_port_listening(port_i):
                _evict_port_owners(port_i, 9)
                _wait_kill = time.time() + 1.5
                while _is_port_listening(port_i) and time.time() < _wait_kill:
                    time.sleep(0.1)
        if _is_port_listening(port_i):
            raise RuntimeError(f"Port {port_i} is still occupied by another process; choose a different port for Studio '{safe}'.")

        cmd = [executable or "python3"] + list(args or []) + [script_path]
        run_env = os.environ.copy()
        run_env["PORT"] = str(port_i)
        kit_dir = "/workspace/.hi0/studio-kit"
        if os.path.isdir(kit_dir):
            prev_pp = run_env.get("PYTHONPATH", "")
            run_env["PYTHONPATH"] = f"{kit_dir}:{prev_pp}" if prev_pp else kit_dir
        if env:
            run_env.update({str(k): str(v) for k, v in env.items()})
        with open(log_path, "wb") as logf:
            proc = _hi0_subprocess.Popen(
                cmd,
                stdin=_hi0_subprocess.DEVNULL,
                stdout=logf,
                stderr=logf,
                env=run_env,
                start_new_session=True,
            )

        reg[safe] = {
            "port": port_i,
            "scriptPath": script_path,
            "pid": proc.pid,
            "pgid": proc.pid,
            "ts": time.time(),
        }
        try:
            _tmp_reg = f"{reg_path}.{os.getpid()}.tmp"
            with open(_tmp_reg, "w", encoding="utf-8") as wf:
                json.dump(reg, wf)
            os.replace(_tmp_reg, reg_path)
        except Exception:
            pass

        probe_paths = [health_path or "/health"]
        if probe_paths[0] != "/":
            probe_paths.append("/")

        deadline = time.time() + float(health_timeout)
        health = None
        ready = False
        while time.time() < deadline:
            if proc.poll() is not None:
                break
            for pp in probe_paths:
                try:
                    with _hi0_urllib_req.urlopen(f"http://127.0.0.1:{port_i}{pp}", timeout=1.0) as r:
                        raw = r.read(65536).decode("utf-8", errors="replace")
                        if 200 <= r.status < 400 and proc.poll() is None:
                            ready = True
                            try:
                                health = json.loads(raw)
                            except Exception:
                                health = {"ok": True, "status": r.status, "path": pp}
                            break
                except _hi0_urllib_err.HTTPError as e:
                    if e.code == 404 and pp != "/":
                        continue
                except Exception:
                    break
            if ready:
                break
            time.sleep(0.2)

        if not ready:
            _kill_proc_tree(proc.pid, 15, proc.pid)
            time.sleep(0.2)
            _kill_proc_tree(proc.pid, 9, proc.pid)
            reg.pop(safe, None)
            try:
                _tmp_reg = f"{reg_path}.{os.getpid()}.tmp"
                with open(_tmp_reg, "w", encoding="utf-8") as wf:
                    json.dump(reg, wf)
                os.replace(_tmp_reg, reg_path)
            except Exception:
                pass
            tail = ""
            try:
                with open(log_path, "r", encoding="utf-8", errors="replace") as lf:
                    tail = lf.read()[-2400:]
            except Exception:
                pass
            raise RuntimeError(f"Studio '{safe}' failed to become healthy on port {port_i}:\n{tail}")

        return {
            "ok": True,
            "name": safe,
            "port": port_i,
            "health": health,
            "scriptPath": script_path,
            "logPath": log_path,
        }

    def serve_dir(self, name, port, root_dir, health_timeout=15.0):
        """Serve any static directory (HTML/CSS/JS/WebGL/SVG/media) as a live Deliverable Studio."""
        abs_root = os.path.abspath(root_dir)
        if not os.path.isdir(abs_root):
            raise RuntimeError(f"Studio directory not found: {abs_root}")
        code = (
            "import functools, http.server, os\n"
            f"ROOT = {json.dumps(abs_root)}\n"
            f"PORT = {int(port)}\n"
            "handler = functools.partial(http.server.SimpleHTTPRequestHandler, directory=ROOT)\n"
            "http.server.ThreadingHTTPServer(('127.0.0.1', PORT), handler).serve_forever()\n"
        )
        return self.serve_http(name, port, code, health_path="/", health_timeout=health_timeout)


studio = _StudioNamespace()
`;
