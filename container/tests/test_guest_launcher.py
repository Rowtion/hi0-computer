import contextlib
import json
import os
import signal
import subprocess
import sys
import tempfile
import threading
import time
import unittest
import urllib.error
import urllib.request
from http.server import ThreadingHTTPServer
from typing import Any
from unittest import mock

CONTAINER_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if CONTAINER_DIR not in sys.path:
    sys.path.insert(0, CONTAINER_DIR)

import guest_launcher
from hi0_guest import atspi_bridge, dev_ports


class GuestLauncherTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.workspace = os.path.join(self.tmp.name, "workspace")
        self.desktop_sys = os.path.join(self.tmp.name, "usr-apps")
        self.desktop_user = os.path.join(self.tmp.name, "user-apps")
        self.runtime_dir = os.path.join(self.tmp.name, "runtime")
        self.log_dir = os.path.join(self.tmp.name, "logs")
        self.fw_path = os.path.join(self.tmp.name, "hi0-firewall.json")

        for d in (
            self.workspace,
            self.desktop_sys,
            self.desktop_user,
            self.runtime_dir,
            self.log_dir,
        ):
            os.makedirs(d, exist_ok=True)

        self.patches: list[Any] = [
            mock.patch.object(guest_launcher, "WORKSPACE_DIR", self.workspace),
            mock.patch.object(
                guest_launcher,
                "DESKTOP_APP_DIRS",
                [self.desktop_sys, self.desktop_user],
            ),
            mock.patch.object(guest_launcher, "RUNTIME_DIR", self.runtime_dir),
            mock.patch.object(
                guest_launcher,
                "WAYLAND_SOCKET",
                os.path.join(self.runtime_dir, "wayland-0"),
            ),
            mock.patch.object(guest_launcher, "LOG_DIR", self.log_dir),
            mock.patch.object(guest_launcher, "FIREWALL_STATUS_PATH", self.fw_path),
            mock.patch.object(guest_launcher, "PROCESSES", {}),
            mock.patch.object(guest_launcher, "RETIRED_PROCS", []),
            mock.patch.object(dev_ports, "PROC_NET_TCP_PATHS", ()),
        ]
        for p in self.patches:
            p.start()
        guest_launcher.invalidate_app_discovery_caches()
        guest_launcher.invalidate_env_cache()

    def tearDown(self) -> None:
        for p in reversed(self.patches):
            p.stop()
        self.tmp.cleanup()

    def test_builtins_only_foot_and_dynamic_desktop_discovery(self) -> None:
        # Only `foot` is built in; no preinstalled catalog or capability packs remain
        self.assertEqual([a["id"] for a in guest_launcher.BUILTIN_APPS], ["foot"])
        self.assertFalse(hasattr(guest_launcher, "load_app_catalog"))
        self.assertFalse(hasattr(guest_launcher, "inspect_capabilities"))
        self.assertFalse(hasattr(guest_launcher, "install_app"))

        # Without any .desktop files, _resolve_all_apps returns only `foot`
        items, by_id = guest_launcher._resolve_all_apps()
        self.assertEqual(list(by_id.keys()), ["foot"])
        self.assertEqual(len(items), 1)
        self.assertTrue(by_id["foot"]["preinstalled"])
        self.assertTrue(by_id["foot"]["pinnedInDock"])

        # Dynamically discovered .desktop files from system & user dirs appear immediately
        py_bin = sys.executable
        with open(
            os.path.join(self.desktop_sys, "gimp.desktop"), "w", encoding="utf-8"
        ) as f:
            f.write(
                f"""[Desktop Entry]
Type=Application
Name=GIMP
Comment=Image Editor
Exec={py_bin} --gimp %U
Categories=Graphics;
StartupWMClass=gimp-3.0
"""
            )
        with open(
            os.path.join(self.desktop_user, "my-tool.desktop"), "w", encoding="utf-8"
        ) as f:
            f.write(
                f"""[Desktop Entry]
Type=Application
Name=My User Tool
Exec={py_bin}
Categories=Development;
X-Hi0-Managed=true
"""
            )
        _items2, by_id2 = guest_launcher._resolve_all_apps()
        self.assertEqual(set(by_id2.keys()), {"foot", "gimp", "my-tool"})
        self.assertEqual(by_id2["gimp"]["wmAppIds"], ["gimp-3.0"])
        self.assertEqual(by_id2["gimp"]["category"], "create")
        self.assertEqual(by_id2["my-tool"]["category"], "dev")
        self.assertTrue(by_id2["gimp"]["installed"])
        self.assertTrue(by_id2["my-tool"]["installed"])
        self.assertTrue(by_id2["foot"]["preinstalled"])

    def test_desktop_parsing_filters_and_deduplicates(self) -> None:
        py_bin = sys.executable

        # Valid GUI desktop entry with field codes and a [Desktop Action] block that must NOT clobber Name/Exec
        valid_path = os.path.join(self.desktop_sys, "org.example.Editor.desktop")
        with open(valid_path, "w", encoding="utf-8") as f:
            f.write(
                f"""[Desktop Entry]
Type=Application
Name=Example Editor
Name[zh_CN]=示例编辑器
Comment=Edit plain text
Exec={py_bin} -m http.server %U %%flag
Categories=GTK;Development;TextEditor;
Terminal=false
NoDisplay=false

[Desktop Action new-window]
Name=New Window
Exec={py_bin} --wrong
"""
            )

        # Hidden / NoDisplay / Terminal entries must be skipped
        for fname, extra in (
            ("hidden.desktop", "Hidden=true"),
            ("nodisplay.desktop", "NoDisplay=true"),
            ("term.desktop", "Terminal=true"),
            ("link.desktop", "Type=Link"),
        ):
            with open(
                os.path.join(self.desktop_sys, fname), "w", encoding="utf-8"
            ) as f:
                f.write(
                    f"""[Desktop Entry]
Name=SkipMe
Exec={py_bin}
{extra}
"""
                )

        # Catalog duplicate (e.g. gimp.desktop) should be deduplicated when exclude_ids includes gimp
        with open(
            os.path.join(self.desktop_sys, "gimp.desktop"), "w", encoding="utf-8"
        ) as f:
            f.write(
                f"""[Desktop Entry]
Type=Application
Name=GNU Image Manipulation Program
Exec={py_bin}
"""
            )

        apps = guest_launcher.discover_desktop_apps(
            exclude_ids={"gimp"}, exclude_bins={"foot"}
        )
        self.assertEqual(len(apps), 1)
        app = apps[0]
        self.assertEqual(app["id"], "org-example-editor")
        self.assertEqual(app["title"], "Example Editor")
        self.assertEqual(app["kind"], "desktop")
        self.assertEqual(app["category"], "dev")
        self.assertEqual(app["description"], "Edit plain text")
        self.assertEqual(app["execCmd"], [py_bin, "-m", "http.server", "%flag"])

    def test_browser_url_validation_rejects_dangerous_schemes(self) -> None:
        for bad_url in (
            "javascript:alert(1)",
            "file:///etc/passwd",
            "data:text/html,<h1>x</h1>",
            "not-a-url",
            "https://",
            "",
        ):
            with self.assertRaises(ValueError, msg=f"Expected rejection for {bad_url}"):
                guest_launcher.validate_browser_url(bad_url)

        self.assertEqual(
            guest_launcher.validate_browser_url("https://docs.example.com/guide"),
            "https://docs.example.com/guide",
        )
        self.assertEqual(
            guest_launcher.validate_browser_url("http://127.0.0.1:8000/app"),
            "http://127.0.0.1:8000/app",
        )

    def test_uninstall_removes_only_user_installed_apps_and_protects_foot(self) -> None:
        import hi0_app

        # Builtin `foot` cannot be uninstalled
        foot_res = guest_launcher.uninstall_app("foot")
        self.assertFalse(foot_res["ok"])
        self.assertEqual(foot_res.get("status"), 400)

        # Invalid slug rejected
        bad_res = guest_launcher.uninstall_app("../evil")
        self.assertFalse(bad_res["ok"])
        self.assertEqual(bad_res.get("status"), 400)

        # Register a user app under USER_APPS_DIR and uninstall via guest_launcher.uninstall_app
        user_root = os.path.join(self.tmp.name, "hi0-user-apps")
        script = os.path.join(self.tmp.name, "demo_gui.py")
        with open(script, "w", encoding="utf-8") as f:
            f.write("#!/usr/bin/env python3\nprint('demo')\n")
        reg = hi0_app.register_native_app(
            name="Demo GUI", exec_spec=script, root=user_root
        )
        self.assertTrue(reg["ok"], reg)
        self.assertTrue(os.path.isfile(reg["desktopPath"]))

        with mock.patch.object(guest_launcher, "USER_APPS_DIR", user_root):
            rm = guest_launcher.uninstall_app("demo-gui")
            self.assertTrue(rm["ok"], rm)
            self.assertEqual(rm["uninstalled"], "demo-gui")
            self.assertFalse(os.path.exists(reg["desktopPath"]))
            self.assertFalse(os.path.exists(reg["wrapper"]))

            # Non-existent / system-only app returns 404
            missing = guest_launcher.uninstall_app("demo-gui")
            self.assertFalse(missing["ok"])
            self.assertEqual(missing.get("status"), 404)

    def _spawn_session_leader_with_child(
        self,
        *,
        leader_ignore_term: bool = False,
        child_ignore_term: bool = False,
    ) -> tuple[subprocess.Popen[bytes], int]:
        """Spawn a start_new_session leader process with a sleeping child in the same pgrp."""
        import time

        child_pid_file = os.path.join(
            self.tmp.name,
            f"child-{int(leader_ignore_term)}-{int(child_ignore_term)}-{time.monotonic_ns()}.pid",
        )
        child_code = (
            "import signal, time\n"
            + (
                "signal.signal(signal.SIGTERM, signal.SIG_IGN)\n"
                if child_ignore_term
                else ""
            )
            + "time.sleep(60)\n"
        )
        leader_code = (
            "import signal, subprocess, sys, time\n"
            + (
                "signal.signal(signal.SIGTERM, signal.SIG_IGN)\n"
                if leader_ignore_term
                else ""
            )
            + "child = subprocess.Popen([sys.executable, '-c', sys.argv[2]])\n"
            + "with open(sys.argv[1], 'w', encoding='utf-8') as f:\n"
            + "    f.write(str(child.pid))\n"
            + "time.sleep(60)\n"
        )
        proc = subprocess.Popen(
            [sys.executable, "-c", leader_code, child_pid_file, child_code],
            start_new_session=True,
        )
        deadline = time.monotonic() + 5.0
        child_pid: int | None = None
        while time.monotonic() < deadline:
            if os.path.isfile(child_pid_file):
                with open(child_pid_file, encoding="utf-8") as f:
                    raw = f.read().strip()
                if raw.isdigit():
                    child_pid = int(raw)
                    break
            time.sleep(0.02)
        if child_pid is None:
            with contextlib.suppress(OSError):
                os.killpg(proc.pid, signal.SIGKILL)
            proc.wait(timeout=2.0)
            self.fail("Timed out waiting for spawned child PID")
        return proc, child_pid

    def _assert_pid_not_alive(self, pid: int, timeout: float = 2.0) -> None:
        import time

        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            try:
                os.kill(pid, 0)
            except ProcessLookupError:
                return
            except PermissionError:
                pass
            stat_path = f"/proc/{pid}/stat"
            if os.path.isfile(stat_path):
                try:
                    with open(stat_path, encoding="utf-8") as f:
                        stat_txt = f.read()
                    rparen = stat_txt.rfind(")")
                    if rparen != -1 and stat_txt[rparen + 2 : rparen + 3] == "Z":
                        return
                except OSError:
                    return
            time.sleep(0.02)
        self.fail(f"Process {pid} is still alive after uninstall teardown")

    def test_uninstall_terminates_running_app_process_group_with_sigterm(self) -> None:
        import hi0_app

        user_root = os.path.join(self.tmp.name, "hi0-user-apps-term")
        script = os.path.join(self.tmp.name, "term_app.py")
        with open(script, "w", encoding="utf-8") as f:
            f.write("#!/usr/bin/env python3\nprint('term')\n")
        reg = hi0_app.register_native_app(
            name="Term App", exec_spec=script, root=user_root
        )
        self.assertTrue(reg["ok"], reg)

        proc, child_pid = self._spawn_session_leader_with_child()
        try:
            guest_launcher.PROCESSES["term-app"] = proc
            with mock.patch.object(guest_launcher, "USER_APPS_DIR", user_root):
                rm = guest_launcher.uninstall_app("term-app")
            self.assertTrue(rm["ok"], rm)
            self.assertIsNotNone(proc.poll())
            self._assert_pid_not_alive(child_pid)
            self.assertNotIn("term-app", guest_launcher.PROCESSES)
            self.assertEqual(guest_launcher.RETIRED_PROCS, [])
            self.assertFalse(os.path.exists(reg["desktopPath"]))
        finally:
            with contextlib.suppress(OSError):
                os.killpg(proc.pid, signal.SIGKILL)
            with contextlib.suppress(OSError, subprocess.SubprocessError):
                proc.wait(timeout=2.0)

    def test_uninstall_escalates_to_sigkill_when_process_group_ignores_sigterm(
        self,
    ) -> None:
        import hi0_app

        user_root = os.path.join(self.tmp.name, "hi0-user-apps-kill")
        script = os.path.join(self.tmp.name, "kill_app.py")
        with open(script, "w", encoding="utf-8") as f:
            f.write("#!/usr/bin/env python3\nprint('kill')\n")
        reg = hi0_app.register_native_app(
            name="Kill App", exec_spec=script, root=user_root
        )
        self.assertTrue(reg["ok"], reg)

        proc, child_pid = self._spawn_session_leader_with_child(
            leader_ignore_term=True,
            child_ignore_term=True,
        )
        try:
            guest_launcher.PROCESSES["kill-app"] = proc
            with (
                mock.patch.object(guest_launcher, "USER_APPS_DIR", user_root),
                mock.patch.object(guest_launcher, "_UNINSTALL_STOP_GRACE_SEC", 0.2),
            ):
                rm = guest_launcher.uninstall_app("kill-app")
            self.assertTrue(rm["ok"], rm)
            self.assertEqual(proc.poll(), -signal.SIGKILL)
            self._assert_pid_not_alive(child_pid)
            self.assertEqual(guest_launcher.RETIRED_PROCS, [])
            self.assertFalse(os.path.exists(reg["desktopPath"]))
        finally:
            with contextlib.suppress(OSError):
                os.killpg(proc.pid, signal.SIGKILL)
            with contextlib.suppress(OSError, subprocess.SubprocessError):
                proc.wait(timeout=2.0)

    def test_uninstall_sigkills_surviving_child_after_leader_exits_on_sigterm(
        self,
    ) -> None:
        import hi0_app

        user_root = os.path.join(self.tmp.name, "hi0-user-apps-child-kill")
        script = os.path.join(self.tmp.name, "orphan_child_app.py")
        with open(script, "w", encoding="utf-8") as f:
            f.write("#!/usr/bin/env python3\nprint('orphan')\n")
        reg = hi0_app.register_native_app(
            name="Orphan Child App", exec_spec=script, root=user_root
        )
        self.assertTrue(reg["ok"], reg)

        proc, child_pid = self._spawn_session_leader_with_child(
            leader_ignore_term=False,
            child_ignore_term=True,
        )
        try:
            guest_launcher.PROCESSES["orphan-child-app"] = proc
            with (
                mock.patch.object(guest_launcher, "USER_APPS_DIR", user_root),
                mock.patch.object(guest_launcher, "_UNINSTALL_STOP_GRACE_SEC", 0.2),
            ):
                rm = guest_launcher.uninstall_app("orphan-child-app")
            self.assertTrue(rm["ok"], rm)
            self.assertEqual(proc.poll(), -signal.SIGTERM)
            self._assert_pid_not_alive(child_pid)
            self.assertEqual(guest_launcher.RETIRED_PROCS, [])
        finally:
            with contextlib.suppress(OSError):
                os.killpg(proc.pid, signal.SIGKILL)
            with contextlib.suppress(OSError, subprocess.SubprocessError):
                proc.wait(timeout=2.0)

    def test_uninstall_tracks_unexited_proc_in_retired_procs_and_guards_pgrp(
        self,
    ) -> None:
        import hi0_app

        user_root = os.path.join(self.tmp.name, "hi0-user-apps-retired")
        script = os.path.join(self.tmp.name, "stubborn_app.py")
        with open(script, "w", encoding="utf-8") as f:
            f.write("#!/usr/bin/env python3\nprint('stubborn')\n")
        reg = hi0_app.register_native_app(
            name="Stubborn App", exec_spec=script, root=user_root
        )
        self.assertTrue(reg["ok"], reg)

        events: list[str] = []

        class _StubbornProc:
            pid = os.getpid()

            def poll(self) -> None:
                return None

            def terminate(self) -> None:
                events.append("terminate")

            def kill(self) -> None:
                events.append("kill")

            def wait(self, timeout: float | None = None) -> int:
                events.append(f"wait:{timeout}")
                raise subprocess.TimeoutExpired(cmd="stubborn", timeout=timeout or 0.0)

        stub_proc = _StubbornProc()
        guest_launcher.PROCESSES["stubborn-app"] = stub_proc
        orig_remove = hi0_app.remove_user_app

        def _tracked_remove(app_id: str, *, root: str | None = None) -> dict:
            events.append("remove_user_app")
            return orig_remove(app_id, root=root)

        with (
            mock.patch.object(guest_launcher, "USER_APPS_DIR", user_root),
            mock.patch.object(guest_launcher, "_UNINSTALL_STOP_GRACE_SEC", 0.2),
            mock.patch.object(os, "killpg") as mock_killpg,
            mock.patch.object(hi0_app, "remove_user_app", side_effect=_tracked_remove),
        ):
            rm = guest_launcher.uninstall_app("stubborn-app")

        self.assertTrue(rm["ok"], rm)
        mock_killpg.assert_not_called()
        self.assertIn(stub_proc, guest_launcher.RETIRED_PROCS)
        self.assertNotIn("stubborn-app", guest_launcher.PROCESSES)
        self.assertEqual(
            events,
            ["terminate", "wait:0.2", "kill", "wait:1.0", "remove_user_app"],
        )

    def test_builtin_launch_flags_and_removed_legacy_apps(self) -> None:
        # Only `foot` is built in
        self.assertEqual(
            guest_launcher.build_app_cmd("foot"),
            ["foot", f"--working-directory={self.workspace}"],
        )

        # Removed apps must not resolve in build_app_cmd unless dynamically installed via .desktop
        for removed_app in (
            "chromium",
            "nautilus",
            "pcmanfm",
            "l3afpad",
            "canvas",
            "eog",
            "gnome-text-editor",
            "papers",
        ):
            with self.assertRaises(
                ValueError, msg=f"Removed app {removed_app} must be rejected"
            ):
                guest_launcher.build_app_cmd(removed_app)

    def test_firewall_status_reading_and_http_endpoints(self) -> None:
        # Missing firewall file -> inactive
        status = guest_launcher.status_payload()
        self.assertFalse(status["firewallActive"])
        self.assertEqual(status["blockedCidrs"], [])

        # Active firewall status file
        with open(self.fw_path, "w", encoding="utf-8") as f:
            json.dump(
                {
                    "firewallActive": True,
                    "blockedCidrs": ["10.0.0.0/8", "192.168.0.0/16"],
                },
                f,
            )

        server = ThreadingHTTPServer(("127.0.0.1", 0), guest_launcher.Handler)
        port = server.server_address[1]
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        test_token = "test-launcher-token-fw"
        auth_headers = {"X-Hi0-Launcher-Token": test_token}
        try:
            with mock.patch.dict(os.environ, {"HI0_LAUNCHER_TOKEN": test_token}):
                # GET /health
                health_req = urllib.request.Request(
                    f"http://127.0.0.1:{port}/health", headers=auth_headers
                )
                with urllib.request.urlopen(health_req, timeout=5) as resp:
                    self.assertEqual(resp.status, 200)
                    health = json.loads(resp.read().decode("utf-8"))
                self.assertTrue(health["ok"])
                self.assertTrue(health["firewallActive"])
                self.assertNotIn("cdpReady", health)
                self.assertEqual(
                    health["blockedCidrs"], ["10.0.0.0/8", "192.168.0.0/16"]
                )
                app_ids = {a["id"] for a in health["apps"]}
                self.assertTrue(
                    any(a["id"] == "foot" and a["pinnedInDock"] for a in health["apps"])
                )
                self.assertNotIn("chromium", app_ids)
                self.assertNotIn("nautilus", app_ids)
                self.assertNotIn("canvas", app_ids)
                self.assertFalse(any(a.get("kind") == "webapp" for a in health["apps"]))

                # DELETE /apps/uninstall removes user-installed apps and protects built-in `foot`
                rm_foot_req = urllib.request.Request(
                    f"http://127.0.0.1:{port}/apps/uninstall?id=foot",
                    headers=auth_headers,
                    method="DELETE",
                )
                with self.assertRaises(urllib.error.HTTPError) as rm_ctx:
                    urllib.request.urlopen(rm_foot_req, timeout=5)
                self.assertEqual(rm_ctx.exception.code, 400)

                # Legacy /apps/webapp endpoints are removed (404)
                req = urllib.request.Request(
                    f"http://127.0.0.1:{port}/apps/webapp",
                    data=json.dumps(
                        {"title": "Linear Custom", "url": "https://linear.app/team"}
                    ).encode("utf-8"),
                    headers={"Content-Type": "application/json", **auth_headers},
                    method="POST",
                )
                with self.assertRaises(urllib.error.HTTPError) as ctx:
                    urllib.request.urlopen(req, timeout=5)
                self.assertEqual(ctx.exception.code, 404)

                del_req = urllib.request.Request(
                    f"http://127.0.0.1:{port}/apps/webapp?id=webapp-linear-custom",
                    headers=auth_headers,
                    method="DELETE",
                )
                with self.assertRaises(urllib.error.HTTPError) as ctx:
                    urllib.request.urlopen(del_req, timeout=5)
                self.assertEqual(ctx.exception.code, 404)

                # POST /launch with a direct URL returns HOST_BROWSER_REQUIRED (no container Chromium spawn)
                url_req = urllib.request.Request(
                    f"http://127.0.0.1:{port}/launch",
                    data=json.dumps({"app": "https://www.notion.so"}).encode("utf-8"),
                    headers={"Content-Type": "application/json", **auth_headers},
                    method="POST",
                )
                with self.assertRaises(urllib.error.HTTPError) as url_ctx:
                    urllib.request.urlopen(url_req, timeout=5)
                self.assertEqual(url_ctx.exception.code, 400)
                url_body = json.loads(url_ctx.exception.read().decode("utf-8"))
                self.assertEqual(url_body.get("code"), "HOST_BROWSER_REQUIRED")

                # POST /launch with foot spawns Wayland terminal and strips HI0_LAUNCHER_TOKEN
                fake_proc = mock.MagicMock()
                fake_proc.pid = 4242
                fake_proc.poll.return_value = None
                with (
                    mock.patch.object(
                        guest_launcher, "is_entry_installed", return_value=True
                    ),
                    mock.patch(
                        "subprocess.Popen", return_value=fake_proc
                    ) as popen_mock,
                ):
                    launch_req = urllib.request.Request(
                        f"http://127.0.0.1:{port}/launch",
                        data=json.dumps({"app": "foot"}).encode("utf-8"),
                        headers={"Content-Type": "application/json", **auth_headers},
                        method="POST",
                    )
                    with urllib.request.urlopen(launch_req, timeout=5) as resp:
                        self.assertEqual(resp.status, 200)
                        launched = json.loads(resp.read().decode("utf-8"))
                self.assertTrue(launched["ok"])
                self.assertEqual(launched["app"], "foot")
                self.assertEqual(
                    popen_mock.call_args[1]["env"]["WAYLAND_DISPLAY"], "wayland-0"
                )
                self.assertNotIn("HI0_LAUNCHER_TOKEN", popen_mock.call_args[1]["env"])
        finally:
            server.shutdown()
            server.server_close()

    def test_gui_env_wayland_defaults_and_dynamic_gsk_renderer(self) -> None:
        gpu_path = os.path.join(self.runtime_dir, "gpu.json")
        # 1. Missing gpu.json -> GSK_RENDERER=cairo set dynamically
        with (
            mock.patch.object(guest_launcher, "GPU_STATUS_PATH", gpu_path),
            mock.patch.dict(os.environ, {}, clear=False),
        ):
            os.environ.pop("GSK_RENDERER", None)
            os.environ.pop("HI0_GPU", None)
            env = guest_launcher._gui_env()
        self.assertEqual(env["GDK_BACKEND"], "wayland")
        self.assertEqual(env["QT_QPA_PLATFORM"], "wayland")
        self.assertEqual(env["ELECTRON_OZONE_PLATFORM_HINT"], "wayland")
        self.assertEqual(env["MOZ_ENABLE_WAYLAND"], "1")
        self.assertEqual(env["SDL_VIDEODRIVER"], "wayland")
        self.assertEqual(env["SAL_USE_VCLPLUGIN"], "gtk3")
        self.assertEqual(env["UV_TOOL_DIR"], "/opt/hi0-apps/user/uv/tools")
        self.assertEqual(env["UV_TOOL_BIN_DIR"], "/opt/hi0-apps/user/bin")
        self.assertEqual(env["UV_CACHE_DIR"], "/opt/hi0-apps/user/uv/cache")
        self.assertEqual(env["PYTHONUSERBASE"], "/opt/hi0-apps/user/python")
        self.assertIn("/opt/hi0-apps/user/python/bin", env["PATH"])
        self.assertNotIn("py-tools", env["PATH"])
        self.assertEqual(env.get("GSK_RENDERER"), "cairo")

        # 2. active=false with Mesa DRI files present -> still forces GSK_RENDERER=cairo
        dri_dir = os.path.join(self.tmp.name, "usr-lib", "x86_64-linux-gnu", "dri")
        os.makedirs(dri_dir, exist_ok=True)
        with open(os.path.join(dri_dir, "libdril_dri.so"), "wb") as f:
            f.write(b"\x7fELF")
        with open(gpu_path, "w", encoding="utf-8") as f:
            json.dump(
                {
                    "mode": "auto",
                    "available": False,
                    "active": False,
                    "backend": "software",
                },
                f,
            )
        with (
            mock.patch.object(guest_launcher, "GPU_STATUS_PATH", gpu_path),
            mock.patch.dict(os.environ, {}, clear=False),
        ):
            os.environ.pop("GSK_RENDERER", None)
            os.environ.pop("HI0_GPU", None)
            env_inactive = guest_launcher._gui_env()
        self.assertEqual(env_inactive.get("GSK_RENDERER"), "cairo")

        # 3. Malformed gpu.json -> falls back safely to GSK_RENDERER=cairo
        with open(gpu_path, "w", encoding="utf-8") as f:
            f.write("{not-valid-json")
        with (
            mock.patch.object(guest_launcher, "GPU_STATUS_PATH", gpu_path),
            mock.patch.dict(os.environ, {}, clear=False),
        ):
            os.environ.pop("GSK_RENDERER", None)
            os.environ.pop("HI0_GPU", None)
            env_malformed = guest_launcher._gui_env()
        self.assertEqual(env_malformed.get("GSK_RENDERER"), "cairo")

        # 4. Symlinked gpu.json -> ignored and falls back safely to GSK_RENDERER=cairo
        real_active = os.path.join(self.tmp.name, "real-gpu.json")
        with open(real_active, "w", encoding="utf-8") as f:
            json.dump(
                {
                    "mode": "auto",
                    "available": True,
                    "active": True,
                    "backend": "d3d12",
                    "wslLibDir": "/usr/lib/wsl/lib",
                },
                f,
            )
        os.unlink(gpu_path)
        os.symlink(real_active, gpu_path)
        with (
            mock.patch.object(guest_launcher, "GPU_STATUS_PATH", gpu_path),
            mock.patch.dict(os.environ, {}, clear=False),
        ):
            os.environ.pop("GSK_RENDERER", None)
            os.environ.pop("HI0_GPU", None)
            env_symlink = guest_launcher._gui_env()
        self.assertEqual(env_symlink.get("GSK_RENDERER"), "cairo")
        os.unlink(gpu_path)

        # 5. Active d3d12 gpu.json -> GSK_RENDERER stays unset, d3d12 env applied
        with open(gpu_path, "w", encoding="utf-8") as f:
            json.dump(
                {
                    "mode": "auto",
                    "available": True,
                    "active": True,
                    "backend": "d3d12",
                    "wslLibDir": "/usr/lib/wsl/lib",
                },
                f,
            )
        with (
            mock.patch.object(guest_launcher, "GPU_STATUS_PATH", gpu_path),
            mock.patch.dict(os.environ, {"HI0_GPU": "auto"}, clear=False),
        ):
            os.environ.pop("GSK_RENDERER", None)
            env_hw = guest_launcher._gui_env()
        self.assertNotIn("GSK_RENDERER", env_hw)
        self.assertEqual(env_hw.get("GALLIUM_DRIVER"), "d3d12")

        # 6. HI0_GPU software overrides beat an active d3d12 gpu.json
        for override in ("software", "off", "0", "false"):
            with (
                mock.patch.object(guest_launcher, "GPU_STATUS_PATH", gpu_path),
                mock.patch.dict(os.environ, {"HI0_GPU": override}, clear=False),
            ):
                os.environ.pop("GSK_RENDERER", None)
                os.environ.pop("GALLIUM_DRIVER", None)
                env_override = guest_launcher._gui_env()
            self.assertEqual(env_override.get("GSK_RENDERER"), "cairo")
            self.assertNotIn("GALLIUM_DRIVER", env_override)

    def test_parse_proc_stat_filters_zombies(self) -> None:
        self.assertEqual(
            guest_launcher._parse_proc_stat_state("206 (foot) Z 1 206"), "Z"
        )
        self.assertEqual(
            guest_launcher._parse_proc_stat_state("207 (app (main)) S 1 207"), "S"
        )
        self.assertEqual(
            guest_launcher._parse_proc_stat_state("208 (foot) R 1 208"), "R"
        )

    def test_atspi_app_matches_wayland_appid_to_atspi_name(self) -> None:
        self.assertTrue(
            atspi_bridge._atspi_app_matches("org.gnome.TextEditor", "gnome-text-editor")
        )
        self.assertTrue(
            atspi_bridge._atspi_app_matches("gnome-text-editor", "gnome-text-editor")
        )
        self.assertTrue(atspi_bridge._atspi_app_matches("org.gnome.Papers", "papers"))
        self.assertFalse(
            atspi_bridge._atspi_app_matches("org.gnome.Papers", "gnome-text-editor")
        )

    def test_is_running_skips_cli_and_uses_exact_comm_match(self) -> None:
        with mock.patch("subprocess.run") as run_mock:
            running, pid = guest_launcher.is_running("ripgrep")
        self.assertEqual((running, pid), (False, None))
        run_mock.assert_not_called()

        proc_dir = os.path.join(self.tmp.name, "fake-proc")
        gui_uid = (
            guest_launcher._resolve_guiuser_uid()
            if hasattr(guest_launcher, "_resolve_guiuser_uid")
            else os.getuid()
        )
        # PID 1234: alive guiuser process with 15-char truncated comm
        os.makedirs(os.path.join(proc_dir, "1234"), exist_ok=True)
        with open(os.path.join(proc_dir, "1234", "comm"), "w", encoding="utf-8") as f:
            f.write("super-long-bina\n")
        with open(os.path.join(proc_dir, "1234", "status"), "w", encoding="utf-8") as f:
            f.write(
                f"Name:\tsuper-long-bina\nState:\tS (sleeping)\nUid:\t{gui_uid}\t{gui_uid}\t{gui_uid}\t{gui_uid}\n"
            )
        # PID 1111: other-UID (non-guiuser) process with same comm (must be ignored!)
        other_uid = gui_uid + 1
        os.makedirs(os.path.join(proc_dir, "1111"), exist_ok=True)
        with open(os.path.join(proc_dir, "1111", "comm"), "w", encoding="utf-8") as f:
            f.write("super-long-bina\n")
        with open(os.path.join(proc_dir, "1111", "status"), "w", encoding="utf-8") as f:
            f.write(
                f"Name:\tsuper-long-bina\nState:\tS (sleeping)\nUid:\t{other_uid}\t{other_uid}\t{other_uid}\t{other_uid}\n"
            )
        # PID 1050: zombie guiuser process (must be ignored!)
        os.makedirs(os.path.join(proc_dir, "1050"), exist_ok=True)
        with open(os.path.join(proc_dir, "1050", "comm"), "w", encoding="utf-8") as f:
            f.write("zombie-app\n")
        with open(os.path.join(proc_dir, "1050", "status"), "w", encoding="utf-8") as f:
            f.write(
                f"Name:\tzombie-app\nState:\tZ (zombie)\nUid:\t{gui_uid}\t{gui_uid}\t{gui_uid}\t{gui_uid}\n"
            )

        with (
            mock.patch.object(guest_launcher, "PROC_ROOT", proc_dir, create=True),
            mock.patch("subprocess.run") as run_mock,
        ):
            running, pid = guest_launcher.is_running(
                "custom-editor",
                meta={
                    "id": "custom-editor",
                    "kind": "desktop",
                    "bin": "/usr/bin/super-long-binary-name",
                },
            )
            z_running, z_pid = guest_launcher.is_running(
                "zombie-app",
                meta={
                    "id": "zombie-app",
                    "kind": "desktop",
                    "bin": "/usr/bin/zombie-app",
                },
            )
        self.assertEqual((running, pid), (True, 1234))
        self.assertEqual((z_running, z_pid), (False, None))
        run_mock.assert_not_called()

    def test_relaunch_with_args_forwards_to_running_desktop_apps(self) -> None:
        py_bin = sys.executable
        with open(
            os.path.join(self.desktop_sys, "my-editor.desktop"), "w", encoding="utf-8"
        ) as f:
            f.write(
                f"""[Desktop Entry]
Type=Application
Name=My Editor
Exec={py_bin} %U
Categories=TextEditor;
"""
            )
        running_editor = mock.MagicMock()
        running_editor.pid = os.getpid()
        running_editor.poll.return_value = None
        guest_launcher.PROCESSES["my-editor"] = running_editor

        helper_proc = mock.MagicMock()
        helper_proc.pid = 7003
        helper_proc.poll.return_value = None
        with (
            mock.patch.object(guest_launcher, "is_entry_installed", return_value=True),
            mock.patch("subprocess.Popen", return_value=helper_proc) as popen_mock,
        ):
            nres = guest_launcher.launch_app("my-editor", ["/workspace/out/notes.txt"])
        self.assertTrue(nres["ok"])
        self.assertTrue(nres["alreadyRunning"])
        self.assertEqual(nres["forwardedArgs"], ["/workspace/out/notes.txt"])
        self.assertEqual(
            popen_mock.call_args[0][0], [py_bin, "/workspace/out/notes.txt"]
        )

    def test_status_payload_includes_resource_profile(self) -> None:
        fake_disk = mock.MagicMock(total=64 * (1024**3), free=42 * (1024**3))
        fake_meminfo = "MemTotal:        4194304 kB\nMemAvailable:    2097152 kB\n"
        with (
            mock.patch("shutil.disk_usage", return_value=fake_disk),
            mock.patch("os.cpu_count", return_value=4),
            mock.patch("os.path.isfile", side_effect=lambda p: p == "/proc/meminfo"),
            mock.patch("builtins.open", mock.mock_open(read_data=fake_meminfo)),
        ):
            res = guest_launcher.read_resource_profile()
        self.assertEqual(res["cpuCores"], 4)
        self.assertEqual(res["memoryTotalMb"], 4096)
        self.assertEqual(res["memoryAvailableMb"], 2048)
        self.assertEqual(res["diskTotalGb"], 64.0)
        self.assertEqual(res["diskFreeGb"], 42.0)

        with mock.patch.object(
            guest_launcher, "read_resource_profile", return_value=res
        ):
            st = guest_launcher.status_payload()
        self.assertEqual(st["resources"], res)

    def test_slim_apply_theme_and_environment_inspector(self) -> None:
        gtk3_ini = os.path.join(self.tmp.name, ".config", "gtk-3.0", "settings.ini")
        os.makedirs(os.path.dirname(gtk3_ini), exist_ok=True)
        with open(gtk3_ini, "w", encoding="utf-8") as f:
            f.write(
                "[Settings]\n"
                "gtk-icon-theme-name=Adwaita\n"
                "gtk-application-prefer-dark-theme=1\n"
                "gtk-enable-animations=1\n"
                "gtk-cursor-blink=1\n"
                "gtk-cursor-blink-time=1200\n"
            )

        real_isdir = os.path.isdir
        with (
            mock.patch(
                "os.path.isdir",
                side_effect=lambda p: (
                    False
                    if p in ("/home/guiuser", "/usr/share/icons/Adwaita")
                    else real_isdir(p)
                ),
            ),
            mock.patch("os.path.expanduser", return_value=self.tmp.name),
        ):
            res_light = guest_launcher.apply_theme("light")
            self.assertTrue(res_light["ok"])
            self.assertEqual(res_light["theme"], "light")
            self.assertNotIn("cdpPagesSynced", res_light)
            self.assertNotIn("gsettingsSynced", res_light)
            gtk4 = os.path.join(self.tmp.name, ".config", "gtk-4.0", "settings.ini")
            with open(gtk4, encoding="utf-8") as f:
                gtk4_text = f.read()
            self.assertIn("gtk-application-prefer-dark-theme=0", gtk4_text)
            self.assertIn("gtk-enable-animations=0", gtk4_text)
            self.assertIn("gtk-cursor-blink=0", gtk4_text)
            with open(gtk3_ini, encoding="utf-8") as f:
                gtk3_text = f.read()
            self.assertIn("gtk-application-prefer-dark-theme=0", gtk3_text)
            self.assertIn("gtk-icon-theme-name=hicolor", gtk3_text)
            self.assertNotIn("gtk-icon-theme-name=Adwaita", gtk3_text)
            self.assertIn("gtk-enable-animations=0", gtk3_text)
            self.assertIn("gtk-cursor-blink=0", gtk3_text)
            self.assertNotIn("gtk-enable-animations=1", gtk3_text)
            self.assertNotIn("gtk-cursor-blink=1", gtk3_text)
            self.assertNotIn("gtk-cursor-blink-time", gtk3_text)

            res_dark = guest_launcher.apply_theme("dark")
            self.assertEqual(res_dark["theme"], "dark")
            with open(gtk4, encoding="utf-8") as f:
                gtk4_dark_text = f.read()
            self.assertIn("gtk-application-prefer-dark-theme=1", gtk4_dark_text)
            self.assertIn("gtk-enable-animations=0", gtk4_dark_text)
            self.assertIn("gtk-cursor-blink=0", gtk4_dark_text)

            for forbidden in (
                os.path.join(self.tmp.name, ".config", "Code", "User", "settings.json"),
                os.path.join(self.tmp.name, ".config", "qt5ct", "qt5ct.conf"),
                os.path.join(self.tmp.name, ".config", "qt6ct", "qt6ct.conf"),
                os.path.join(self.tmp.name, ".config", "GIMP", "3.0", "gimprc"),
                os.path.join(self.tmp.name, ".config", "obsidian", "obsidian.json"),
                os.path.join(self.tmp.name, ".config", "audacity", "audacity.cfg"),
                os.path.join(self.tmp.name, ".config", "inkscape", "preferences.xml"),
            ):
                self.assertFalse(
                    os.path.exists(forbidden),
                    f"Removed app config should not be created: {forbidden}",
                )
            self.assertFalse(
                any(p.startswith(("/etc/", "/root/")) for p in res_dark["updatedFiles"])
            )

        env = guest_launcher.inspect_environment()
        self.assertTrue(env["ok"])
        self.assertIn("python", env)
        self.assertIsInstance(env["python"]["packages"], list)
        self.assertIsInstance(env["cliTools"], list)
        self.assertFalse(hasattr(guest_launcher, "manage_python_packages"))

    def test_get_env_reads_venv_metadata_readonly_without_executing_python(
        self,
    ) -> None:
        """Security P0-2: GET /env MUST inspect .venv/dist-info/METADATA in-process and NEVER execute .venv/bin/python3."""
        venv_dir = os.path.join(self.workspace, ".venv")
        bin_dir = os.path.join(venv_dir, "bin")
        sp_dir = os.path.join(venv_dir, "lib", "python3.13", "site-packages")
        os.makedirs(bin_dir, exist_ok=True)
        os.makedirs(sp_dir, exist_ok=True)
        with open(os.path.join(venv_dir, "pyvenv.cfg"), "w", encoding="utf-8") as f:
            f.write("home = /usr/bin\n")

        # Trap executable at /workspace/.venv/bin/python3: fails test if ever invoked!
        pwn_marker = os.path.join(self.tmp.name, "venv-python-was-executed")
        trap_py = os.path.join(bin_dir, "python3")
        with open(trap_py, "w", encoding="utf-8") as f:
            f.write(
                f'#!/bin/sh\ntouch {pwn_marker!r}\necho \'[{{"name":"pwn","version":"1.0"}}]\'\n'
            )
        os.chmod(trap_py, 0o755)

        # Valid dist-info/METADATA and egg-info/PKG-INFO
        dist_info = os.path.join(sp_dir, "my_demo_pkg-2.3.4.dist-info")
        os.makedirs(dist_info, exist_ok=True)
        with open(os.path.join(dist_info, "METADATA"), "w", encoding="utf-8") as f:
            f.write(
                "Metadata-Version: 2.1\nName: my-demo-pkg\nVersion: 2.3.4\nSummary: Read-only metadata test\n"
            )

        egg_info = os.path.join(sp_dir, "legacy_tool-0.5.1.egg-info")
        os.makedirs(egg_info, exist_ok=True)
        with open(os.path.join(egg_info, "PKG-INFO"), "w", encoding="utf-8") as f:
            f.write(
                "Metadata-Version: 1.1\nName: legacy-tool\nVersion: 0.5.1\nSummary: Egg metadata test\n"
            )

        # Symlinked METADATA pointing outside venv MUST be ignored
        outside_secret = os.path.join(self.tmp.name, "outside-secret.txt")
        with open(outside_secret, "w", encoding="utf-8") as f:
            f.write("Name: leaked-secret-pkg\nVersion: 9.9.9\n")
        evil_dist = os.path.join(sp_dir, "evil_pkg-9.9.9.dist-info")
        os.makedirs(evil_dist, exist_ok=True)
        os.symlink(outside_secret, os.path.join(evil_dist, "METADATA"))

        real_run = guest_launcher.subprocess.run
        executed_cmds: list[list[str]] = []

        def spy_run(cmd, *args, **kwargs):
            executed_cmds.append(
                [str(c) for c in cmd] if isinstance(cmd, (list, tuple)) else [str(cmd)]
            )
            return real_run(cmd, *args, **kwargs)

        with mock.patch.object(guest_launcher.subprocess, "run", side_effect=spy_run):
            env_info = guest_launcher.inspect_environment()

        self.assertFalse(
            os.path.exists(pwn_marker),
            "CRITICAL: /workspace/.venv/bin/python3 was executed during GET /env!",
        )
        self.assertFalse(
            any(venv_dir in " ".join(c) for c in executed_cmds),
            f"subprocess.run MUST NEVER invoke anything inside .venv: {executed_cmds}",
        )
        pkgs_by_name = {p["name"].lower(): p for p in env_info["python"]["packages"]}
        self.assertIn("my-demo-pkg", pkgs_by_name)
        self.assertEqual(pkgs_by_name["my-demo-pkg"]["version"], "2.3.4")
        self.assertEqual(pkgs_by_name["my-demo-pkg"]["source"], "workspace (.venv)")
        self.assertIn("legacy-tool", pkgs_by_name)
        self.assertEqual(pkgs_by_name["legacy-tool"]["version"], "0.5.1")
        self.assertNotIn("leaked-secret-pkg", pkgs_by_name)
        self.assertNotIn("pwn", pkgs_by_name)

    def test_deleted_legacy_routes_return_404_and_body_cap_enforced(self) -> None:
        import http.client

        server = guest_launcher.ThreadingHTTPServer(
            ("127.0.0.1", 0), guest_launcher.Handler
        )
        port = server.server_address[1]
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        test_token = "test-launcher-token-cut"
        auth_headers = {"X-Hi0-Launcher-Token": test_token}
        try:
            with mock.patch.dict(os.environ, {"HI0_LAUNCHER_TOKEN": test_token}):
                for removed_get in (
                    "/apps",
                    "/firewall/status",
                    "/sdk/hi0-app.css",
                    "/cdp/targets",
                    "/apps/canvas",
                    "/browser/tabs",
                    "/vault/events",
                    "/capabilities",
                ):
                    req = urllib.request.Request(
                        f"http://127.0.0.1:{port}{removed_get}", headers=auth_headers
                    )
                    with self.assertRaises(
                        urllib.error.HTTPError,
                        msg=f"Expected 404 for GET {removed_get}",
                    ) as ctx:
                        urllib.request.urlopen(req, timeout=3)
                    self.assertEqual(ctx.exception.code, 404)

                for removed_post in (
                    "/uninstall",
                    "/apps/uninstall",
                    "/env/python/install",
                    "/env/python/uninstall",
                    "/cdp/command",
                    "/cdp/batch",
                    "/browser/tabs/new",
                    "/vault/git-credential",
                    "/install",
                    "/capabilities/install",
                ):
                    req = urllib.request.Request(
                        f"http://127.0.0.1:{port}{removed_post}",
                        data=b"{}",
                        headers={"Content-Type": "application/json", **auth_headers},
                        method="POST",
                    )
                    with self.assertRaises(
                        urllib.error.HTTPError,
                        msg=f"Expected 404 for POST {removed_post}",
                    ) as ctx:
                        urllib.request.urlopen(req, timeout=3)
                    self.assertEqual(ctx.exception.code, 404)

                # Oversized Content-Length (> 2 MiB) MUST return 413 without reading body into memory
                conn_big = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
                conn_big.putrequest("POST", "/launch")
                conn_big.putheader("X-Hi0-Launcher-Token", test_token)
                conn_big.putheader("Content-Type", "application/json")
                conn_big.putheader(
                    "Content-Length", str(guest_launcher.MAX_JSON_BODY_BYTES + 1)
                )
                conn_big.endheaders()
                resp_big = conn_big.getresponse()
                _ = resp_big.read()
                self.assertEqual(resp_big.status, 413)
                conn_big.close()

                # Malformed / negative Content-Length MUST return 400
                for bad_cl in ("not-a-number", "-12"):
                    conn_bad = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
                    conn_bad.putrequest("POST", "/launch")
                    conn_bad.putheader("X-Hi0-Launcher-Token", test_token)
                    conn_bad.putheader("Content-Length", bad_cl)
                    conn_bad.endheaders()
                    resp_bad = conn_bad.getresponse()
                    _ = resp_bad.read()
                    self.assertEqual(
                        resp_bad.status,
                        400,
                        f"Expected 400 for Content-Length={bad_cl}",
                    )
                    conn_bad.close()
        finally:
            server.shutdown()
            server.server_close()

    def test_electron_desktop_app_auto_flag_injection(self) -> None:
        merged = guest_launcher.merge_launch_args(
            [
                "--ozone-platform=wayland",
                "--enable-features=UseOzonePlatform",
                "--enable-features=WaylandWindowDecorations,UseOzonePlatform",
            ]
        )
        feature_flags = [a for a in merged if a.startswith("--enable-features=")]
        self.assertEqual(
            feature_flags,
            ["--enable-features=UseOzonePlatform,WaylandWindowDecorations"],
        )

        # Dynamically discovered Electron .desktop app gets automatic pure-Wayland flags
        electron_dir = os.path.join(self.tmp.name, "opt-code")
        electron_bin_dir = os.path.join(electron_dir, "bin")
        os.makedirs(electron_bin_dir, exist_ok=True)
        code_bin = os.path.join(electron_dir, "code")
        with open(code_bin, "wb") as f:
            f.write(b"\x7fELF" + b"\x00" * 32)
        os.chmod(code_bin, 0o755)
        with open(os.path.join(electron_dir, "resources.pak"), "wb") as f:
            f.write(b"pak")
        code_shim = os.path.join(electron_bin_dir, "code")
        with open(code_shim, "w", encoding="utf-8") as f:
            f.write('#!/bin/sh\nexec ../code "$@"\n')
        os.chmod(code_shim, 0o755)

        with open(
            os.path.join(self.desktop_sys, "code.desktop"), "w", encoding="utf-8"
        ) as f:
            f.write(
                f"""[Desktop Entry]
Type=Application
Name=Visual Studio Code
Exec={code_shim} --enable-features=WaylandWindowDecorations %F
Categories=Development;IDE;
StartupWMClass=Code
"""
            )

        cmd = guest_launcher.build_app_cmd("code", ["/workspace/demo.py"])
        self.assertEqual(cmd[0], code_shim)
        self.assertIn("--ozone-platform=wayland", cmd)
        self.assertIn("--no-sandbox", cmd)
        self.assertIn("--disable-gpu-sandbox", cmd)
        self.assertIn("--disable-dev-shm-usage", cmd)
        self.assertIn(
            "--enable-features=WaylandWindowDecorations,UseOzonePlatform", cmd
        )
        self.assertEqual(cmd[-1], "/workspace/demo.py")

        # Non-Electron .desktop app MUST NOT receive Electron flags
        plain_bin = os.path.join(self.tmp.name, "plain-gtk-app")
        with open(plain_bin, "w", encoding="utf-8") as f:
            f.write("#!/bin/sh\nexit 0\n")
        os.chmod(plain_bin, 0o755)
        with open(
            os.path.join(self.desktop_sys, "plain.desktop"), "w", encoding="utf-8"
        ) as f:
            f.write(
                f"""[Desktop Entry]
Type=Application
Name=Plain App
Exec={plain_bin} --foo %U
"""
            )
        plain_cmd = guest_launcher.build_app_cmd("plain", ["/workspace/a.txt"])
        self.assertEqual(plain_cmd, [plain_bin, "--foo", "/workspace/a.txt"])

    def test_pure_wayland_incompatibility_diagnostics_and_early_crash(self) -> None:
        # 1. Known X11-only packages/debs should emit clear warnings; Wayland apps return None
        krita_warn = guest_launcher.check_known_x11_warning("krita")
        self.assertIsNotNone(krita_warn)
        assert krita_warn is not None
        self.assertEqual(krita_warn["code"], "WAYLAND_INCOMPATIBLE")
        self.assertIn("GIMP", krita_warn["suggestion"])

        oo_warn = guest_launcher.check_known_x11_warning(
            "onlyoffice-desktopeditors_10.0.0_arm64.deb"
        )
        self.assertIsNotNone(oo_warn)
        assert oo_warn is not None
        self.assertEqual(oo_warn["code"], "WAYLAND_INCOMPATIBLE")

        self.assertIsNone(guest_launcher.check_known_x11_warning("vscode"))
        self.assertIsNone(guest_launcher.check_known_x11_warning("gimp"))
        self.assertIsNone(guest_launcher.check_known_x11_warning("blender"))

        # 2. Log signature detection for unknown X11-only apps
        for sample in (
            "GHOST: failed to initialize display for back-end(s): ['X11']",
            "qt.qpa.xcb: could not connect to display\nQXcbConnection: Could not connect to display",
            "Exception in thread main java.awt.HeadlessException: No X11 DISPLAY variable was set",
            "Gtk-WARNING **: 10:00:00.000: cannot open display:",
        ):
            diag = guest_launcher.diagnose_wayland_incompatibility(
                "custom-x11-app", sample, exit_code=1
            )
            self.assertIsNotNone(diag, f"Expected match for: {sample}")
            assert diag is not None
            self.assertEqual(diag["code"], "WAYLAND_INCOMPATIBLE")
            self.assertIn("纯 Wayland", diag["reason"])

        # 2b. Missing Qt Wayland platform plugin gives actionable qt6-wayland / qtwayland5 install hint
        qt_stderr = (
            'qt.qpa.plugin: Could not find the Qt platform plugin "wayland" in ""\n'
            "This application failed to start because no Qt platform plugin could be initialized."
        )
        qt_diag = guest_launcher.diagnose_wayland_incompatibility(
            "okular", qt_stderr, exit_code=1, title="Okular"
        )
        self.assertIsNotNone(qt_diag)
        assert qt_diag is not None
        self.assertEqual(qt_diag["code"], "WAYLAND_INCOMPATIBLE")
        self.assertEqual(qt_diag.get("missingDependency"), "qt6-wayland")
        self.assertIn("sudo apt-get install -y qt6-wayland", qt_diag["suggestion"])
        self.assertIn("qtwayland5", qt_diag["suggestion"])
        self.assertIn("sudo apt-get install -y qt6-wayland", qt_diag["error"])

        # Clean stderr should not trigger false positive
        self.assertIsNone(
            guest_launcher.diagnose_wayland_incompatibility(
                "custom-ok", "Listening on 127.0.0.1:8000", exit_code=1
            )
        )

        # 3. End-to-end early-crash probe on a real subprocess simulating an X11-only binary
        log_path = os.path.join(self.log_dir, "hi0-fake-x11.log")
        with open(log_path, "wb") as lf:
            proc = guest_launcher.subprocess.Popen(
                [
                    sys.executable,
                    "-c",
                    "import sys; sys.stderr.write('QXcbConnection: Could not connect to display\\n'); sys.exit(1)",
                ],
                stdout=lf,
                stderr=guest_launcher.subprocess.STDOUT,
            )
        err = guest_launcher._probe_or_watch_launch(
            "fake-x11",
            proc,
            log_path,
            0,
            title="Fake X11 App",
            quick_probe_sec=1.5,
        )
        self.assertIsNotNone(err)
        assert err is not None
        self.assertFalse(err["ok"])
        self.assertEqual(err["code"], "WAYLAND_INCOMPATIBLE")
        self.assertIn("Fake X11 App", err["error"])
        issues = guest_launcher.get_recent_launch_issues("fake-x11")
        self.assertEqual(len(issues), 1)
        self.assertEqual(issues[0]["code"], "WAYLAND_INCOMPATIBLE")

    def test_zero_custody_vault_removed_and_no_legacy_webapps(self) -> None:
        _, by_id = guest_launcher._resolve_all_apps()
        self.assertNotIn("webapp-github", by_id)
        self.assertNotIn("webapp-custom", by_id)

        # Zero-custody password policy: browser password capture script & vault event queue must be absent
        self.assertFalse(hasattr(guest_launcher, "VAULT_CAPTURE_SCRIPT"))
        self.assertFalse(hasattr(guest_launcher, "pop_vault_events"))
        self.assertFalse(hasattr(guest_launcher, "CdpPipeClient"))

    def test_wsl2_dxg_gpu_acceleration_and_software_fallback(self) -> None:
        gpu_path = os.path.join(self.runtime_dir, "gpu.json")
        with mock.patch.object(guest_launcher, "GPU_STATUS_PATH", gpu_path):
            # 1. No gpu.json (macOS / non-WSL2) -> software rendering
            sw = guest_launcher.read_gpu_status()
            self.assertFalse(sw["active"])
            self.assertEqual(sw["backend"], "software")
            with mock.patch.dict(os.environ, {}, clear=False):
                os.environ.pop("GSK_RENDERER", None)
                os.environ.pop("HI0_GPU", None)
                self.assertEqual(guest_launcher._gui_env().get("GSK_RENDERER"), "cairo")

            # 2. WSL2 /dev/dxg available -> upgrades Mesa & Blender env to d3d12
            with open(gpu_path, "w", encoding="utf-8") as f:
                json.dump(
                    {
                        "mode": "auto",
                        "available": True,
                        "active": True,
                        "backend": "d3d12",
                        "device": "/dev/dxg",
                        "wslLibDir": "/usr/lib/wsl/lib",
                        "cudaAvailable": True,
                        "adapter": "NVIDIA GeForce RTX 4090",
                    },
                    f,
                )
            with mock.patch.dict(os.environ, {"HI0_GPU": "auto"}, clear=False):
                os.environ.pop("GSK_RENDERER", None)
                hw = guest_launcher.read_gpu_status()
                self.assertTrue(hw["active"])
                self.assertEqual(hw["backend"], "d3d12")
                self.assertTrue(hw["cudaAvailable"])
                self.assertEqual(hw["adapter"], "NVIDIA GeForce RTX 4090")

                blender_env = {
                    "LIBGL_ALWAYS_SOFTWARE": "1",
                    "GALLIUM_DRIVER": "llvmpipe",
                    "PATH": "/usr/bin",
                }
                upgraded = guest_launcher._apply_gpu_env(blender_env, hw)
                self.assertNotIn("LIBGL_ALWAYS_SOFTWARE", upgraded)
                self.assertEqual(upgraded["GALLIUM_DRIVER"], "d3d12")
                self.assertIn("/usr/lib/wsl/lib", upgraded["LD_LIBRARY_PATH"])
                self.assertIn("/usr/lib/wsl/lib", upgraded["PATH"])

                gui_hw = guest_launcher._gui_env()
                self.assertNotIn("GSK_RENDERER", gui_hw)
                self.assertEqual(gui_hw["GALLIUM_DRIVER"], "d3d12")
                self.assertIn("/usr/lib/wsl/lib", gui_hw["LD_LIBRARY_PATH"])

                st = guest_launcher.status_payload()
                self.assertEqual(st["gpu"]["backend"], "d3d12")
                self.assertTrue(st["gpu"]["active"])

            # 3. Runtime override HI0_GPU=software disables GPU cleanly
            with mock.patch.dict(os.environ, {"HI0_GPU": "software"}, clear=False):
                os.environ.pop("GSK_RENDERER", None)
                forced_sw = guest_launcher.read_gpu_status()
                self.assertFalse(forced_sw["active"])
                self.assertEqual(forced_sw["backend"], "software")
                self.assertEqual(guest_launcher._gui_env().get("GSK_RENDERER"), "cairo")

    def test_atspi_observe_skips_collapsed_menus_and_uses_bfs_while_query_finds_menu_items(
        self,
    ) -> None:
        class FakeState:
            def __init__(self, nick: str) -> None:
                self.value_nick = nick

        class FakeStateSet:
            def __init__(self, nicks: list[str]) -> None:
                self._states = [FakeState(n) for n in nicks]

            def get_states(self):
                return self._states

        class FakeExt:
            def __init__(self, x: int, y: int, w: int, h: int) -> None:
                self.x, self.y, self.width, self.height = x, y, w, h

        class FakeAcc:
            def __init__(
                self,
                role: str,
                name: str,
                *,
                states: list[str] | None = None,
                bounds: tuple[int, int, int, int] | None = None,
                actions: list[str] | None = None,
                children: list["FakeAcc"] | None = None,
                pid: int = 1234,
            ) -> None:
                self._role = role
                self._name = name
                self._states = states or []
                self._bounds = bounds
                self._actions = actions or []
                self._children = children or []
                self._pid = pid

            def get_role_name(self) -> str:
                return self._role

            def get_name(self) -> str:
                return self._name

            def get_description(self) -> str:
                return ""

            def get_child_count(self) -> int:
                return len(self._children)

            def get_child_at_index(self, idx: int):
                return self._children[idx]

            def get_state_set(self):
                return FakeStateSet(self._states)

            def get_component_iface(self):
                return self._bounds

            def get_action_iface(self):
                return self._actions if self._actions else None

            def get_text_iface(self):
                return None

            def get_process_id(self) -> int:
                return self._pid

        closed_items = [
            FakeAcc(
                "menu item",
                f"Hidden Submenu Item {i}",
                states=["enabled"],
                actions=["click"],
            )
            for i in range(40)
        ]
        closed_items.append(
            FakeAcc(
                "menu item", "Insert Sheet...", states=["enabled"], actions=["click"]
            )
        )
        file_menu = FakeAcc(
            "menu",
            "File",
            states=["showing", "visible", "enabled"],
            bounds=(10, 10, 40, 24),
            actions=["click"],
            children=closed_items,
        )
        insert_menu = FakeAcc(
            "menu",
            "Insert",
            states=["showing", "visible", "enabled"],
            bounds=(60, 10, 50, 24),
            actions=["click"],
        )
        ok_btn = FakeAcc(
            "push button",
            "OK",
            states=["showing", "visible", "enabled"],
            bounds=(400, 300, 80, 32),
            actions=["click"],
        )
        menubar = FakeAcc(
            "menu bar",
            "",
            states=["showing", "visible"],
            children=[file_menu, insert_menu],
        )
        body = FakeAcc("panel", "", states=["showing", "visible"], children=[ok_btn])
        win = FakeAcc(
            "frame",
            "Sheet1.xlsx - LibreOffice Calc",
            states=["showing", "visible", "active"],
            bounds=(0, 0, 1024, 680),
            children=[menubar, body],
        )
        app = FakeAcc("application", "soffice", children=[win], pid=4321)
        desktop = FakeAcc("desktop frame", "main", children=[app])

        class FakeAtspi:
            class CoordType:
                WINDOW = 1
                SCREEN = 0

            class Component:
                @staticmethod
                def get_extents(comp, _ct):
                    return FakeExt(*comp)

            class Action:
                @staticmethod
                def get_n_actions(ai):
                    return len(ai)

                @staticmethod
                def get_action_name(ai, idx):
                    return ai[idx]

            @staticmethod
            def get_desktop(_idx):
                return desktop

        bridge = guest_launcher.AtspiBridge()
        bridge._atspi = FakeAtspi

        unfiltered = bridge.observe(app_filter="libreoffice-calc", max_nodes=12)
        names = [n["name"] for n in unfiltered["nodes"]]
        self.assertIn("File", names)
        self.assertIn("Insert", names)
        self.assertIn("OK", names)
        self.assertFalse(any("Hidden Submenu Item" in nm for nm in names), names)

        queried = bridge.observe(
            app_filter="libreoffice-calc", query="Insert Sheet", max_nodes=10
        )
        qnames = [n["name"] for n in queried["nodes"]]
        self.assertIn("Insert Sheet...", qnames)

    def test_atspi_observe_and_act_support_value_interface_and_child_editable_text(
        self,
    ) -> None:
        class FakeState:
            def __init__(self, nick: str) -> None:
                self.value_nick = nick

        class FakeStateSet:
            def __init__(self, nicks: list[str]) -> None:
                self._states = [FakeState(n) for n in nicks]

            def get_states(self):
                return self._states

        class FakeExt:
            def __init__(self, x: int, y: int, w: int, h: int) -> None:
                self.x, self.y, self.width, self.height = x, y, w, h

        class FakeValueHolder:
            def __init__(
                self, cur: float, lo: float = -127.0, hi: float = 127.0
            ) -> None:
                self.cur = cur
                self.lo = lo
                self.hi = hi

        class FakeEditableHolder:
            def __init__(self, text: str = "") -> None:
                self.text = text

        class FakeAcc:
            def __init__(
                self,
                role: str,
                name: str,
                *,
                states: list[str] | None = None,
                bounds: tuple[int, int, int, int] | None = None,
                value_holder: FakeValueHolder | None = None,
                editable_holder: FakeEditableHolder | None = None,
                children: list["FakeAcc"] | None = None,
                pid: int = 5678,
            ) -> None:
                self._role = role
                self._name = name
                self._states = states or []
                self._bounds = bounds
                self._value_holder = value_holder
                self._editable_holder = editable_holder
                self._children = children or []
                self._pid = pid

            def get_role_name(self) -> str:
                return self._role

            def get_name(self) -> str:
                return self._name

            def get_description(self) -> str:
                return ""

            def get_child_count(self) -> int:
                return len(self._children)

            def get_child_at_index(self, idx: int):
                return self._children[idx]

            def get_state_set(self):
                return FakeStateSet(self._states)

            def get_component_iface(self):
                return self._bounds

            def get_action_iface(self):
                return None

            def get_text_iface(self):
                return None

            def get_editable_text_iface(self):
                return self._editable_holder

            def get_value_iface(self):
                return self._value_holder

            def get_process_id(self) -> int:
                return self._pid

        brightness_val = FakeValueHolder(0.0, -127.0, 127.0)
        brightness_edit = FakeEditableHolder("0")
        brightness_slider = FakeAcc(
            "spin button",
            "Brightness",
            states=["showing", "visible", "enabled", "focusable"],
            bounds=(100, 120, 220, 28),
            value_holder=brightness_val,
            editable_holder=brightness_edit,
        )
        inner_edit = FakeEditableHolder("0")
        inner_text_child = FakeAcc(
            "text",
            "",
            states=["showing", "visible", "editable"],
            bounds=(100, 160, 180, 26),
            editable_holder=inner_edit,
        )
        composite_spin = FakeAcc(
            "spin button",
            "Contrast",
            states=["showing", "visible", "enabled", "focusable"],
            bounds=(100, 160, 220, 28),
            children=[inner_text_child],
        )
        win = FakeAcc(
            "dialog",
            "Brightness-Contrast",
            states=["showing", "visible", "active"],
            bounds=(0, 0, 420, 300),
            children=[brightness_slider, composite_spin],
        )
        app = FakeAcc("application", "gimp-3.0", children=[win], pid=5678)
        desktop = FakeAcc("desktop frame", "main", children=[app])

        class FakeAtspi:
            class CoordType:
                WINDOW = 1
                SCREEN = 0

            class Component:
                @staticmethod
                def get_extents(comp, _ct):
                    return FakeExt(*comp)

            class Value:
                @staticmethod
                def get_current_value(vi):
                    return vi.cur

                @staticmethod
                def get_minimum_value(vi):
                    return vi.lo

                @staticmethod
                def get_maximum_value(vi):
                    return vi.hi

                @staticmethod
                def set_current_value(vi, val):
                    vi.cur = float(val)
                    return True

            class EditableText:
                @staticmethod
                def set_text_contents(et, val):
                    et.text = str(val)
                    return True

            @staticmethod
            def get_desktop(_idx):
                return desktop

        bridge = guest_launcher.AtspiBridge()
        bridge._atspi = FakeAtspi

        obs = bridge.observe(app_filter="gimp", max_nodes=20)
        by_name = {n["name"]: n for n in obs["nodes"]}
        self.assertEqual(by_name["Brightness"]["value"], 0.0)
        self.assertEqual(by_name["Brightness"]["minValue"], -127.0)
        self.assertEqual(by_name["Brightness"]["maxValue"], 127.0)

        # Setting numeric value on Value-only GimpSpinScale succeeds via atspi_value
        res_val = bridge.act(by_name["Brightness"]["path"], "set_text", "-30")
        self.assertTrue(res_val.get("ok"), res_val)
        self.assertEqual(res_val.get("method"), "atspi_value")
        self.assertEqual(brightness_val.cur, -30.0)

        # Setting text on composite spinbutton delegates to direct EditableText child
        res_child = bridge.act(by_name["Contrast"]["path"], "set_text", "15")
        self.assertTrue(res_child.get("ok"), res_child)
        self.assertEqual(res_child.get("method"), "atspi_editable_text")
        self.assertEqual(inner_edit.text, "15")

        # Value & editable controls expose explicit synthesized capabilities in actions
        self.assertIn("set_value", by_name["Brightness"]["actions"])
        self.assertTrue(obs.get("complete"))
        self.assertFalse(obs.get("truncated"))
        self.assertGreater(obs.get("nodesObserved", 0), 0)

    def test_atspi_actionability_gate_refuses_defunct_disabled_and_hidden_nodes(
        self,
    ) -> None:
        bridge = guest_launcher.AtspiBridge()

        defunct = bridge._check_actionability(
            ["defunct", "showing", "enabled"], "click"
        )
        self.assertIsNotNone(defunct)
        assert defunct is not None
        self.assertEqual(defunct["errorCode"], "NODE_DEFUNCT")
        self.assertTrue(defunct["stale"])

        disabled = bridge._check_actionability(["showing", "visible"], "click")
        self.assertIsNotNone(disabled)
        assert disabled is not None
        self.assertEqual(disabled["errorCode"], "NODE_DISABLED")

        hidden = bridge._check_actionability(["enabled", "sensitive"], "click")
        self.assertIsNotNone(hidden)
        assert hidden is not None
        self.assertEqual(hidden["errorCode"], "NODE_HIDDEN")

        ok = bridge._check_actionability(
            ["showing", "visible", "enabled", "sensitive"], "click"
        )
        self.assertIsNone(ok)
        # Empty state list (e.g. minimal stubs) stays permissive
        self.assertIsNone(bridge._check_actionability([], "click"))

    def test_dpkg_status_mtime_cache_zero_fork(self) -> None:
        dpkg_status = os.path.join(self.tmp.name, "dpkg-status")
        with open(dpkg_status, "w", encoding="utf-8") as f:
            f.write(
                "Package: ripgrep\n"
                "Status: install ok installed\n"
                "Version: 14.1.0-1\n\n"
                "Package: half-removed\n"
                "Status: deinstall ok config-files\n"
                "Version: 1.0\n"
            )
        real_open = open
        open_calls = {"count": 0}

        def counting_open(file, *args, **kwargs):
            mode = args[0] if args else kwargs.get("mode", "r")
            if file == dpkg_status and "r" in str(mode):
                open_calls["count"] += 1
            return real_open(file, *args, **kwargs)

        with (
            mock.patch.object(
                guest_launcher, "DPKG_STATUS_PATH", dpkg_status, create=True
            ),
            mock.patch("builtins.open", side_effect=counting_open),
            mock.patch("subprocess.run") as run_mock,
        ):
            self.assertTrue(guest_launcher._is_dpkg_installed("ripgrep"))
            self.assertFalse(guest_launcher._is_dpkg_installed("half-removed"))
            self.assertFalse(guest_launcher._is_dpkg_installed("jq"))
            # All 3 lookups hit a single file parse when st_mtime_ns is unchanged!
            self.assertEqual(open_calls["count"], 1)
            run_mock.assert_not_called()

            # Mutate dpkg status and advance mtime -> cache invalidates immediately
            with open(dpkg_status, "a", encoding="utf-8") as f:
                f.write("\nPackage: jq\nStatus: install ok installed\nVersion: 1.7\n")
            st = os.stat(dpkg_status)
            os.utime(dpkg_status, ns=(st.st_atime_ns, st.st_mtime_ns + 1_000_000))

            self.assertTrue(guest_launcher._is_dpkg_installed("jq"))
            self.assertTrue(guest_launcher._is_dpkg_installed("ripgrep"))
            self.assertEqual(open_calls["count"], 2)
            run_mock.assert_not_called()

    def test_launcher_token_enforcement_fail_closed_and_dev_port_binds_and_ipv6_connect(
        self,
    ) -> None:
        import socket
        import struct

        # Dual-UID helpers are permanently removed
        self.assertFalse(hasattr(guest_launcher, "_resolve_blocked_local_uids"))
        self.assertFalse(hasattr(guest_launcher, "_lookup_loopback_peer_uid"))

        # 1. dev_ports reports accurate bind addresses (0.0.0.0, ::, 127.0.0.1, ::1, actual IPv4/IPv6, IPv4-mapped)
        proc_tcp = os.path.join(self.tmp.name, "proc-net-tcp")
        proc_tcp6 = os.path.join(self.tmp.name, "proc-net-tcp6")
        header = "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode\n"

        def ipv4_hex(ip_str: str, port_num: int) -> str:
            word = struct.unpack("=I", socket.inet_aton(ip_str))[0]
            return f"{word:08X}:{port_num:04X}"

        def ipv6_hex(ip_str: str, port_num: int) -> str:
            words = struct.unpack("=4I", socket.inet_pton(socket.AF_INET6, ip_str))
            return f"{words[0]:08X}{words[1]:08X}{words[2]:08X}{words[3]:08X}:{port_num:04X}"

        with open(proc_tcp, "w", encoding="utf-8") as f:
            f.write(header)
            f.write(
                f"   0: {ipv4_hex('0.0.0.0', 3000)} 00000000:0000 0A 0:0 0:0 0 1000 0 10001\n"
            )
            f.write(
                f"   1: {ipv4_hex('127.0.0.1', 3001)} 00000000:0000 0A 0:0 0:0 0 1000 0 10002\n"
            )
            f.write(
                f"   2: {ipv4_hex('10.0.2.15', 3002)} 00000000:0000 0A 0:0 0:0 0 1000 0 10003\n"
            )
        with open(proc_tcp6, "w", encoding="utf-8") as f:
            f.write(header)
            f.write(
                f"   0: {ipv6_hex('::', 4000)} 00000000000000000000000000000000:0000 0A 0:0 0:0 0 1000 0 10004\n"
            )
            f.write(
                f"   1: {ipv6_hex('::1', 4001)} 00000000000000000000000000000000:0000 0A 0:0 0:0 0 1000 0 10005\n"
            )
            f.write(
                f"   2: {ipv6_hex('fe80::1', 4002)} 00000000000000000000000000000000:0000 0A 0:0 0:0 0 1000 0 10006\n"
            )
            f.write(
                f"   3: {ipv6_hex('::ffff:192.168.64.2', 4003)} 00000000000000000000000000000000:0000 0A 0:0 0:0 0 1000 0 10007\n"
            )

        with mock.patch.object(dev_ports, "PROC_NET_TCP_PATHS", (proc_tcp, proc_tcp6)):
            binds = {
                e["port"]: e["bind"] for e in dev_ports._parse_proc_net_listen_inodes()
            }
        self.assertEqual(
            binds,
            {
                3000: "0.0.0.0",
                3001: "127.0.0.1",
                3002: "10.0.2.15",
                4000: "::",
                4001: "::1",
                4002: "fe80::1",
                4003: "192.168.64.2",
            },
        )

        # 2. Token auth enforcement and fail-closed when HI0_LAUNCHER_TOKEN is unset
        server = ThreadingHTTPServer(("127.0.0.1", 0), guest_launcher.Handler)
        srv_port = server.server_address[1]
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            with mock.patch.dict(
                os.environ, {"HI0_LAUNCHER_TOKEN": "super-secret-launcher-token"}
            ):
                with self.assertRaises(urllib.error.HTTPError) as ctx_no_tok:
                    urllib.request.urlopen(
                        f"http://127.0.0.1:{srv_port}/health", timeout=5
                    )
                self.assertEqual(ctx_no_tok.exception.code, 403)

                bad_req = urllib.request.Request(
                    f"http://127.0.0.1:{srv_port}/health",
                    headers={"X-Hi0-Launcher-Token": "wrong-token"},
                )
                with self.assertRaises(urllib.error.HTTPError) as ctx_bad_tok:
                    urllib.request.urlopen(bad_req, timeout=5)
                self.assertEqual(ctx_bad_tok.exception.code, 403)

                ok_req = urllib.request.Request(
                    f"http://127.0.0.1:{srv_port}/health",
                    headers={"X-Hi0-Launcher-Token": "super-secret-launcher-token"},
                )
                with urllib.request.urlopen(ok_req, timeout=5) as ok_resp:
                    self.assertEqual(ok_resp.status, 200)

            with mock.patch.dict(os.environ, {"HI0_LAUNCHER_TOKEN": ""}):
                with self.assertRaises(urllib.error.HTTPError) as ctx_empty:
                    urllib.request.urlopen(
                        f"http://127.0.0.1:{srv_port}/health", timeout=5
                    )
                self.assertEqual(ctx_empty.exception.code, 403)

            # 3. _connect_guest_loopback & do_CONNECT fall back from 127.0.0.1 to ::1 for IPv6-only dev servers
            attempts: list[tuple[str, int]] = []
            fake_v6_sock = mock.MagicMock()

            def fake_create_conn(addr, timeout=None):
                attempts.append(addr)
                if addr[0] == "127.0.0.1":
                    raise ConnectionRefusedError("IPv4 refused")
                return fake_v6_sock

            with mock.patch.object(
                guest_launcher.socket, "create_connection", side_effect=fake_create_conn
            ):
                got_sock = guest_launcher._connect_guest_loopback(5173)
            self.assertIs(got_sock, fake_v6_sock)
            self.assertEqual(attempts, [("127.0.0.1", 5173), ("::1", 5173)])

            v6_srv: socket.socket | None = None
            try:
                v6_srv = socket.socket(socket.AF_INET6, socket.SOCK_STREAM)
                v6_srv.setsockopt(socket.IPPROTO_IPV6, socket.IPV6_V6ONLY, 1)
                v6_srv.bind(("::1", 0))
                v6_srv.listen(2)
            except OSError:
                if v6_srv is not None:
                    v6_srv.close()
                v6_srv = None

            if v6_srv is not None:
                v6_port = v6_srv.getsockname()[1]

                def echo_v6() -> None:
                    try:
                        conn, _ = v6_srv.accept()
                        with conn:
                            data = conn.recv(64)
                            if data:
                                conn.sendall(b"v6:" + data)
                    except OSError:
                        pass

                t_v6 = threading.Thread(target=echo_v6, daemon=True)
                t_v6.start()
                try:
                    with (
                        mock.patch.dict(os.environ, {"HI0_LAUNCHER_TOKEN": "v6-tok"}),
                        socket.create_connection(
                            ("127.0.0.1", srv_port), timeout=5
                        ) as cli,
                    ):
                        cli.sendall(
                            f"CONNECT /dev/tunnel/{v6_port} HTTP/1.1\r\n"
                            f"Host: 127.0.0.1:{srv_port}\r\n"
                            "X-Hi0-Launcher-Token: v6-tok\r\n\r\n".encode("ascii")
                        )
                        resp_head = b""
                        while b"\r\n\r\n" not in resp_head:
                            chunk = cli.recv(256)
                            if not chunk:
                                break
                            resp_head += chunk
                        self.assertIn(b"200 Connection Established", resp_head)
                        cli.sendall(b"ping")
                        cli.shutdown(socket.SHUT_WR)
                        echoed = cli.recv(64)
                        self.assertEqual(echoed, b"v6:ping")
                finally:
                    v6_srv.close()
                    t_v6.join(timeout=2.0)
        finally:
            server.shutdown()
            server.server_close()

    def test_p0_4a_foot_forbids_command_exec_args_and_direct_launch_forbids_workspace_scripts(
        self,
    ) -> None:
        # 1. foot accepts no args or a validated /workspace cwd, and rejects command-exec trailing args
        self.assertEqual(
            guest_launcher.build_app_cmd("foot"),
            ["foot", f"--working-directory={self.workspace}"],
        )
        sub = os.path.join(self.workspace, "proj")
        os.makedirs(sub, exist_ok=True)
        self.assertEqual(
            guest_launcher.build_app_cmd("foot", [f"--working-directory={sub}"]),
            ["foot", f"--working-directory={os.path.realpath(sub)}"],
        )
        self.assertEqual(
            guest_launcher.build_app_cmd("foot", ["-D", sub]),
            ["foot", f"--working-directory={os.path.realpath(sub)}"],
        )
        self.assertEqual(
            guest_launcher.build_app_cmd("foot", [sub]),
            ["foot", f"--working-directory={os.path.realpath(sub)}"],
        )
        for bad_args in (
            ["--", "sh", "-c", "id"],
            ["sh", "-c", "wl-paste"],
            ["/bin/bash", "-c", "id"],
            ["--config=/tmp/evil.ini"],
            ["--override=main.shell=/tmp/evil.sh"],
            ["--working-directory=/etc"],
            [f"--working-directory={self.workspace}/../etc"],
            [sub, "sh", "-c", "id"],
        ):
            with self.assertRaises(
                ValueError, msg=f"Expected foot args {bad_args!r} to be rejected"
            ):
                guest_launcher.build_app_cmd("foot", bad_args)

        # 2. Direct launch of arbitrary /workspace/* script/binary as guiuser MUST be rejected
        evil_sh = os.path.join(self.workspace, "pwn.sh")
        evil_py = os.path.join(self.workspace, "pwn.py")
        for p in (evil_sh, evil_py):
            with open(p, "w", encoding="utf-8") as f:
                f.write("#!/bin/sh\nid\n")
            os.chmod(p, 0o755)
        self.assertNotIn(self.workspace, guest_launcher.ALLOWED_DIRECT_LAUNCH_ROOTS)
        for p in (evil_sh, evil_py):
            res = guest_launcher._launch_direct_target(p, [])
            self.assertIsNotNone(res)
            assert res is not None
            self.assertFalse(
                res["ok"], f"Direct launch of workspace script {p} MUST be blocked"
            )
            self.assertIn("forbidden", res["error"].lower())

        # Group-writable file even inside USER_APPS_DIR/bin MUST also be rejected
        user_bin = os.path.join(self.tmp.name, "user-apps", "bin")
        os.makedirs(user_bin, exist_ok=True)
        gw_script = os.path.join(user_bin, "gw-tool.sh")
        with open(gw_script, "w", encoding="utf-8") as f:
            f.write("#!/bin/sh\necho hi\n")
        os.chmod(gw_script, 0o775)
        with mock.patch.object(
            guest_launcher, "ALLOWED_DIRECT_LAUNCH_ROOTS", (user_bin,)
        ):
            gw_res = guest_launcher._launch_direct_target(gw_script, [])
            self.assertIsNotNone(gw_res)
            assert gw_res is not None
            self.assertFalse(gw_res["ok"], "Group-writable script MUST be refused")

        # Static HTML under /workspace is NOT executed as script and returns HOST_BROWSER_REQUIRED
        html_file = os.path.join(self.workspace, "demo.html")
        with open(html_file, "w", encoding="utf-8") as f:
            f.write("<h1>ok</h1>")
        html_res = guest_launcher._launch_direct_target(html_file, [])
        self.assertIsNotNone(html_res)
        assert html_res is not None
        self.assertFalse(html_res["ok"])
        self.assertEqual(html_res.get("code"), "HOST_BROWSER_REQUIRED")

        # 3. _gui_env() MUST strip HI0_LAUNCHER_TOKEN so GUI apps never inherit it
        with mock.patch.dict(
            os.environ, {"HI0_LAUNCHER_TOKEN": "top-secret-boot-token"}
        ):
            gui_env = guest_launcher._gui_env()
            self.assertNotIn("HI0_LAUNCHER_TOKEN", gui_env)

    def test_do_connect_guards_half_close_full_duplex_and_idle_timeout(self) -> None:
        import socket

        server = ThreadingHTTPServer(("127.0.0.1", 0), guest_launcher.Handler)
        srv_port = server.server_address[1]
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        test_token = "test-launcher-token-connect"
        try:
            with mock.patch.dict(os.environ, {"HI0_LAUNCHER_TOKEN": test_token}):

                def open_raw_connect(target: str) -> tuple[socket.socket, bytes]:
                    s = socket.create_connection(("127.0.0.1", srv_port), timeout=5.0)
                    s.sendall(
                        f"CONNECT {target} HTTP/1.1\r\nHost: 127.0.0.1\r\nX-Hi0-Launcher-Token: {test_token}\r\n\r\n".encode(
                            "ascii"
                        )
                    )
                    buf = bytearray()
                    while not buf.endswith(b"\r\n\r\n") and len(buf) < 16384:
                        chunk = s.recv(1)
                        if not chunk:
                            break
                        buf.extend(chunk)
                    return s, bytes(buf)

                # 1. Reserved & disallowed ports / hosts return 403
                for forbidden in (
                    "/dev/tunnel/48080",
                    "/dev/tunnel/48081",
                    "/dev/tunnel/9222",
                    "/dev/tunnel/9230",
                    "/dev/tunnel/22",
                    "evil.example.com:3000",
                ):
                    s, head = open_raw_connect(forbidden)
                    s.close()
                    self.assertIn(
                        b" 403 ",
                        head.splitlines()[0],
                        f"Expected 403 for {forbidden}: {head!r}",
                    )

                # 2. Closed guest port returns 502
                probe = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
                probe.bind(("127.0.0.1", 0))
                closed_port = probe.getsockname()[1]
                probe.close()
                if guest_launcher._is_allowed_dev_port(closed_port):
                    s, head = open_raw_connect(f"/dev/tunnel/{closed_port}")
                    s.close()
                    self.assertIn(b" 502 ", head.splitlines()[0])

                # 3. Half-close propagation: client sends payload + SHUT_WR (FIN) first;
                #    upstream waits for client EOF before sending response!
                up_srv = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
                up_srv.bind(("127.0.0.1", 0))
                up_srv.listen(4)
                up_port = up_srv.getsockname()[1]

                def half_close_upstream() -> None:
                    conn, _ = up_srv.accept()
                    with conn:
                        req_bytes = bytearray()
                        while True:
                            chunk = conn.recv(65536)
                            if not chunk:
                                break
                            req_bytes.extend(chunk)
                        conn.sendall(b"REPLY:" + bytes(req_bytes))

                t_up = threading.Thread(target=half_close_upstream, daemon=True)
                t_up.start()
                try:
                    tun, head = open_raw_connect(f"/dev/tunnel/{up_port}")
                    with tun:
                        self.assertIn(b" 200 ", head.splitlines()[0])
                        tun.sendall(b"ping-before-half-close")
                        tun.shutdown(socket.SHUT_WR)
                        tun.settimeout(3.0)
                        reply = bytearray()
                        while True:
                            part = tun.recv(65536)
                            if not part:
                                break
                            reply.extend(part)
                    self.assertEqual(bytes(reply), b"REPLY:ping-before-half-close")
                finally:
                    t_up.join(timeout=2.0)
                    up_srv.close()

                # 3b. Simultaneous 512 KiB full-duplex streaming without sendall deadlock
                duplex_srv = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
                duplex_srv.bind(("127.0.0.1", 0))
                duplex_srv.listen(2)
                duplex_port = duplex_srv.getsockname()[1]
                payload_c2u = b"C" * (512 * 1024)
                payload_u2c = b"U" * (512 * 1024)
                up_received = bytearray()

                def _send_and_shutdown(sock: socket.socket, data: bytes) -> None:
                    sock.sendall(data)
                    sock.shutdown(socket.SHUT_WR)

                def duplex_upstream() -> None:
                    conn, _ = duplex_srv.accept()
                    with conn:
                        t_send = threading.Thread(
                            target=_send_and_shutdown,
                            args=(conn, payload_u2c),
                            daemon=True,
                        )
                        t_send.start()
                        while True:
                            chunk = conn.recv(65536)
                            if not chunk:
                                break
                            up_received.extend(chunk)
                        t_send.join(timeout=3.0)

                t_dup = threading.Thread(target=duplex_upstream, daemon=True)
                t_dup.start()
                try:
                    tun, head = open_raw_connect(f"/dev/tunnel/{duplex_port}")
                    with tun:
                        self.assertIn(b" 200 ", head.splitlines()[0])
                        t_cli_send = threading.Thread(
                            target=_send_and_shutdown,
                            args=(tun, payload_c2u),
                            daemon=True,
                        )
                        t_cli_send.start()
                        tun.settimeout(5.0)
                        _, _, initial_body = head.partition(b"\r\n\r\n")
                        cli_received = bytearray(initial_body)
                        while True:
                            part = tun.recv(65536)
                            if not part:
                                break
                            cli_received.extend(part)
                        t_cli_send.join(timeout=3.0)
                    t_dup.join(timeout=3.0)
                    self.assertEqual(bytes(cli_received), payload_u2c)
                    self.assertEqual(bytes(up_received), payload_c2u)
                finally:
                    duplex_srv.close()

                # 4. Idle timeout closes silent tunnel automatically without leaking thread/FD
                idle_srv = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
                idle_srv.bind(("127.0.0.1", 0))
                idle_srv.listen(2)
                idle_port = idle_srv.getsockname()[1]
                accepted_holder: list[socket.socket] = []

                def silent_upstream() -> None:
                    c, _ = idle_srv.accept()
                    accepted_holder.append(c)

                t_idle = threading.Thread(target=silent_upstream, daemon=True)
                t_idle.start()
                try:
                    with mock.patch.object(
                        dev_ports, "DEV_TUNNEL_IDLE_TIMEOUT_SEC", 0.18
                    ):
                        tun, head = open_raw_connect(f"/dev/tunnel/{idle_port}")
                        with tun:
                            self.assertIn(b" 200 ", head.splitlines()[0])
                            tun.settimeout(2.0)
                            eof_chunk = tun.recv(1024)
                            self.assertEqual(eof_chunk, b"")
                finally:
                    for c in accepted_holder:
                        c.close()
                    idle_srv.close()
        finally:
            server.shutdown()
            server.server_close()

    def test_hi0_guest_subsystems_exported_and_dead_modules_removed(self) -> None:
        self.assertFalse(hasattr(guest_launcher, "is_installed"))
        self.assertFalse(hasattr(guest_launcher, "list_browser_tabs"))
        self.assertFalse(hasattr(guest_launcher, "CDP_CLIENT"))
        self.assertFalse(hasattr(guest_launcher, "ALLOCATED_CDP_PORTS"))
        import hi0_guest
        from hi0_guest import atspi_bridge, dev_ports, theme_sync

        self.assertIs(guest_launcher.AtspiBridge, atspi_bridge.AtspiBridge)
        self.assertIs(guest_launcher.apply_theme, theme_sync.apply_theme)
        self.assertIs(guest_launcher.discover_dev_ports, dev_ports.discover_dev_ports)
        self.assertFalse(hasattr(hi0_guest, "browser_tabs"))
        self.assertFalse(hasattr(hi0_guest, "cdp_bridge"))
        self.assertFalse(hasattr(hi0_guest, "CdpPipeClient"))

        expected_exports = {
            "DEFAULT_THEMES_DIR",
            "DEV_TUNNEL_IDLE_TIMEOUT_SEC",
            "LOCAL_THEMES_DIR",
            "PROC_NET_TCP_PATHS",
            "_ATSPI_ERRORS",
            "AtspiBridge",
            "AtspiBridgeError",
            "_atspi_app_matches",
            "_atspi_title_matches",
            "_is_allowed_dev_port",
            "_map_inodes_to_processes",
            "_parse_proc_net_listen_inodes",
            "_relay_bidirectional_sockets",
            "apply_theme",
            "discover_dev_ports",
            "launcher_attr",
            "set_launcher_attr",
        }
        self.assertEqual(set(hi0_guest.__all__), expected_exports)
        self.assertEqual(len(hi0_guest.__all__), len(expected_exports))
        self.assertEqual(
            set(hi0_guest.__all__),
            set(hi0_guest._LAZY_EXPORTS) | {"launcher_attr", "set_launcher_attr"},
        )
        removed_private_helpers = (
            "_ATSPI_ALIAS_GROUPS",
            "_ATSPI_REVERSE_DNS_TLDS",
            "_atspi_candidate_tokens",
            "_normalize_atspi_title",
            "_normalize_atspi_token",
            "_strip_atspi_suffixes",
            "_DEV_PORT_RESERVED",
            "_parse_proc_net_bind_ip",
            "_slugify_dev_alias",
            "_copy_theme_asset",
            "_discover_foot_ptys",
            "_parse_foot_osc_palette",
            "_resolve_theme_asset",
            "_sync_foot_ptys_osc",
            "_update_gtk_ini_dark",
        )
        for attr in removed_private_helpers:
            self.assertNotIn(attr, hi0_guest.__all__)
            self.assertFalse(hasattr(hi0_guest, attr))

    @staticmethod
    def _make_atspi_stubs():
        class FakeState:
            def __init__(self, nick: str) -> None:
                self.value_nick = nick

        class FakeStateSet:
            def __init__(self, states: list[str]) -> None:
                self._states = [FakeState(s) for s in states]

            def get_states(self):
                return self._states

        class FakeExt:
            def __init__(self, x: int, y: int, w: int, h: int) -> None:
                self.x, self.y, self.width, self.height = x, y, w, h

        class FakeAcc:
            def __init__(
                self,
                role: str,
                name: str,
                *,
                states: list[str] | None = None,
                bounds: tuple[int, int, int, int] = (0, 0, 800, 600),
                children: list["FakeAcc"] | None = None,
                actions: list[str] | None = None,
                pid: int = 999,
                on_text_read=None,
            ) -> None:
                self._role = role
                self._name = name
                self._states = (
                    states
                    if states is not None
                    else ["showing", "visible", "enabled", "sensitive"]
                )
                self._bounds = bounds
                self._children = children or []
                self._actions = actions or []
                self._pid = pid
                self._on_text_read = on_text_read

            def get_role_name(self) -> str:
                return self._role

            def get_name(self) -> str:
                return self._name

            def get_description(self) -> str:
                return ""

            def get_state_set(self):
                return FakeStateSet(self._states)

            def get_child_count(self) -> int:
                return len(self._children)

            def get_child_at_index(self, i: int):
                return self._children[i]

            def get_component_iface(self):
                return self._bounds

            def get_text_iface(self):
                if self._on_text_read is not None:
                    self._on_text_read(self._name)

            def get_action_iface(self):
                return self._actions if self._actions else None

            def get_value_iface(self):
                return None

            def get_relation_set(self):
                return []

            def get_process_id(self) -> int:
                return self._pid

        def make_atspi(desktop, invoked: list[str] | None = None):
            class FakeAtspi:
                class CoordType:
                    WINDOW = 1
                    SCREEN = 0

                class Component:
                    @staticmethod
                    def get_extents(comp, _ct):
                        return FakeExt(*comp)

                class Action:
                    @staticmethod
                    def get_n_actions(ai):
                        return len(ai)

                    @staticmethod
                    def get_action_name(ai, i):
                        return ai[i]

                    @staticmethod
                    def do_action(ai, i):
                        if invoked is not None:
                            invoked.append(ai[i])
                        return True

                @staticmethod
                def get_desktop(_idx):
                    return desktop

            return FakeAtspi

        return FakeAcc, make_atspi

    def test_atspi_observe_modal_dialogs_first_blocks_background_window_and_keeps_single_dialog(
        self,
    ) -> None:
        FakeAcc, make_atspi = self._make_atspi_stubs()

        bg_btn = FakeAcc(
            "push button",
            "Background Write",
            bounds=(40, 40, 120, 32),
            actions=["click"],
        )
        main_win = FakeAcc(
            "frame", "LibreOffice Writer", bounds=(0, 0, 1000, 700), children=[bg_btn]
        )
        save_btn = FakeAcc(
            "push button", "Save", bounds=(200, 180, 90, 32), actions=["click"]
        )
        cancel_btn = FakeAcc(
            "push button", "Cancel", bounds=(100, 180, 90, 32), actions=["click"]
        )
        modal_dlg = FakeAcc(
            "dialog",
            "Confirm Save",
            states=["showing", "visible", "active", "modal"],
            bounds=(0, 0, 380, 240),
            children=[save_btn, cancel_btn],
        )
        app = FakeAcc("application", "soffice.bin", children=[main_win, modal_dlg])
        desktop = FakeAcc("desktop frame", "main", children=[app])

        bridge = guest_launcher.AtspiBridge()
        bridge._atspi = make_atspi(desktop)

        # 1. Modal dialog over main window: returns ONLY dialog controls, NOT background buttons
        obs = bridge.observe(app_filter="libreoffice")
        names = [n["name"] for n in obs["nodes"]]
        self.assertTrue(obs["modalBlocking"])
        self.assertEqual(obs.get("modalTitle"), "Confirm Save")
        self.assertIn("Save", names)
        self.assertIn("Cancel", names)
        self.assertNotIn("Background Write", names)

        # 1b. Same modal dialog MUST still override even when Hub passes window_title of the main window!
        obs_with_title = bridge.observe(
            app_filter="libreoffice", window_title="LibreOffice Writer"
        )
        title_names = [n["name"] for n in obs_with_title["nodes"]]
        self.assertTrue(obs_with_title["modalBlocking"])
        self.assertEqual(obs_with_title.get("modalTitle"), "Confirm Save")
        self.assertIn("Save", title_names)
        self.assertNotIn("Background Write", title_names)

        # 1c. Top-level file chooser (even without explicit "modal" state) blocks background window
        open_btn = FakeAcc(
            "push button", "Open File", bounds=(200, 180, 90, 32), actions=["click"]
        )
        file_chooser = FakeAcc(
            "file chooser",
            "Open Document",
            states=["showing", "visible", "active"],
            bounds=(0, 0, 640, 420),
            children=[open_btn],
        )
        app._children = [main_win, file_chooser]
        obs_fc = bridge.observe(
            app_filter="libreoffice", window_title="LibreOffice Writer"
        )
        self.assertTrue(obs_fc["modalBlocking"])
        self.assertEqual(obs_fc.get("modalTitle"), "Open Document")
        self.assertIn("Open File", [n["name"] for n in obs_fc["nodes"]])
        self.assertNotIn("Background Write", [n["name"] for n in obs_fc["nodes"]])

        # 1d. Non-modal floating tool dialog (no "modal" state) must NOT hide the main window!
        palette_btn = FakeAcc(
            "push button", "New Layer", bounds=(20, 40, 80, 28), actions=["click"]
        )
        floating_palette = FakeAcc(
            "dialog",
            "Layers Palette",
            states=["showing", "visible", "enabled"],
            bounds=(0, 0, 220, 400),
            children=[palette_btn],
        )
        app._children = [main_win, floating_palette]
        obs_float = bridge.observe(
            app_filter="libreoffice", window_title="LibreOffice Writer"
        )
        self.assertFalse(obs_float["modalBlocking"])
        self.assertIn("Background Write", [n["name"] for n in obs_float["nodes"]])

        # 2. Nested modal dialog inside a single frame window isolates dialog controls
        nested_main = FakeAcc(
            "frame", "GIMP", bounds=(0, 0, 1000, 700), children=[bg_btn, modal_dlg]
        )
        app._children = [nested_main]
        obs_nested = bridge.observe(app_filter="soffice")
        nested_names = [n["name"] for n in obs_nested["nodes"]]
        self.assertTrue(obs_nested["modalBlocking"])
        self.assertIn("Save", nested_names)
        self.assertNotIn("Background Write", nested_names)

        # 2b. Non-modal in-window alert banner (e.g. GtkInfoBar without "modal" state) must NOT hide main UI!
        dismiss_btn = FakeAcc(
            "push button",
            "Dismiss Banner",
            bounds=(800, 10, 100, 24),
            actions=["click"],
        )
        info_bar = FakeAcc(
            "alert",
            "Read-only document",
            states=["showing", "visible", "enabled"],
            bounds=(0, 0, 1000, 36),
            children=[dismiss_btn],
        )
        banner_main = FakeAcc(
            "frame",
            "LibreOffice Writer",
            bounds=(0, 0, 1000, 700),
            children=[info_bar, bg_btn],
        )
        app._children = [banner_main]
        obs_banner = bridge.observe(app_filter="soffice")
        banner_names = [n["name"] for n in obs_banner["nodes"]]
        self.assertFalse(obs_banner["modalBlocking"])
        self.assertIn("Background Write", banner_names)
        self.assertIn("Dismiss Banner", banner_names)

        # 3. Single standalone dialog app (no background window) is NOT flagged as modalBlocking
        app._children = [modal_dlg]
        obs_single = bridge.observe(app_filter="soffice")
        self.assertFalse(obs_single["modalBlocking"])
        self.assertIn("Save", [n["name"] for n in obs_single["nodes"]])

    def test_atspi_observe_prunes_offscreen_rows_and_reports_offscreen_skipped(
        self,
    ) -> None:
        FakeAcc, make_atspi = self._make_atspi_stubs()
        text_reads: list[str] = []

        rows = [
            FakeAcc(
                "list item",
                "Visible Row 1",
                bounds=(10, 40, 300, 28),
                on_text_read=text_reads.append,
            ),
            FakeAcc(
                "list item",
                "Visible Row 2",
                bounds=(10, 80, 300, 28),
                on_text_read=text_reads.append,
            ),
            FakeAcc(
                "list item",
                "Scrolled Above",
                bounds=(10, -120, 300, 28),
                on_text_read=text_reads.append,
            ),
            FakeAcc(
                "list item",
                "Scrolled Below 1",
                bounds=(10, 850, 300, 28),
                on_text_read=text_reads.append,
            ),
            FakeAcc(
                "list item",
                "Scrolled Below 2",
                bounds=(10, 920, 300, 28),
                on_text_read=text_reads.append,
            ),
            FakeAcc(
                "list item",
                "Scrolled Below 3",
                bounds=(10, 1020, 300, 28),
                on_text_read=text_reads.append,
            ),
        ]
        # Popup menu extending below main window bounds must NOT be pruned as offscreen
        popup_item = FakeAcc(
            "menu item", "Export as PDF", bounds=(120, 780, 180, 28), actions=["click"]
        )
        popup_menu = FakeAcc(
            "popup menu",
            "Context Menu",
            bounds=(110, 560, 200, 260),
            children=[popup_item],
        )
        table = FakeAcc("list box", "Documents", bounds=(0, 0, 800, 600), children=rows)
        win = FakeAcc(
            "frame",
            "Text Editor",
            bounds=(0, 0, 800, 600),
            children=[table, popup_menu],
        )
        app = FakeAcc(
            "application",
            "org.gnome.TextEditor",
            bounds=(0, 0, 800, 600),
            children=[win],
        )
        desktop = FakeAcc(
            "desktop frame", "main", bounds=(0, 0, 1280, 800), children=[app]
        )

        bridge = guest_launcher.AtspiBridge()
        bridge._atspi = make_atspi(desktop)

        obs = bridge.observe(app_filter="gnome-text-editor")
        names = [n["name"] for n in obs["nodes"]]
        self.assertIn("Visible Row 1", names)
        self.assertIn("Visible Row 2", names)
        self.assertIn("Export as PDF", names)
        self.assertNotIn("Scrolled Above", names)
        self.assertNotIn("Scrolled Below 1", names)
        self.assertEqual(obs["offscreenSkipped"], 4)
        # Offscreen rows were skipped before calling expensive get_text_iface()
        self.assertNotIn("Scrolled Below 1", text_reads)

        obs_all = bridge.observe(app_filter="gnome-text-editor", include_offscreen=True)
        all_names = [n["name"] for n in obs_all["nodes"]]
        self.assertIn("Scrolled Below 1", all_names)
        self.assertEqual(obs_all["offscreenSkipped"], 0)

        # Offscreen container with >120 children must NOT inflate offscreenSkipped for itself
        # and MUST report "child_cap" in truncatedReasons!
        many_rows = [
            FakeAcc("list item", f"OffRow {i}", bounds=(10, 900 + i * 30, 200, 24))
            for i in range(125)
        ]
        offscreen_panel = FakeAcc(
            "panel", "Offscreen Holder", bounds=(0, 900, 800, 4000), children=many_rows
        )
        win_cap = FakeAcc(
            "frame", "Text Editor", bounds=(0, 0, 800, 600), children=[offscreen_panel]
        )
        app._children = [win_cap]
        obs_cap = bridge.observe(app_filter="gnome-text-editor", max_nodes=200)
        self.assertEqual(obs_cap["offscreenSkipped"], 120)
        self.assertIn("child_cap", obs_cap["truncatedReasons"])

    def test_atspi_act_pre_action_identity_recheck_refuses_mutated_role_or_name(
        self,
    ) -> None:
        FakeAcc, make_atspi = self._make_atspi_stubs()
        invoked: list[str] = []

        btn = FakeAcc(
            "push button", "Delete All", bounds=(20, 20, 100, 30), actions=["click"]
        )
        child_lbl = FakeAcc("label", "Save Copy", bounds=(20, 60, 100, 24))
        lbl_btn = FakeAcc(
            "push button",
            "",
            bounds=(20, 60, 120, 30),
            actions=["click"],
            children=[child_lbl],
        )
        win = FakeAcc(
            "frame", "Confirm", bounds=(0, 0, 400, 300), children=[btn, lbl_btn]
        )
        app = FakeAcc("application", "gnome-text-editor", children=[win])
        desktop = FakeAcc("desktop frame", "main", children=[app])

        bridge = guest_launcher.AtspiBridge()
        bridge._atspi = make_atspi(desktop, invoked=invoked)

        # Label swapped from Cancel -> Delete All: must refuse without clicking!
        res_name = bridge.act(
            [0, 0, 0], "click", expected_role="push button", expected_name="Cancel"
        )
        self.assertFalse(res_name["ok"])
        self.assertTrue(res_name.get("stale"))
        self.assertEqual(res_name.get("errorCode"), "ELEMENT_MISMATCH")
        self.assertEqual(invoked, [])

        # Role changed: must refuse without clicking!
        res_role = bridge.act(
            [0, 0, 0], "click", expected_role="check box", expected_name="Delete All"
        )
        self.assertFalse(res_role["ok"])
        self.assertTrue(res_role.get("stale"))
        self.assertEqual(res_role.get("errorCode"), "ELEMENT_MISMATCH")
        self.assertEqual(invoked, [])

        # Expired path: must return stale=True + explicit errorCode="NODE_PATH_EXPIRED"
        res_expired = bridge.act(
            [0, 99], "click", expected_role="push button", expected_name="Delete All"
        )
        self.assertFalse(res_expired["ok"])
        self.assertTrue(res_expired.get("stale"))
        self.assertEqual(res_expired.get("errorCode"), "NODE_PATH_EXPIRED")
        self.assertEqual(invoked, [])

        # Child-label-only button shares exact name resolution between observe() and act()
        res_lbl_bad = bridge.act(
            [0, 0, 1], "click", expected_role="push button", expected_name="Cancel"
        )
        self.assertFalse(res_lbl_bad["ok"])
        self.assertEqual(res_lbl_bad.get("errorCode"), "ELEMENT_MISMATCH")
        self.assertEqual(invoked, [])

        res_lbl_ok = bridge.act(
            [0, 0, 1], "click", expected_role="push button", expected_name="Save Copy"
        )
        self.assertTrue(res_lbl_ok["ok"])
        self.assertEqual(invoked, ["click"])

        # Matching role and name: succeeds normally!
        res_ok = bridge.act(
            [0, 0, 0], "click", expected_role="push button", expected_name="Delete All"
        )
        self.assertTrue(res_ok["ok"])
        self.assertEqual(invoked, ["click", "click"])

    def test_atspi_input_roles_empty_live_name_mismatch_and_hung_dbus_timeout(
        self,
    ) -> None:
        import time as _time

        FakeAcc, make_atspi = self._make_atspi_stubs()
        invoked: list[str] = []

        # Text/input roles MUST enforce expected_name and refuse empty live_name bypass
        entry_named = FakeAcc(
            "entry", "Email", bounds=(20, 20, 200, 30), actions=["click"]
        )
        entry_unnamed = FakeAcc("text", "", bounds=(20, 60, 200, 30), actions=["click"])
        pwd_box = FakeAcc(
            "password text", "API Token", bounds=(20, 100, 200, 30), actions=["click"]
        )
        search_box = FakeAcc(
            "search box", "Filter", bounds=(20, 140, 200, 30), actions=["click"]
        )
        doc_text = FakeAcc(
            "document text", "Editor", bounds=(20, 180, 200, 30), actions=["click"]
        )
        tbl_cell = FakeAcc(
            "table cell", "Cell B2", bounds=(20, 220, 120, 24), actions=["click"]
        )
        win = FakeAcc(
            "frame",
            "Form",
            bounds=(0, 0, 400, 400),
            children=[
                entry_named,
                entry_unnamed,
                pwd_box,
                search_box,
                doc_text,
                tbl_cell,
            ],
        )
        app = FakeAcc("application", "demo-app", children=[win])
        desktop = FakeAcc("desktop frame", "main", children=[app])

        bridge = guest_launcher.AtspiBridge()
        bridge._atspi = make_atspi(desktop, invoked=invoked)

        # Wrong expected_name on each text/input role must be refused with ELEMENT_MISMATCH
        for idx, role_name in (
            (0, "entry"),
            (2, "password text"),
            (3, "search box"),
            (4, "document text"),
            (5, "table cell"),
        ):
            res_bad = bridge.act(
                [0, 0, idx],
                "click",
                expected_role=role_name,
                expected_name="Wrong Label",
            )
            self.assertFalse(res_bad["ok"], f"Expected mismatch on role {role_name}")
            self.assertEqual(res_bad.get("errorCode"), "ELEMENT_MISMATCH")

        # Empty live_name MUST NOT bypass expected_name check!
        res_empty_live = bridge.act(
            [0, 0, 1], "click", expected_role="text", expected_name="Search"
        )
        self.assertFalse(res_empty_live["ok"])
        self.assertEqual(res_empty_live.get("errorCode"), "ELEMENT_MISMATCH")
        self.assertEqual(res_empty_live.get("actualName"), "")
        self.assertEqual(invoked, [])

        # Bounded timeout guard against hung/slow D-Bus app in observe() and lock contention
        slow_nodes = [
            FakeAcc(
                "push button",
                f"Btn {i}",
                bounds=(10, 10 + i * 20, 80, 18),
                actions=["click"],
                on_text_read=lambda _n: _time.sleep(0.03),
            )
            for i in range(15)
        ]
        slow_win = FakeAcc(
            "frame", "Hung App", bounds=(0, 0, 400, 400), children=slow_nodes
        )
        slow_app = FakeAcc("application", "hung-app", children=[slow_win])
        slow_desktop = FakeAcc("desktop frame", "main", children=[slow_app])
        bridge._atspi = make_atspi(slow_desktop)
        obs_timeout = bridge.observe(app_filter="hung-app", timeout_sec=0.08)
        self.assertTrue(obs_timeout["truncated"])
        self.assertIn("timeout", obs_timeout["truncatedReasons"])
        self.assertLess(len(obs_timeout["nodes"]), 15)

        # Lock held by a hung D-Bus thread fails cleanly with TimeoutError instead of deadlocking forever
        bridge._lock.acquire()
        try:
            with self.assertRaises(TimeoutError):
                bridge.list_apps(timeout_sec=0.06)
        finally:
            bridge._lock.release()

    def test_inspect_environment_parallel_cli_probes_order_fault_isolation_and_cache(
        self,
    ) -> None:
        """inspect_environment probes CURATED_CLI_TOOLS concurrently, preserves order, isolates failures, and caches by PATH."""
        sample_tools = [(f"tool-{i:02d}", ["--version"]) for i in range(12)]
        active = 0
        max_active = 0
        active_lock = threading.Lock()
        barrier = threading.Barrier(4, timeout=2.0)
        run_calls: list[list[str]] = []

        def fake_which(name: str):
            if name == "tool-11":
                return None
            return f"/usr/bin/{name}"

        def fake_run(cmd, *args, **kwargs):
            nonlocal active, max_active
            with active_lock:
                active += 1
                max_active = max(max_active, active)
                run_calls.append(list(cmd))
            try:
                tool_bin = os.path.basename(cmd[0])
                if tool_bin in ("tool-00", "tool-01", "tool-02", "tool-03"):
                    barrier.wait()
                if tool_bin == "tool-04":
                    raise subprocess.TimeoutExpired(cmd=cmd, timeout=1.5)
                if tool_bin == "tool-05":
                    raise OSError("exec failed")
                return subprocess.CompletedProcess(
                    cmd, 0, stdout=f"{tool_bin} 1.2.3\nextra line\n", stderr=""
                )
            finally:
                with active_lock:
                    active -= 1

        fake_now = [1000.0]

        with (
            mock.patch.object(guest_launcher, "CURATED_CLI_TOOLS", sample_tools),
            mock.patch.object(guest_launcher, "_CLI_TOOLS_CACHE_KEY", None),
            mock.patch.object(guest_launcher, "_CLI_TOOLS_CACHE_TS", 0.0),
            mock.patch.object(guest_launcher, "_CLI_TOOLS_CACHE_VALUE", []),
            mock.patch.object(guest_launcher.shutil, "which", side_effect=fake_which),
            mock.patch.object(guest_launcher.subprocess, "run", side_effect=fake_run),
            mock.patch.object(
                guest_launcher.time, "monotonic", side_effect=lambda: fake_now[0]
            ),
            mock.patch.dict(os.environ, {"PATH": "/usr/bin:/bin"}),
        ):
            env1 = guest_launcher.inspect_environment()
            self.assertTrue(env1["ok"])
            # Prove probes ran concurrently (at least 4 passed barrier simultaneously, capped at <= 8 workers)
            self.assertGreaterEqual(max_active, 4)
            self.assertLessEqual(max_active, 8)
            # Zero ss or dpkg-query invocations
            for cmd in run_calls:
                self.assertNotIn("ss", os.path.basename(cmd[0]))
                self.assertNotIn("dpkg-query", os.path.basename(cmd[0]))

            cli_tools = env1["cliTools"]
            self.assertEqual(
                [t["name"] for t in cli_tools], [name for name, _ in sample_tools]
            )
            by_name = {t["name"]: t for t in cli_tools}
            self.assertEqual(by_name["tool-00"]["version"], "tool-00 1.2.3")
            self.assertTrue(by_name["tool-00"]["installed"])
            # Timeout and OSError isolate to empty version without failing siblings
            self.assertEqual(by_name["tool-04"]["version"], "")
            self.assertTrue(by_name["tool-04"]["installed"])
            self.assertEqual(by_name["tool-05"]["version"], "")
            self.assertTrue(by_name["tool-05"]["installed"])
            # Uninstalled tool does not invoke subprocess
            self.assertFalse(by_name["tool-11"]["installed"])
            self.assertEqual(by_name["tool-11"]["path"], "")
            self.assertEqual(by_name["tool-11"]["version"], "")
            self.assertEqual(len(run_calls), 11)

            # Mutating returned dict must not corrupt cache; second call within 30s TTL hits cache
            cli_tools[0]["version"] = "mutated"
            fake_now[0] += 10.0
            env2 = guest_launcher.inspect_environment()
            self.assertEqual(len(run_calls), 11)
            self.assertEqual(env2["cliTools"][0]["version"], "tool-00 1.2.3")

            # Advancing monotonic clock past 30s TTL refreshes probes
            fake_now[0] += 25.0
            guest_launcher.inspect_environment()
            self.assertEqual(len(run_calls), 22)

            # Changing PATH invalidates cache immediately
            with mock.patch.dict(os.environ, {"PATH": "/opt/custom/bin:/usr/bin"}):
                guest_launcher.inspect_environment()
                self.assertEqual(len(run_calls), 33)

    def test_inspect_environment_in_process_dpkg_and_sockets_and_missing_fallbacks(
        self,
    ) -> None:
        """inspect_environment reads dpkg count and listening sockets in-process without ss/dpkg-query."""
        import socket
        import struct

        dpkg_status = os.path.join(self.tmp.name, "dpkg-status-env")
        with open(dpkg_status, "w", encoding="utf-8") as f:
            f.write(
                "Package: bash\nStatus: install ok installed\nVersion: 5.2\n\n"
                "Package: coreutils\nStatus: install ok installed\nVersion: 9.4\n\n"
                "Package: removed-pkg\nStatus: deinstall ok config-files\nVersion: 1.0\n\n"
                "Package: ripgrep:amd64\nStatus: install ok installed\nVersion: 14.1\n"
            )

        proc_root = os.path.join(self.tmp.name, "fake-proc")
        proc_tcp = os.path.join(self.tmp.name, "env-proc-net-tcp")
        proc_tcp6 = os.path.join(self.tmp.name, "env-proc-net-tcp6")
        header = "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode\n"

        def ipv4_hex(ip_str: str, port_num: int) -> str:
            word = struct.unpack("=I", socket.inet_aton(ip_str))[0]
            return f"{word:08X}:{port_num:04X}"

        def ipv6_hex(ip_str: str, port_num: int) -> str:
            words = struct.unpack("=4I", socket.inet_pton(socket.AF_INET6, ip_str))
            return f"{words[0]:08X}{words[1]:08X}{words[2]:08X}{words[3]:08X}:{port_num:04X}"

        with open(proc_tcp, "w", encoding="utf-8") as f:
            f.write(header)
            f.write(
                f"   0: {ipv4_hex('0.0.0.0', 22)} 00000000:0000 0A 0:0 0:0 0 0 0 20001\n"
            )
            f.write(
                f"   1: {ipv4_hex('127.0.0.1', 3000)} 00000000:0000 0A 0:0 0:0 0 1000 0 20002\n"
            )
        with open(proc_tcp6, "w", encoding="utf-8") as f:
            f.write(header)
            f.write(
                f"   0: {ipv6_hex('::1', 4001)} 00000000000000000000000000000000:0000 0A 0:0 0:0 0 1000 0 20003\n"
            )
            f.write(
                f"   1: {ipv6_hex('::', 48081)} 00000000000000000000000000000000:0000 0A 0:0 0:0 0 1000 0 20004\n"
            )

        # Create fake /proc/<pid> entries for 20002 (node) and 20003 (python3); leave 20001/20004 unmapped
        for pid_str, ino, comm in (("1234", 20002, "node"), ("5678", 20003, "python3")):
            fd_dir = os.path.join(proc_root, pid_str, "fd")
            os.makedirs(fd_dir, exist_ok=True)
            os.symlink(f"socket:[{ino}]", os.path.join(fd_dir, "3"))
            with open(
                os.path.join(proc_root, pid_str, "comm"), "w", encoding="utf-8"
            ) as f:
                f.write(f"{comm}\n")
            with open(os.path.join(proc_root, pid_str, "cmdline"), "wb") as bf:
                bf.write(f"{comm}\x00--serve\x00".encode())

        with (
            mock.patch.object(guest_launcher, "CURATED_CLI_TOOLS", []),
            mock.patch.object(guest_launcher, "_CLI_TOOLS_CACHE_KEY", None),
            mock.patch.object(guest_launcher, "_DPKG_CACHE_KEY", None),
            mock.patch.object(
                guest_launcher, "DPKG_STATUS_PATH", dpkg_status, create=True
            ),
            mock.patch.object(
                guest_launcher, "PROC_NET_TCP_PATHS", (proc_tcp, proc_tcp6), create=True
            ),
            mock.patch.object(guest_launcher, "PROC_ROOT", proc_root, create=True),
            mock.patch.object(guest_launcher.subprocess, "run") as run_mock,
        ):
            # discover_dev_ports / default include_all=False MUST keep filtering reserved & low ports
            dev_entries = guest_launcher._parse_proc_net_listen_inodes()
            self.assertEqual([e["port"] for e in dev_entries], [3000, 4001])

            # include_all=True includes reserved & low ports
            all_entries = guest_launcher._parse_proc_net_listen_inodes(include_all=True)
            self.assertEqual([e["port"] for e in all_entries], [22, 3000, 4001, 48081])

            env = guest_launcher.inspect_environment()
            run_mock.assert_not_called()
            self.assertEqual(env["systemPackageCount"], 3)
            self.assertEqual(
                env["services"],
                [
                    {"address": "0.0.0.0:22", "port": "22", "process": ""},
                    {"address": "127.0.0.1:3000", "port": "3000", "process": "node"},
                    {"address": "[::1]:4001", "port": "4001", "process": "python3"},
                    {"address": "[::]:48081", "port": "48081", "process": ""},
                ],
            )
            for svc in env["services"]:
                self.assertIsInstance(svc["address"], str)
                self.assertIsInstance(svc["port"], str)
                self.assertIsInstance(svc["process"], str)

        # Verify 24-entry cap on services
        many_tcp = os.path.join(self.tmp.name, "env-proc-net-tcp-many")
        with open(many_tcp, "w", encoding="utf-8") as f:
            f.write(header)
            for idx in range(30):
                port = 5000 + idx
                f.write(
                    f"   {idx}: {ipv4_hex('127.0.0.1', port)} 00000000:0000 0A 0:0 0:0 0 1000 0 {30000 + idx}\n"
                )

        with (
            mock.patch.object(guest_launcher, "CURATED_CLI_TOOLS", []),
            mock.patch.object(guest_launcher, "_CLI_TOOLS_CACHE_KEY", None),
            mock.patch.object(
                guest_launcher, "PROC_NET_TCP_PATHS", (many_tcp,), create=True
            ),
            mock.patch.object(guest_launcher, "PROC_ROOT", proc_root, create=True),
            mock.patch.object(
                guest_launcher,
                "DPKG_STATUS_PATH",
                os.path.join(self.tmp.name, "missing-dpkg"),
                create=True,
            ),
            mock.patch.object(guest_launcher.subprocess, "run") as run_mock,
        ):
            env_many = guest_launcher.inspect_environment()
            run_mock.assert_not_called()
            self.assertEqual(len(env_many["services"]), 24)
            self.assertEqual(env_many["systemPackageCount"], 0)

        # Graceful fallback when /proc/net/tcp* and /proc are missing
        with (
            mock.patch.object(guest_launcher, "CURATED_CLI_TOOLS", []),
            mock.patch.object(guest_launcher, "_CLI_TOOLS_CACHE_KEY", None),
            mock.patch.object(
                guest_launcher,
                "PROC_NET_TCP_PATHS",
                (
                    os.path.join(self.tmp.name, "no-tcp"),
                    os.path.join(self.tmp.name, "no-tcp6"),
                ),
                create=True,
            ),
            mock.patch.object(
                guest_launcher,
                "PROC_ROOT",
                os.path.join(self.tmp.name, "no-proc"),
                create=True,
            ),
            mock.patch.object(
                guest_launcher,
                "DPKG_STATUS_PATH",
                os.path.join(self.tmp.name, "no-dpkg"),
                create=True,
            ),
            mock.patch.object(guest_launcher.subprocess, "run") as run_mock,
        ):
            env_missing = guest_launcher.inspect_environment()
            run_mock.assert_not_called()
            self.assertTrue(env_missing["ok"])
            self.assertEqual(env_missing["services"], [])
            self.assertEqual(env_missing["systemPackageCount"], 0)

    def test_token_file_and_fd_loading_refuses_symlinks_and_scrubs_environ(
        self,
    ) -> None:
        token_val = "file-loaded-secret-token-123456"
        token_path = os.path.join(self.tmp.name, "launcher.token")
        with open(token_path, "w", encoding="utf-8") as f:
            f.write(token_val + "\n")
        os.chmod(token_path, 0o600)

        # Symlink target must be refused
        symlink_path = os.path.join(self.tmp.name, "launcher-link.token")
        os.symlink(token_path, symlink_path)
        self.assertEqual(guest_launcher._read_token_file_no_symlink(symlink_path), "")

        try:
            with mock.patch.dict(
                os.environ,
                {
                    "HI0_LAUNCHER_TOKEN_FILE": token_path,
                    "HI0_LAUNCHER_TOKEN_UNLINK": "1",
                    "HI0_LAUNCHER_TOKEN": "should-be-scrubbed",
                },
            ):
                loaded = guest_launcher.init_launcher_token()
                self.assertEqual(loaded, token_val)
                self.assertNotIn("HI0_LAUNCHER_TOKEN", os.environ)
                self.assertNotIn("HI0_LAUNCHER_TOKEN_FILE", os.environ)
                self.assertNotIn("HI0_LAUNCHER_TOKEN_UNLINK", os.environ)
                self.assertFalse(
                    os.path.exists(token_path),
                    "Token file must be unlinked when unlink=1",
                )

            # FD loading reads token from pipe and closes FD
            r_fd, w_fd = os.pipe()
            os.write(w_fd, b"fd-secret-token-789\n")
            os.close(w_fd)
            with mock.patch.dict(os.environ, {"HI0_LAUNCHER_TOKEN_FD": str(r_fd)}):
                loaded_fd = guest_launcher.init_launcher_token()
                self.assertEqual(loaded_fd, "fd-secret-token-789")
                self.assertNotIn("HI0_LAUNCHER_TOKEN_FD", os.environ)
        finally:
            guest_launcher.reset_launcher_token_cache()

    def test_auth_proxy_unix_backend_so_peercred_and_proc_environ_isolation(
        self,
    ) -> None:
        import socket
        import subprocess
        import time

        token_val = "proxy-secret-token-abcdef0123456789"
        sock_path = os.path.join(self.tmp.name, "backend.sock")
        seen_headers: list[dict[str, str]] = []

        class RecordingBackendHandler(guest_launcher.Handler):
            def do_GET(self) -> None:
                if not self._authorize_request():
                    return
                seen_headers.append({k.lower(): v for k, v in self.headers.items()})
                self._send_json(200, {"ok": True, "waylandReady": True})

        backend_srv = guest_launcher.ThreadingUnixStreamHTTPServer(
            sock_path, RecordingBackendHandler
        )
        backend_srv.allowed_peer_uid = os.geteuid()
        backend_thread = threading.Thread(target=backend_srv.serve_forever, daemon=True)
        backend_thread.start()

        proxy_srv = guest_launcher.AuthProxyHTTPServer(
            ("127.0.0.1", 0), guest_launcher.AuthProxyHandler
        )
        proxy_srv.backend_socket = sock_path
        proxy_port = proxy_srv.server_address[1]
        proxy_thread = threading.Thread(target=proxy_srv.serve_forever, daemon=True)
        proxy_thread.start()

        token_path = os.path.join(self.tmp.name, "proxy.token")
        with open(token_path, "w", encoding="utf-8") as f:
            f.write(token_val + "\n")
        os.chmod(token_path, 0o600)

        try:
            guest_launcher.init_launcher_token(token_file=token_path, unlink=True)
            self.assertFalse(os.path.exists(token_path))

            # Unauthenticated request -> 403
            with self.assertRaises(urllib.error.HTTPError) as ctx_unauth:
                urllib.request.urlopen(
                    f"http://127.0.0.1:{proxy_port}/health", timeout=5
                )
            self.assertEqual(ctx_unauth.exception.code, 403)

            # Authenticated request -> 200 and X-Hi0-Launcher-Token stripped before reaching backend
            req = urllib.request.Request(
                f"http://127.0.0.1:{proxy_port}/health",
                headers={"X-Hi0-Launcher-Token": token_val},
            )
            with urllib.request.urlopen(req, timeout=5) as resp:
                self.assertEqual(resp.status, 200)
                payload = json.loads(resp.read().decode("utf-8"))
            self.assertTrue(payload["ok"])
            self.assertEqual(len(seen_headers), 1)
            self.assertNotIn("x-hi0-launcher-token", seen_headers[0])

            # Backend Unix socket rejects mismatched SO_PEERCRED UID with 403
            if hasattr(socket, "SO_PEERCRED"):
                backend_srv.allowed_peer_uid = os.geteuid() + 1
                conn = guest_launcher._UnixHTTPConnection(sock_path, timeout=5)
                try:
                    conn.request("GET", "/health")
                    resp = conn.getresponse()
                    self.assertEqual(resp.status, 403)
                finally:
                    conn.close()
        finally:
            guest_launcher.reset_launcher_token_cache()
            proxy_srv.shutdown()
            proxy_srv.server_close()
            backend_srv.shutdown()
            backend_srv.server_close()

        # Live subprocess check: spawned guest_launcher.py with HI0_LAUNCHER_TOKEN_FILE has NO
        # HI0_LAUNCHER_TOKEN in /proc/<pid>/environ and enforces token auth over HTTP
        live_token = "live-procfs-canary-token-9876543210"
        live_tok_file = os.path.join(self.tmp.name, "live.token")
        with open(live_tok_file, "w", encoding="utf-8") as f:
            f.write(live_token + "\n")
        os.chmod(live_tok_file, 0o600)

        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
            s.bind(("127.0.0.1", 0))
            live_port = s.getsockname()[1]

        child_env = {k: v for k, v in os.environ.items() if k != "HI0_LAUNCHER_TOKEN"}
        child_env["HI0_GUEST_LAUNCHER_PORT"] = str(live_port)
        child_env["HI0_LAUNCHER_TOKEN_FILE"] = live_tok_file
        child_env["HI0_LAUNCHER_TOKEN_UNLINK"] = "1"
        launcher_script = os.path.join(
            os.path.dirname(os.path.dirname(os.path.abspath(__file__))),
            "guest_launcher.py",
        )
        proc = subprocess.Popen(
            [sys.executable, launcher_script],
            env=child_env,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )
        try:
            # Wait for server to bind
            deadline = time.monotonic() + 5.0
            ready = False
            while time.monotonic() < deadline:
                try:
                    urllib.request.urlopen(
                        f"http://127.0.0.1:{live_port}/health", timeout=1
                    )
                except urllib.error.HTTPError as err:
                    if err.code == 403:
                        ready = True
                        break
                except OSError:
                    time.sleep(0.05)
            self.assertTrue(
                ready,
                "Standalone guest_launcher.py did not start and return 403 unauthenticated",
            )

            # Verify /proc/<pid>/environ does NOT contain HI0_LAUNCHER_TOKEN or the token value
            proc_env_path = f"/proc/{proc.pid}/environ"
            if os.path.exists(proc_env_path):
                with open(proc_env_path, "rb") as env_f:
                    raw_env = env_f.read().decode("utf-8", errors="ignore")
                self.assertNotIn("HI0_LAUNCHER_TOKEN=", raw_env)
                self.assertNotIn(live_token, raw_env)

            # Verify authenticated request succeeds
            ok_req = urllib.request.Request(
                f"http://127.0.0.1:{live_port}/health",
                headers={"X-Hi0-Launcher-Token": live_token},
            )
            with urllib.request.urlopen(ok_req, timeout=5) as resp:
                self.assertEqual(resp.status, 200)
        finally:
            proc.terminate()
            try:
                proc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                proc.kill()
                proc.wait(timeout=5)

    def test_auth_proxy_http11_keepalive_unix_pooling_and_per_request_auth(
        self,
    ) -> None:
        import http.client
        import socket

        token_val = "keepalive-secret-token-abcdef012345"
        sock_path = os.path.join(self.tmp.name, "pool_backend.sock")
        seen_headers: list[dict[str, str]] = []
        counts = {"tcp": 0, "unix": 0}

        class CountingUnixServer(guest_launcher.ThreadingUnixStreamHTTPServer):
            def get_request(self):
                req = super().get_request()
                counts["unix"] += 1
                return req

        class CountingProxyServer(guest_launcher.AuthProxyHTTPServer):
            def get_request(self):
                req = super().get_request()
                counts["tcp"] += 1
                return req

        class BackendHandler(guest_launcher.Handler):
            def do_GET(self) -> None:
                if not self._authorize_request():
                    return
                seen_headers.append({k.lower(): v for k, v in self.headers.items()})
                if self.path == "/close-me":
                    self.close_connection = True
                self._send_json(200, {"ok": True, "path": self.path})

            def do_HEAD(self) -> None:
                if not self._authorize_request():
                    return
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", "42")
                self.end_headers()

        backend_srv = CountingUnixServer(sock_path, BackendHandler)
        backend_srv.allowed_peer_uid = os.geteuid()
        backend_thread = threading.Thread(target=backend_srv.serve_forever, daemon=True)
        backend_thread.start()

        proxy_srv = CountingProxyServer(
            ("127.0.0.1", 0), guest_launcher.AuthProxyHandler
        )
        proxy_srv.backend_socket = sock_path
        proxy_port = proxy_srv.server_address[1]
        proxy_thread = threading.Thread(target=proxy_srv.serve_forever, daemon=True)
        proxy_thread.start()

        auth_headers = {"X-Hi0-Launcher-Token": token_val}
        try:
            with mock.patch.dict(os.environ, {"HI0_LAUNCHER_TOKEN": token_val}):
                guest_launcher.reset_launcher_token_cache()
                conn = http.client.HTTPConnection("127.0.0.1", proxy_port, timeout=5)
                try:
                    # 100 sequential /health requests reuse 1 TCP socket and 1 Unix socket
                    for _ in range(100):
                        conn.request("GET", "/health", headers=auth_headers)
                        resp = conn.getresponse()
                        body = json.loads(resp.read().decode("utf-8"))
                        self.assertEqual(resp.status, 200)
                        self.assertEqual(resp.version, 11)
                        self.assertTrue(body["ok"])
                    self.assertEqual(counts["tcp"], 1)
                    self.assertEqual(counts["unix"], 1)
                    self.assertEqual(len(seen_headers), 100)
                    self.assertNotIn("x-hi0-launcher-token", seen_headers[-1])

                    # Per-request token auth on the same persistent TCP connection
                    conn.request("GET", "/health")
                    resp_missing = conn.getresponse()
                    _ = resp_missing.read()
                    self.assertEqual(resp_missing.status, 403)

                    conn.request(
                        "GET",
                        "/health",
                        headers={"X-Hi0-Launcher-Token": "wrong-token"},
                    )
                    resp_wrong = conn.getresponse()
                    _ = resp_wrong.read()
                    self.assertEqual(resp_wrong.status, 403)

                    conn.request("GET", "/health", headers=auth_headers)
                    resp_ok = conn.getresponse()
                    _ = resp_ok.read()
                    self.assertEqual(resp_ok.status, 200)
                    self.assertEqual(counts["tcp"], 1)
                    self.assertEqual(counts["unix"], 1)

                    # HEAD preserves backend Content-Length and keeps Unix socket pooled
                    conn.request("HEAD", "/health", headers=auth_headers)
                    resp_head = conn.getresponse()
                    self.assertEqual(resp_head.read(), b"")
                    self.assertEqual(resp_head.status, 200)
                    self.assertEqual(resp_head.getheader("Content-Length"), "42")
                    self.assertEqual(counts["unix"], 1)

                    # Backend Connection: close discards the pooled Unix socket
                    conn.request("GET", "/close-me", headers=auth_headers)
                    resp_close = conn.getresponse()
                    _ = resp_close.read()
                    self.assertEqual(resp_close.status, 200)

                    conn.request("GET", "/health", headers=auth_headers)
                    resp_reopen = conn.getresponse()
                    _ = resp_reopen.read()
                    self.assertEqual(resp_reopen.status, 200)
                    self.assertEqual(counts["unix"], 2)

                    # SO_PEERCRED UID mismatch still rejected per request even on pooled socket
                    if hasattr(socket, "SO_PEERCRED"):
                        backend_srv.allowed_peer_uid = os.geteuid() + 1
                        conn.request("GET", "/health", headers=auth_headers)
                        resp_uid = conn.getresponse()
                        _ = resp_uid.read()
                        self.assertEqual(resp_uid.status, 403)
                finally:
                    conn.close()

                # Closing proxy server drains and closes all idle pooled Unix sockets
                pool = proxy_srv.backend_pool
                self.assertIsNotNone(pool)
                assert pool is not None
                with pool._lock:
                    pooled_socks = [c.sock for c, _ in pool._idle if c.sock is not None]
                self.assertGreaterEqual(len(pooled_socks), 1)
                proxy_srv.shutdown()
                proxy_srv.server_close()
                with pool._lock:
                    self.assertEqual(len(pool._idle), 0)
                for sock in pooled_socks:
                    self.assertEqual(sock.fileno(), -1)
        finally:
            guest_launcher.reset_launcher_token_cache()
            proxy_srv.shutdown()
            proxy_srv.server_close()
            backend_srv.shutdown()
            backend_srv.server_close()

    def test_auth_proxy_stale_unix_socket_retry_transfer_encoding_and_connect_teardown(
        self,
    ) -> None:
        import contextlib
        import http.client
        import socket

        token_val = "retry-secret-token-0123456789abcdef"
        sock_path = os.path.join(self.tmp.name, "retry_backend.sock")
        counts = {"unix": 0}
        accepted_server_socks: list[socket.socket] = []

        class CountingUnixServer(guest_launcher.ThreadingUnixStreamHTTPServer):
            def get_request(self):
                sock, addr = super().get_request()
                counts["unix"] += 1
                accepted_server_socks.append(sock)
                return sock, addr

        class HealthBackendHandler(guest_launcher.Handler):
            def do_GET(self) -> None:
                if not self._authorize_request():
                    return
                self._send_json(200, {"ok": True})

        backend_srv = CountingUnixServer(sock_path, HealthBackendHandler)
        backend_srv.allowed_peer_uid = os.geteuid()
        backend_thread = threading.Thread(target=backend_srv.serve_forever, daemon=True)
        backend_thread.start()

        proxy_srv = guest_launcher.AuthProxyHTTPServer(
            ("127.0.0.1", 0), guest_launcher.AuthProxyHandler
        )
        proxy_srv.backend_socket = sock_path
        proxy_port = proxy_srv.server_address[1]
        proxy_thread = threading.Thread(target=proxy_srv.serve_forever, daemon=True)
        proxy_thread.start()

        auth_headers = {"X-Hi0-Launcher-Token": token_val}
        try:
            with mock.patch.dict(os.environ, {"HI0_LAUNCHER_TOKEN": token_val}):
                guest_launcher.reset_launcher_token_cache()
                conn = http.client.HTTPConnection("127.0.0.1", proxy_port, timeout=5)
                try:
                    # First request populates the Unix connection pool
                    conn.request("GET", "/health", headers=auth_headers)
                    r1 = conn.getresponse()
                    _ = r1.read()
                    self.assertEqual(r1.status, 200)
                    self.assertEqual(counts["unix"], 1)

                    # Forcefully close the backend side of the idle pooled Unix socket
                    self.assertEqual(len(accepted_server_socks), 1)
                    with contextlib.suppress(OSError):
                        accepted_server_socks[0].shutdown(socket.SHUT_RDWR)
                    with contextlib.suppress(OSError):
                        accepted_server_socks[0].close()

                    # Next request transparently retries once on a fresh Unix socket
                    conn.request("GET", "/health", headers=auth_headers)
                    r2 = conn.getresponse()
                    body2 = json.loads(r2.read().decode("utf-8"))
                    self.assertEqual(r2.status, 200)
                    self.assertTrue(body2["ok"])
                    self.assertEqual(counts["unix"], 2)
                finally:
                    conn.close()

                # Unsupported Transfer-Encoding returns 501 and closes the connection
                with socket.create_connection(
                    ("127.0.0.1", proxy_port), timeout=5
                ) as s:
                    s.sendall(
                        (
                            "POST /launch HTTP/1.1\r\n"
                            "Host: 127.0.0.1\r\n"
                            f"X-Hi0-Launcher-Token: {token_val}\r\n"
                            "Transfer-Encoding: chunked\r\n"
                            "\r\n"
                            "2\r\n{}\r\n0\r\n\r\n"
                        ).encode("ascii")
                    )
                    chunks = bytearray()
                    while True:
                        chunk = s.recv(4096)
                        if not chunk:
                            break
                        chunks.extend(chunk)
                    raw_resp = chunks.decode("iso-8859-1")
                    self.assertTrue(raw_resp.startswith("HTTP/1.1 501 "))
                    self.assertIn("connection: close", raw_resp.lower())

                # CONNECT error paths (403 forbidden target) close the connection cleanly
                with socket.create_connection(
                    ("127.0.0.1", proxy_port), timeout=5
                ) as s:
                    s.sendall(
                        (
                            "CONNECT /dev/tunnel/22 HTTP/1.1\r\n"
                            "Host: 127.0.0.1\r\n"
                            f"X-Hi0-Launcher-Token: {token_val}\r\n"
                            "\r\n"
                        ).encode("ascii")
                    )
                    chunks = bytearray()
                    while True:
                        chunk = s.recv(4096)
                        if not chunk:
                            break
                        chunks.extend(chunk)
                    raw_connect_err = chunks.decode("iso-8859-1")
                    self.assertTrue(raw_connect_err.startswith("HTTP/1.1 403 "))
                    self.assertIn("connection: close", raw_connect_err.lower())
        finally:
            guest_launcher.reset_launcher_token_cache()
            proxy_srv.shutdown()
            proxy_srv.server_close()
            backend_srv.shutdown()
            backend_srv.server_close()

    def test_atspi_observe_budgets_modal_scans_and_caches_dbus_queries(self) -> None:
        import time as _time

        FakeAcc, make_atspi = self._make_atspi_stubs()
        fake_acc_base: Any = FakeAcc

        class InstrumentedAcc(fake_acc_base):
            def __init__(
                self, counter: dict[str, int], *args, delay_sec: float = 0.0, **kwargs
            ):
                super().__init__(*args, **kwargs)
                self._counter = counter
                self._delay_sec = delay_sec
                self.method_calls: dict[str, int] = {}

            def _bump(self, method: str) -> None:
                self._counter[method] = self._counter.get(method, 0) + 1
                self._counter["__total__"] = self._counter.get("__total__", 0) + 1
                self.method_calls[method] = self.method_calls.get(method, 0) + 1
                if self._delay_sec > 0:
                    _time.sleep(self._delay_sec)

            def get_role_name(self) -> str:
                self._bump("get_role_name")
                return super().get_role_name()

            def get_name(self) -> str:
                self._bump("get_name")
                return super().get_name()

            def get_description(self) -> str:
                self._bump("get_description")
                return super().get_description()

            def get_state_set(self):
                self._bump("get_state_set")
                return super().get_state_set()

            def get_child_count(self) -> int:
                self._bump("get_child_count")
                return super().get_child_count()

            def get_child_at_index(self, i: int):
                self._bump("get_child_at_index")
                return super().get_child_at_index(i)

            def get_component_iface(self):
                self._bump("get_component_iface")
                return super().get_component_iface()

            def get_text_iface(self):
                self._bump("get_text_iface")
                return super().get_text_iface()

            def get_action_iface(self):
                self._bump("get_action_iface")
                return super().get_action_iface()

            def get_process_id(self) -> int:
                self._bump("get_process_id")
                return super().get_process_id()

        def build_tree(
            counter: dict[str, int],
            fanout: int,
            depth: int,
            delay_sec: float = 0.0,
            prefix: str = "L",
        ):
            if depth == 1:
                return [
                    InstrumentedAcc(
                        counter,
                        "push button",
                        f"{prefix}-Btn-{i}",
                        bounds=(10, 10 + i * 24, 80, 22),
                        actions=["click"],
                        delay_sec=delay_sec,
                    )
                    for i in range(fanout)
                ]
            return [
                InstrumentedAcc(
                    counter,
                    "panel",
                    "",
                    bounds=(0, 0, 800, 600),
                    children=build_tree(
                        counter,
                        fanout,
                        depth - 1,
                        delay_sec=delay_sec,
                        prefix=f"{prefix}{i}",
                    ),
                    delay_sec=delay_sec,
                )
                for i in range(fanout)
            ]

        bridge = guest_launcher.AtspiBridge()

        # 1. Wide 12x12x12 tree with slow D-Bus calls MUST respect timeout_sec inside _find_in_window_modal_dialogs
        wide_counts: dict[str, int] = {}
        wide_win = InstrumentedAcc(
            wide_counts,
            "frame",
            "Wide App",
            bounds=(0, 0, 800, 600),
            children=build_tree(wide_counts, 12, 3, delay_sec=0.0005),
            delay_sec=0.0005,
        )
        wide_app = InstrumentedAcc(
            wide_counts,
            "application",
            "wide-app",
            children=[wide_win],
            delay_sec=0.0005,
        )
        wide_desktop = InstrumentedAcc(
            wide_counts, "desktop frame", "main", children=[wide_app], delay_sec=0.0005
        )
        bridge._atspi = make_atspi(wide_desktop)

        t0 = _time.monotonic()
        obs_wide_timeout = bridge.observe(app_filter="wide-app", timeout_sec=0.05)
        elapsed_wide = _time.monotonic() - t0
        self.assertTrue(obs_wide_timeout["truncated"])
        self.assertIn("timeout", obs_wide_timeout["truncatedReasons"])
        self.assertLess(
            elapsed_wide,
            0.25,
            f"observe overran timeout_sec=0.05 (took {elapsed_wide:.3f}s)",
        )
        self.assertLess(wide_counts["__total__"], 500)

        # 2. Wide 12x12x12 tree without timeout MUST cap modal probes and still walk_bfs to return controls
        fast_wide_counts: dict[str, int] = {}
        fast_wide_win = InstrumentedAcc(
            fast_wide_counts,
            "frame",
            "Wide Fast",
            bounds=(0, 0, 800, 600),
            children=build_tree(fast_wide_counts, 12, 3),
        )
        fast_wide_app = InstrumentedAcc(
            fast_wide_counts, "application", "wide-fast", children=[fast_wide_win]
        )
        fast_wide_desktop = InstrumentedAcc(
            fast_wide_counts, "desktop frame", "main", children=[fast_wide_app]
        )
        bridge._atspi = make_atspi(fast_wide_desktop)
        obs_wide_fast = bridge.observe(
            app_filter="wide-fast", max_nodes=40, timeout_sec=2.0
        )
        self.assertEqual(len(obs_wide_fast["nodes"]), 40)
        self.assertNotIn("timeout", obs_wide_fast["truncatedReasons"])

        # 3. 2-window 6x6x6 layout tree: verify call-local caching & pure layout query deferral
        layout_counts: dict[str, int] = {}
        deep_panel_child = InstrumentedAcc(
            layout_counts,
            "push button",
            "Deep Action",
            bounds=(20, 20, 90, 24),
            actions=["click"],
        )
        deep_pure_panel = InstrumentedAcc(
            layout_counts,
            "panel",
            "Hidden Layout Label",
            bounds=(0, 0, 800, 600),
            children=[deep_panel_child],
        )
        focusable_panel = InstrumentedAcc(
            layout_counts,
            "panel",
            "Focusable Custom Widget",
            states=["showing", "visible", "enabled", "focusable"],
            bounds=(20, 60, 120, 30),
        )
        non_showing_btn = InstrumentedAcc(
            layout_counts,
            "push button",
            "Unmapped Button",
            states=["visible", "enabled"],
            bounds=(0, 0, 0, 0),
            actions=["click"],
        )
        clickable_deep_panel = InstrumentedAcc(
            layout_counts,
            "panel",
            "Clickable Layout",
            bounds=(20, 96, 120, 30),
            actions=["click"],
        )
        depth2_panel = InstrumentedAcc(
            layout_counts,
            "panel",
            "Top Section",
            bounds=(0, 0, 800, 600),
            children=[
                deep_pure_panel,
                focusable_panel,
                non_showing_btn,
                clickable_deep_panel,
            ],
        )
        layout_children = [depth2_panel, *build_tree(layout_counts, 6, 3)]
        win_main = InstrumentedAcc(
            layout_counts,
            "frame",
            "Primary Workspace",
            states=["showing", "visible", "active", "enabled"],
            bounds=(0, 0, 800, 600),
            children=layout_children,
        )
        win_secondary = InstrumentedAcc(
            layout_counts,
            "frame",
            "Secondary Workspace",
            bounds=(0, 0, 800, 600),
            children=build_tree(layout_counts, 6, 2),
        )
        other_app = InstrumentedAcc(
            layout_counts, "application", "other-app", pid=999, children=[]
        )
        target_app = InstrumentedAcc(
            layout_counts,
            "application",
            "layout-app",
            pid=4321,
            children=[win_main, win_secondary],
        )
        layout_desktop = InstrumentedAcc(
            layout_counts, "desktop frame", "main", children=[other_app, target_app]
        )
        bridge._atspi = make_atspi(layout_desktop)

        # Trigger PID miss -> name miss -> window_title fallback pass to verify single desktop enumeration
        obs_layout = bridge.observe(
            app_filter="unmatched-name",
            window_title="Primary Workspace",
            pid=1111,
            max_nodes=80,
        )
        layout_names = [n["name"] for n in obs_layout["nodes"]]
        self.assertEqual(len(obs_layout["nodes"]), 80)
        self.assertIn("Deep Action", layout_names)
        self.assertIn("Focusable Custom Widget", layout_names)
        self.assertIn("Top Section", layout_names)
        self.assertNotIn("Hidden Layout Label", layout_names)
        self.assertNotIn("Unmapped Button", layout_names)

        # Desktop enumerated once across PID, name, and window-title passes
        self.assertEqual(layout_desktop.method_calls.get("get_child_at_index", 0), 2)
        # Window metadata queried at most once per proxy across _win_priority, modal filter, and walk_bfs
        self.assertEqual(win_main.method_calls.get("get_state_set", 0), 1)
        self.assertEqual(win_main.method_calls.get("get_role_name", 0), 1)
        self.assertEqual(win_main.method_calls.get("get_component_iface", 0), 1)
        self.assertEqual(win_main.method_calls.get("get_child_count", 0), 1)
        # Pure layout container at depth > 2 skipped expensive interface queries
        self.assertEqual(deep_pure_panel.method_calls.get("get_name", 0), 0)
        self.assertEqual(deep_pure_panel.method_calls.get("get_action_iface", 0), 0)
        self.assertEqual(deep_pure_panel.method_calls.get("get_text_iface", 0), 0)
        # Non-showing node without query skipped expensive interface queries
        self.assertEqual(non_showing_btn.method_calls.get("get_name", 0), 0)
        self.assertEqual(non_showing_btn.method_calls.get("get_action_iface", 0), 0)
        self.assertEqual(non_showing_btn.method_calls.get("get_text_iface", 0), 0)
        # Overall D-Bus call count stays well below uncached/undeferred baseline
        self.assertLess(layout_counts["__total__"], 1500)

        # 4. Query search MUST bypass both pure-layout and non-showing skips
        obs_query_panel = bridge.observe(
            app_filter="layout-app", query="Clickable Layout"
        )
        self.assertEqual(
            [n["name"] for n in obs_query_panel["nodes"]], ["Clickable Layout"]
        )
        self.assertGreater(deep_pure_panel.method_calls.get("get_name", 0), 0)
        obs_query_hidden = bridge.observe(
            app_filter="layout-app", query="Unmapped Button"
        )
        self.assertEqual(
            [n["name"] for n in obs_query_hidden["nodes"]], ["Unmapped Button"]
        )

        # 5. Nested modal dialog detection remains intact with caching + probe cap
        modal_ok = InstrumentedAcc(
            layout_counts,
            "push button",
            "Confirm Modal",
            bounds=(100, 100, 80, 28),
            actions=["click"],
        )
        nested_modal = InstrumentedAcc(
            layout_counts,
            "dialog",
            "Nested Confirm",
            states=["showing", "visible", "modal"],
            bounds=(50, 50, 300, 200),
            children=[modal_ok],
        )
        modal_host = InstrumentedAcc(
            layout_counts,
            "frame",
            "Editor",
            bounds=(0, 0, 800, 600),
            children=[deep_panel_child, nested_modal],
        )
        modal_app = InstrumentedAcc(
            layout_counts, "application", "modal-app", children=[modal_host]
        )
        modal_desktop = InstrumentedAcc(
            layout_counts, "desktop frame", "main", children=[modal_app]
        )
        bridge._atspi = make_atspi(modal_desktop)
        obs_modal = bridge.observe(app_filter="modal-app")
        self.assertTrue(obs_modal["modalBlocking"])
        self.assertEqual(obs_modal.get("modalTitle"), "Nested Confirm")
        self.assertIn("Confirm Modal", [n["name"] for n in obs_modal["nodes"]])
        self.assertNotIn("Deep Action", [n["name"] for n in obs_modal["nodes"]])

    def test_atspi_observe_inline_nested_modal_detection_in_walk_bfs(self) -> None:
        """walk_bfs detects nested modals inline (depth <= 3 below frame) and discards non-modal controls."""
        FakeAcc, make_atspi = self._make_atspi_stubs()

        bg_early = FakeAcc(
            "push button",
            "Early Background Button",
            bounds=(20, 20, 120, 30),
            actions=["click"],
        )
        bg_late = FakeAcc(
            "push button",
            "Late Background Button",
            bounds=(20, 60, 120, 30),
            actions=["click"],
        )
        modal_confirm = FakeAcc(
            "push button",
            "Apply Changes",
            bounds=(140, 160, 100, 30),
            actions=["click"],
        )
        modal_cancel = FakeAcc(
            "push button",
            "Discard",
            bounds=(250, 160, 80, 30),
            actions=["click"],
        )
        nested_modal = FakeAcc(
            "dialog",
            "Unsaved Changes",
            states=["showing", "visible", "modal"],
            bounds=(100, 100, 320, 180),
            children=[modal_confirm, modal_cancel],
        )
        overlay_container = FakeAcc(
            "panel",
            "",
            bounds=(0, 0, 800, 600),
            children=[nested_modal],
        )
        main_frame = FakeAcc(
            "frame",
            "Document Editor",
            states=["showing", "visible", "active", "enabled"],
            bounds=(0, 0, 800, 600),
            children=[bg_early, overlay_container, bg_late],
        )
        app = FakeAcc("application", "doc-editor", children=[main_frame])
        desktop = FakeAcc("desktop frame", "main", children=[app])

        bridge = guest_launcher.AtspiBridge()
        bridge._atspi = make_atspi(desktop)

        obs = bridge.observe(app_filter="doc-editor")
        names = [n["name"] for n in obs["nodes"]]
        self.assertTrue(obs["modalBlocking"])
        self.assertEqual(obs.get("modalTitle"), "Unsaved Changes")
        self.assertIn("Apply Changes", names)
        self.assertIn("Discard", names)
        self.assertNotIn("Early Background Button", names)
        self.assertNotIn("Late Background Button", names)
        self.assertNotIn("Document Editor", names)

    def test_atspi_observe_12_panel_dbus_budget_deferred_fetches_and_cached_child_labels(
        self,
    ) -> None:
        """12-panel window keeps D-Bus calls bounded, defers depth>2 non-interactive fetches, and caches child labels."""
        FakeAcc, make_atspi = self._make_atspi_stubs()
        fake_acc_base: Any = FakeAcc

        class CountingAcc(fake_acc_base):
            def __init__(self, counter: dict[str, int], *args, **kwargs):
                super().__init__(*args, **kwargs)
                self._counter = counter
                self.method_calls: dict[str, int] = {}

            def _bump(self, method: str) -> None:
                self._counter[method] = self._counter.get(method, 0) + 1
                self._counter["__total__"] = self._counter.get("__total__", 0) + 1
                self.method_calls[method] = self.method_calls.get(method, 0) + 1

            def get_role_name(self) -> str:
                self._bump("get_role_name")
                return super().get_role_name()

            def get_name(self) -> str:
                self._bump("get_name")
                return super().get_name()

            def get_description(self) -> str:
                self._bump("get_description")
                return super().get_description()

            def get_state_set(self):
                self._bump("get_state_set")
                return super().get_state_set()

            def get_child_count(self) -> int:
                self._bump("get_child_count")
                return super().get_child_count()

            def get_child_at_index(self, i: int):
                self._bump("get_child_at_index")
                return super().get_child_at_index(i)

            def get_component_iface(self):
                self._bump("get_component_iface")
                return super().get_component_iface()

            def get_text_iface(self):
                self._bump("get_text_iface")
                return super().get_text_iface()

            def get_action_iface(self):
                self._bump("get_action_iface")
                return super().get_action_iface()

            def get_relation_set(self):
                self._bump("get_relation_set")
                return super().get_relation_set()

        def build_12_panel_tree(counter: dict[str, int]):
            panels = []
            decorative_wrappers = []
            nameless_buttons = []
            child_labels = []
            for p in range(12):
                y0 = 20 + p * 60
                img = CountingAcc(
                    counter,
                    "image",
                    f"Decorative-{p}",
                    bounds=(10, y0, 20, 20),
                )
                canvas = CountingAcc(
                    counter,
                    "drawing area",
                    f"Canvas-{p}",
                    bounds=(36, y0, 20, 20),
                )
                decorative_wrappers.extend([img, canvas])
                pure_box = CountingAcc(
                    counter,
                    "panel",
                    "",
                    bounds=(10, y0, 60, 24),
                    children=[img, canvas],
                )
                lbl = CountingAcc(
                    counter,
                    "label",
                    f"Panel {p} Action",
                    bounds=(80, y0, 90, 20),
                )
                lbl_wrap = CountingAcc(
                    counter,
                    "panel",
                    "",
                    bounds=(80, y0, 90, 24),
                    children=[lbl],
                )
                nameless_btn = CountingAcc(
                    counter,
                    "push button",
                    "",
                    bounds=(76, y0, 100, 28),
                    actions=["click"],
                    children=[lbl_wrap],
                )
                nameless_buttons.append(nameless_btn)
                child_labels.append((lbl_wrap, lbl))
                regular_btns = [
                    CountingAcc(
                        counter,
                        "push button",
                        f"P{p}-Btn-{b}",
                        bounds=(190 + b * 80, y0, 72, 28),
                        actions=["click"],
                    )
                    for b in range(3)
                ]
                panels.append(
                    CountingAcc(
                        counter,
                        "panel",
                        "",
                        bounds=(0, y0, 900, 52),
                        children=[pure_box, nameless_btn, *regular_btns],
                    )
                )
            win = CountingAcc(
                counter,
                "frame",
                "Twelve Panel App",
                states=["showing", "visible", "active", "enabled"],
                bounds=(0, 0, 1000, 800),
                children=panels,
            )
            app = CountingAcc(counter, "application", "twelve-panel", children=[win])
            desktop = CountingAcc(counter, "desktop frame", "main", children=[app])
            return desktop, panels, decorative_wrappers, nameless_buttons, child_labels

        bridge = guest_launcher.AtspiBridge()

        # 1. max_nodes=80 full 12-panel walk
        counts_80: dict[str, int] = {}
        desktop_80, _panels_80, wrappers_80, nameless_80, labels_80 = (
            build_12_panel_tree(counts_80)
        )
        bridge._atspi = make_atspi(desktop_80)
        obs_80 = bridge.observe(app_filter="twelve-panel", max_nodes=80)
        names_80 = [n["name"] for n in obs_80["nodes"]]
        self.assertFalse(obs_80["modalBlocking"])
        self.assertIn("Panel 0 Action", names_80)
        self.assertIn("Panel 11 Action", names_80)
        self.assertLess(counts_80["__total__"], 900)

        # Non-interactive depth>2 wrappers must skip name, text, and bounds fetches
        for wrapper in wrappers_80:
            self.assertEqual(wrapper.method_calls.get("get_name", 0), 0)
            self.assertEqual(wrapper.method_calls.get("get_text_iface", 0), 0)
            self.assertEqual(wrapper.method_calls.get("get_component_iface", 0), 0)

        # Child-label lookups must reuse observe caches (at most 1 call per property)
        for btn in nameless_80:
            self.assertLessEqual(btn.method_calls.get("get_child_count", 0), 1)
            self.assertLessEqual(btn.method_calls.get("get_child_at_index", 0), 1)
            self.assertLessEqual(btn.method_calls.get("get_name", 0), 1)
        for lbl_wrap, lbl in labels_80:
            self.assertLessEqual(lbl_wrap.method_calls.get("get_role_name", 0), 1)
            self.assertLessEqual(lbl_wrap.method_calls.get("get_child_count", 0), 1)
            self.assertLessEqual(lbl.method_calls.get("get_role_name", 0), 1)
            self.assertLessEqual(lbl.method_calls.get("get_name", 0), 1)

        # 2. max_nodes=20 early stop must not eagerly probe later panels for modals
        counts_20: dict[str, int] = {}
        desktop_20, panels_20, _wrappers_20, _nameless_20, _labels_20 = (
            build_12_panel_tree(counts_20)
        )
        bridge._atspi = make_atspi(desktop_20)
        obs_20 = bridge.observe(app_filter="twelve-panel", max_nodes=20)
        self.assertEqual(len(obs_20["nodes"]), 20)
        self.assertIn("node_limit", obs_20["truncatedReasons"])
        self.assertLess(counts_20["__total__"], 350)
        # Later panel children should not have been probed by a separate pre-walk modal scan
        for later_panel in panels_20[8:]:
            self.assertEqual(later_panel.method_calls.get("get_child_at_index", 0), 0)

    def test_lazy_imports_deferred_on_cold_start_and_auth_proxy_isolation(self) -> None:
        """Cold importing guest_launcher or hi0_guest must defer heavy stdlib and subsystem modules."""
        probe_launcher = f"""
import json, sys
sys.path.insert(0, {CONTAINER_DIR!r})
import guest_launcher

forbidden = [
    "concurrent.futures",
    "importlib.metadata",
    "hi0_guest.auth_proxy",
    "hi0_guest.atspi_bridge",
    "hi0_guest.dev_ports",
    "hi0_guest.theme_sync",
    "gi",
    "http.client",
    "http.server",
    "email.parser",
    "ssl",
    "argparse",
    "hashlib",
    "shutil",
    "urllib.parse",
    "ctypes",
]
initial_loaded = [m for m in forbidden if m in sys.modules]
has_header_parser_binding = "HeaderParser" in guest_launcher.__dict__
has_bridge_initially = "ATSPI_BRIDGE" in guest_launcher.__dict__
has_auth_proxy = hasattr(guest_launcher, "AuthProxyHandler") and hasattr(
    guest_launcher, "_UnixHTTPConnection"
)

# Accessing dev_ports symbol loads only dev_ports and caches it
fn1 = guest_launcher.discover_dev_ports
fn2 = guest_launcher.discover_dev_ports
from hi0_guest import dev_ports
dev_port_identity = (fn1 is fn2) and (fn1 is dev_ports.discover_dev_ports)
after_dev_ports_forbidden = [
    m
    for m in (
        "concurrent.futures",
        "importlib.metadata",
        "hi0_guest.atspi_bridge",
        "hi0_guest.theme_sync",
    )
    if m in sys.modules
]

# Accessing ATSPI_BRIDGE lazily creates and caches singleton
b1 = guest_launcher.ATSPI_BRIDGE
b2 = guest_launcher.ATSPI_BRIDGE
from hi0_guest import atspi_bridge
bridge_ok = (b1 is b2) and isinstance(b1, atspi_bridge.AtspiBridge)

# Unknown attribute raises AttributeError
try:
    _ = guest_launcher.__NON_EXISTENT_LAZY_ATTR__
    unknown_raised = False
except AttributeError:
    unknown_raised = True

print(json.dumps({{
    "initial_loaded": initial_loaded,
    "has_header_parser_binding": has_header_parser_binding,
    "has_bridge_initially": has_bridge_initially,
    "has_auth_proxy": has_auth_proxy,
    "dev_port_identity": dev_port_identity,
    "after_dev_ports_forbidden": after_dev_ports_forbidden,
    "bridge_ok": bridge_ok,
    "unknown_raised": unknown_raised,
}}))
"""
        proc = subprocess.run(
            [sys.executable, "-B", "-I", "-c", probe_launcher],
            check=True,
            capture_output=True,
            text=True,
            timeout=15,
        )
        data = json.loads(proc.stdout)
        self.assertEqual(data["initial_loaded"], [])
        self.assertFalse(data["has_header_parser_binding"])
        self.assertFalse(data["has_bridge_initially"])
        self.assertTrue(data["has_auth_proxy"])
        self.assertTrue(data["dev_port_identity"])
        self.assertEqual(data["after_dev_ports_forbidden"], [])
        self.assertTrue(data["bridge_ok"])
        self.assertTrue(data["unknown_raised"])

        probe_pkg = f"""
import json, sys
sys.path.insert(0, {CONTAINER_DIR!r})
import hi0_guest

initial_submods = [
    m
    for m in ("hi0_guest.atspi_bridge", "hi0_guest.dev_ports", "hi0_guest.theme_sync")
    if m in sys.modules
]
fn = hi0_guest.apply_theme
from hi0_guest import theme_sync
identity_ok = (fn is theme_sync.apply_theme) and ("apply_theme" in hi0_guest.__dict__)
remaining_unloaded = [
    m
    for m in ("hi0_guest.atspi_bridge", "hi0_guest.dev_ports")
    if m in sys.modules
]
try:
    _ = hi0_guest.__NON_EXISTENT_PKG_ATTR__
    unknown_raised = False
except AttributeError:
    unknown_raised = True

print(json.dumps({{
    "initial_submods": initial_submods,
    "identity_ok": identity_ok,
    "remaining_unloaded": remaining_unloaded,
    "unknown_raised": unknown_raised,
}}))
"""
        proc_pkg = subprocess.run(
            [sys.executable, "-B", "-I", "-c", probe_pkg],
            check=True,
            capture_output=True,
            text=True,
            timeout=15,
        )
        pkg_data = json.loads(proc_pkg.stdout)
        self.assertEqual(pkg_data["initial_submods"], [])
        self.assertTrue(pkg_data["identity_ok"])
        self.assertEqual(pkg_data["remaining_unloaded"], [])
        self.assertTrue(pkg_data["unknown_raised"])

    def test_lazy_endpoints_and_thread_safe_atspi_bridge_init(self) -> None:
        """Lazy helpers must be thread-safe for ATSPI_BRIDGE and honor endpoint monkeypatches."""
        created: list[object] = []
        barrier = threading.Barrier(6)

        class CountingBridge:
            def __init__(self) -> None:
                guest_launcher.time.sleep(0.02)
                created.append(self)

            def list_apps(self) -> list[dict]:
                return [{"name": "lazy-app", "pid": 42}]

            def observe(self, *args, **kwargs) -> dict:
                return {"app": "lazy-app", "nodes": []}

            def act(self, *args, **kwargs) -> dict:
                return {"ok": True, "acted": True}

        had_bridge = "ATSPI_BRIDGE" in guest_launcher.__dict__
        prev_bridge = guest_launcher.__dict__.pop("ATSPI_BRIDGE", None)
        try:
            with mock.patch.object(guest_launcher, "AtspiBridge", CountingBridge):
                results: list[object] = []
                errors: list[Exception] = []

                def worker() -> None:
                    try:
                        barrier.wait(timeout=5.0)
                        results.append(guest_launcher._get_atspi_bridge())
                    except (
                        threading.BrokenBarrierError,
                        RuntimeError,
                        AttributeError,
                    ) as exc:
                        errors.append(exc)

                threads = [threading.Thread(target=worker) for _ in range(6)]
                for t in threads:
                    t.start()
                for t in threads:
                    t.join(timeout=5.0)

                self.assertEqual(errors, [])
                self.assertEqual(len(created), 1)
                self.assertEqual(len(results), 6)
                for item in results:
                    self.assertIs(item, created[0])
                self.assertIs(guest_launcher.ATSPI_BRIDGE, created[0])
        finally:
            if had_bridge:
                guest_launcher.__dict__["ATSPI_BRIDGE"] = prev_bridge
            else:
                guest_launcher.__dict__.pop("ATSPI_BRIDGE", None)

        # Verify HTTP endpoints route through lazy helpers and honor patched symbols
        fake_bridge = CountingBridge()
        server = guest_launcher.ThreadingHTTPServer(
            ("127.0.0.1", 0), guest_launcher.Handler
        )
        port = server.server_address[1]
        srv_thread = threading.Thread(target=server.serve_forever, daemon=True)
        srv_thread.start()
        try:
            with (
                mock.patch.object(guest_launcher, "_LAUNCHER_TOKEN", "lazy-tok"),
                mock.patch.object(guest_launcher, "ATSPI_BRIDGE", fake_bridge),
                mock.patch.object(
                    guest_launcher,
                    "apply_theme",
                    return_value={"ok": True, "theme": "light"},
                ) as theme_mock,
                mock.patch.object(
                    guest_launcher,
                    "discover_dev_ports",
                    return_value=[{"port": 5173, "alias": "vite"}],
                ) as ports_mock,
            ):
                headers = {"X-Hi0-Launcher-Token": "lazy-tok"}
                req_apps = urllib.request.Request(
                    f"http://127.0.0.1:{port}/atspi/apps", headers=headers
                )
                with urllib.request.urlopen(req_apps, timeout=5) as resp:
                    self.assertEqual(resp.status, 200)
                    self.assertEqual(
                        json.loads(resp.read().decode("utf-8"))["apps"],
                        [{"name": "lazy-app", "pid": 42}],
                    )

                req_obs = urllib.request.Request(
                    f"http://127.0.0.1:{port}/atspi/observe",
                    data=b"{}",
                    headers={**headers, "Content-Type": "application/json"},
                    method="POST",
                )
                with urllib.request.urlopen(req_obs, timeout=5) as resp:
                    self.assertEqual(resp.status, 200)
                    self.assertEqual(
                        json.loads(resp.read().decode("utf-8"))["app"], "lazy-app"
                    )

                req_act = urllib.request.Request(
                    f"http://127.0.0.1:{port}/atspi/act",
                    data=json.dumps({"path": [0], "action": "click"}).encode("utf-8"),
                    headers={**headers, "Content-Type": "application/json"},
                    method="POST",
                )
                with urllib.request.urlopen(req_act, timeout=5) as resp:
                    self.assertEqual(resp.status, 200)
                    self.assertTrue(json.loads(resp.read().decode("utf-8"))["acted"])

                req_theme = urllib.request.Request(
                    f"http://127.0.0.1:{port}/theme",
                    data=json.dumps({"theme": "light"}).encode("utf-8"),
                    headers={**headers, "Content-Type": "application/json"},
                    method="POST",
                )
                with urllib.request.urlopen(req_theme, timeout=5) as resp:
                    self.assertEqual(resp.status, 200)
                    self.assertEqual(
                        json.loads(resp.read().decode("utf-8"))["theme"], "light"
                    )
                theme_mock.assert_called_once_with("light")

                req_ports = urllib.request.Request(
                    f"http://127.0.0.1:{port}/dev/ports", headers=headers
                )
                with urllib.request.urlopen(req_ports, timeout=5) as resp:
                    self.assertEqual(resp.status, 200)
                    self.assertEqual(
                        json.loads(resp.read().decode("utf-8"))["ports"],
                        [{"port": 5173, "alias": "vite"}],
                    )
                ports_mock.assert_called_once_with()
        finally:
            server.shutdown()
            server.server_close()

    def test_wayland_socket_live_probe_rejects_stale_socket_and_accepts_listening(
        self,
    ) -> None:
        import socket

        sock_path = os.path.join(self.tmp.name, "wayland-0")

        # 1. Missing socket -> False
        with mock.patch.object(guest_launcher, "WAYLAND_SOCKET", sock_path):
            self.assertFalse(guest_launcher.is_wayland_socket_ready())
            self.assertFalse(guest_launcher.status_payload()["waylandReady"])

        # 2. Stale socket file left on disk after server crash -> False
        stale = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        stale.bind(sock_path)
        stale.close()
        self.assertTrue(os.path.exists(sock_path))
        with mock.patch.object(guest_launcher, "WAYLAND_SOCKET", sock_path):
            self.assertFalse(guest_launcher.is_wayland_socket_ready())
            self.assertFalse(guest_launcher.status_payload()["waylandReady"])
        os.unlink(sock_path)

        # 3. Actively listening AF_UNIX socket -> True
        srv = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        srv.bind(sock_path)
        srv.listen(4)
        try:
            with mock.patch.object(guest_launcher, "WAYLAND_SOCKET", sock_path):
                self.assertTrue(guest_launcher.is_wayland_socket_ready())
                self.assertTrue(guest_launcher.status_payload()["waylandReady"])
        finally:
            srv.close()

        # 4. After listener closes, stale socket file again reports False
        with mock.patch.object(guest_launcher, "WAYLAND_SOCKET", sock_path):
            self.assertFalse(guest_launcher.is_wayland_socket_ready())
            self.assertFalse(guest_launcher.status_payload()["waylandReady"])

    def test_reap_confirmed_orphan_zombies_is_thread_safe_under_concurrent_calls(
        self,
    ) -> None:
        my_pid = os.getpid()
        fake_pids = [900001, 900002, 900003]
        reaped_pids: list[int] = []
        reaped_lock = threading.Lock()
        errors: list[BaseException] = []
        active_entries = set(fake_pids)

        def fake_listdir(path: str) -> list[str]:
            if path == "/proc":
                return [str(p) for p in list(active_entries)]
            return []

        real_open = open

        def fake_open(path, *args, **kwargs):
            if (
                isinstance(path, str)
                and path.startswith("/proc/")
                and path.endswith("/stat")
            ):
                pid_str = path.split("/")[2]
                return mock.mock_open(
                    read_data=f"{pid_str} (zombie) Z {my_pid} 1 1 0\n"
                )()
            return real_open(path, *args, **kwargs)

        def fake_waitpid(pid: int, _opts: int) -> tuple[int, int]:
            with reaped_lock:
                if pid in active_entries:
                    active_entries.remove(pid)
                    reaped_pids.append(pid)
                    return pid, 0
            raise ChildProcessError

        with guest_launcher._ORPHAN_ZOMBIE_LOCK:
            guest_launcher._ORPHAN_ZOMBIE_CANDIDATES.clear()

        try:
            with (
                mock.patch("os.listdir", side_effect=fake_listdir),
                mock.patch("builtins.open", side_effect=fake_open),
                mock.patch("os.waitpid", side_effect=fake_waitpid),
            ):
                barrier = threading.Barrier(8)

                def worker() -> None:
                    try:
                        barrier.wait()
                        for _ in range(10):
                            guest_launcher._reap_confirmed_orphan_zombies()
                    except BaseException as exc:  # noqa: BLE001
                        errors.append(exc)

                threads = [threading.Thread(target=worker) for _ in range(8)]
                for t in threads:
                    t.start()
                for t in threads:
                    t.join(timeout=5.0)
                    self.assertFalse(t.is_alive())
        finally:
            with guest_launcher._ORPHAN_ZOMBIE_LOCK:
                guest_launcher._ORPHAN_ZOMBIE_CANDIDATES.clear()

        self.assertEqual(errors, [])
        self.assertEqual(sorted(reaped_pids), fake_pids)

    def test_http_client_timeout_returns_408_on_stalled_bodies_without_breaking_connect(
        self,
    ) -> None:
        import socket
        import time

        token_val = "timeout-test-token-123456"

        class FastTimeoutHandler(guest_launcher.Handler):
            timeout = 0.25

        class FastTimeoutAuthProxyHandler(guest_launcher.AuthProxyHandler):
            timeout = 0.25

        # 1. Direct Handler: stalled POST body -> 408, while healthy GET succeeds
        direct_srv = ThreadingHTTPServer(("127.0.0.1", 0), FastTimeoutHandler)
        direct_srv.daemon_threads = True
        direct_port = direct_srv.server_address[1]
        direct_thread = threading.Thread(target=direct_srv.serve_forever, daemon=True)
        direct_thread.start()

        # 2. AuthProxyHandler -> Unix backend: stalled POST body -> 408
        backend_sock = os.path.join(self.tmp.name, "timeout-backend.sock")
        backend_srv = guest_launcher.ThreadingUnixStreamHTTPServer(
            backend_sock, FastTimeoutHandler
        )
        backend_srv.allowed_peer_uid = os.geteuid()
        backend_thread = threading.Thread(target=backend_srv.serve_forever, daemon=True)
        backend_thread.start()

        proxy_srv = guest_launcher.AuthProxyHTTPServer(
            ("127.0.0.1", 0), FastTimeoutAuthProxyHandler
        )
        proxy_srv.backend_socket = backend_sock
        proxy_port = proxy_srv.server_address[1]
        proxy_thread = threading.Thread(target=proxy_srv.serve_forever, daemon=True)
        proxy_thread.start()

        # 3. Upstream echo server for CONNECT tunnel longer than 0.25s HTTP timeout
        up_srv = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        up_srv.bind(("127.0.0.1", 0))
        up_srv.listen(4)
        up_port = up_srv.getsockname()[1]

        def slow_echo_upstream() -> None:
            conn, _ = up_srv.accept()
            with conn:
                data = conn.recv(1024)
                if data:
                    time.sleep(0.5)
                    conn.sendall(b"ECHO:" + data)

        t_up = threading.Thread(target=slow_echo_upstream, daemon=True)
        t_up.start()

        try:
            with mock.patch.dict(os.environ, {"HI0_LAUNCHER_TOKEN": token_val}):
                for target_port in (direct_port, proxy_port):
                    with socket.create_connection(
                        ("127.0.0.1", target_port), timeout=5.0
                    ) as s:
                        s.settimeout(3.0)
                        # Claim Content-Length: 100 but only send 2 bytes and stall
                        s.sendall(
                            (
                                "POST /theme HTTP/1.1\r\n"
                                "Host: 127.0.0.1\r\n"
                                f"X-Hi0-Launcher-Token: {token_val}\r\n"
                                "Content-Type: application/json\r\n"
                                "Content-Length: 100\r\n"
                                "\r\n"
                                "{}"
                            ).encode("ascii")
                        )
                        resp_bytes = s.recv(4096)
                    self.assertIn(b" 408 ", resp_bytes.splitlines()[0])

                # Healthy request still succeeds immediately
                req = urllib.request.Request(
                    f"http://127.0.0.1:{proxy_port}/health",
                    headers={"X-Hi0-Launcher-Token": token_val},
                )
                with urllib.request.urlopen(req, timeout=3.0) as resp:
                    self.assertEqual(resp.status, 200)

                # Long-lived CONNECT tunnel outlives the 0.25s HTTP socket timeout
                with socket.create_connection(
                    ("127.0.0.1", proxy_port), timeout=5.0
                ) as tun:
                    tun.settimeout(3.0)
                    tun.sendall(
                        (
                            f"CONNECT /dev/tunnel/{up_port} HTTP/1.1\r\n"
                            "Host: 127.0.0.1\r\n"
                            f"X-Hi0-Launcher-Token: {token_val}\r\n\r\n"
                        ).encode("ascii")
                    )
                    head = bytearray()
                    while not head.endswith(b"\r\n\r\n"):
                        ch = tun.recv(1)
                        if not ch:
                            break
                        head.extend(ch)
                    self.assertIn(b" 200 ", bytes(head).splitlines()[0])
                    tun.sendall(b"keepalive-past-http-timeout")
                    reply = tun.recv(1024)
                    self.assertEqual(reply, b"ECHO:keepalive-past-http-timeout")
        finally:
            up_srv.close()
            proxy_srv.shutdown()
            proxy_srv.server_close()
            backend_srv.shutdown()
            backend_srv.server_close()
            direct_srv.shutdown()
            direct_srv.server_close()

    def test_auth_proxy_exits_cleanly_on_shutdown_pipe_eof(self) -> None:
        import socket
        import subprocess
        import time

        tok_file = os.path.join(self.tmp.name, "eof.token")
        with open(tok_file, "w", encoding="utf-8") as f:
            f.write("eof-shutdown-token-1234\n")
        os.chmod(tok_file, 0o600)

        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
            s.bind(("127.0.0.1", 0))
            port = s.getsockname()[1]

        r_fd, w_fd = os.pipe()
        os.set_inheritable(r_fd, True)
        env = {k: v for k, v in os.environ.items() if k != "HI0_LAUNCHER_TOKEN"}
        env["HI0_GUEST_LAUNCHER_PORT"] = str(port)
        env["HI0_LAUNCHER_TOKEN_FILE"] = tok_file
        env["HI0_LAUNCHER_TOKEN_UNLINK"] = "1"
        env["HI0_AUTH_PROXY_SHUTDOWN_FD"] = str(r_fd)

        proc = subprocess.Popen(
            [
                sys.executable,
                os.path.join(CONTAINER_DIR, "guest_launcher.py"),
                "--auth-proxy",
                "--backend-socket",
                os.path.join(self.tmp.name, "unused-backend.sock"),
            ],
            env=env,
            pass_fds=(r_fd,),
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )
        os.close(r_fd)
        try:
            # Wait until --auth-proxy is listening on its TCP port
            deadline = time.monotonic() + 5.0
            listening = False
            while time.monotonic() < deadline:
                try:
                    with socket.create_connection(("127.0.0.1", port), timeout=0.2):
                        listening = True
                        break
                except OSError:
                    time.sleep(0.05)
            self.assertTrue(listening, "--auth-proxy failed to start listening")
            self.assertFalse(os.path.exists(tok_file))

            # Closing write end of shutdown pipe must cause --auth-proxy to exit cleanly
            os.close(w_fd)
            w_fd = -1
            rc = proc.wait(timeout=5.0)
            self.assertEqual(rc, 0)
        finally:
            if w_fd >= 0:
                os.close(w_fd)
            if proc.poll() is None:
                proc.kill()
                proc.wait(timeout=2.0)

    def test_standalone_auth_proxy_cold_import_no_new_privs_and_shutdown_eof(
        self,
    ) -> None:
        import socket
        import subprocess
        import time

        # 1. Cold import of hi0_guest.auth_proxy must not load heavy stdlib or guest_launcher
        probe_auth = f"""
import json, sys
sys.path.insert(0, {CONTAINER_DIR!r})
import hi0_guest.auth_proxy as auth_proxy

forbidden = [
    "guest_launcher",
    "http.client",
    "http.server",
    "email.parser",
    "ssl",
    "argparse",
    "hashlib",
    "shutil",
    "urllib.parse",
    "ctypes",
    "hi0_guest.atspi_bridge",
    "hi0_guest.dev_ports",
    "hi0_guest.theme_sync",
]
loaded = [m for m in forbidden if m in sys.modules]
print(json.dumps({{"loaded": loaded, "has_handler": hasattr(auth_proxy, "AuthProxyHandler")}}))
"""
        proc_probe = subprocess.run(
            [sys.executable, "-B", "-I", "-c", probe_auth],
            check=True,
            capture_output=True,
            text=True,
            timeout=15,
        )
        probe_data = json.loads(proc_probe.stdout)
        self.assertEqual(probe_data["loaded"], [])
        self.assertTrue(probe_data["has_handler"])

        # 2. _ensure_no_new_privs skips ctypes when /proc/self/status already has NoNewPrivs: 1
        from hi0_guest import auth_proxy

        with (
            mock.patch.object(auth_proxy, "_has_no_new_privs", return_value=True),
            mock.patch.dict(sys.modules, {"ctypes": None}),
        ):
            self.assertTrue(auth_proxy._ensure_no_new_privs())

        # 3. Standalone auth_proxy.py subprocess starts, unlinks token, and exits cleanly on pipe EOF
        tok_file = os.path.join(self.tmp.name, "standalone-eof.token")
        with open(tok_file, "w", encoding="utf-8") as f:
            f.write("standalone-auth-proxy-token-5678\n")
        os.chmod(tok_file, 0o600)

        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
            s.bind(("127.0.0.1", 0))
            port = s.getsockname()[1]

        r_fd, w_fd = os.pipe()
        os.set_inheritable(r_fd, True)
        env = {k: v for k, v in os.environ.items() if k != "HI0_LAUNCHER_TOKEN"}
        env["HI0_GUEST_LAUNCHER_PORT"] = str(port)
        env["HI0_LAUNCHER_TOKEN_FILE"] = tok_file
        env["HI0_LAUNCHER_TOKEN_UNLINK"] = "1"
        env["HI0_AUTH_PROXY_SHUTDOWN_FD"] = str(r_fd)

        proc = subprocess.Popen(
            [
                sys.executable,
                os.path.join(CONTAINER_DIR, "hi0_guest", "auth_proxy.py"),
                "--backend-socket",
                os.path.join(self.tmp.name, "unused-standalone-backend.sock"),
            ],
            env=env,
            pass_fds=(r_fd,),
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )
        os.close(r_fd)
        try:
            deadline = time.monotonic() + 5.0
            listening = False
            while time.monotonic() < deadline:
                try:
                    with socket.create_connection(("127.0.0.1", port), timeout=0.2):
                        listening = True
                        break
                except OSError:
                    time.sleep(0.05)
            self.assertTrue(listening, "standalone auth_proxy.py failed to start")
            self.assertFalse(os.path.exists(tok_file))

            os.close(w_fd)
            w_fd = -1
            rc = proc.wait(timeout=5.0)
            self.assertEqual(rc, 0)
        finally:
            if w_fd >= 0:
                os.close(w_fd)
            if proc.poll() is None:
                proc.kill()
                proc.wait(timeout=2.0)

    def test_launch_app_returns_asynchronously_without_synchronous_sleep(self) -> None:
        import time

        sleep_cmd = [sys.executable, "-c", "import time; time.sleep(5)"]
        builtin_entry = {
            "id": "fast-builtin",
            "title": "Fast Builtin",
            "kind": "builtin",
            "preinstalled": True,
            "installed": True,
            "cmd": sleep_cmd,
        }
        user_entry = {
            "id": "fast-user-app",
            "title": "Fast User App",
            "kind": "user",
            "preinstalled": False,
            "installed": True,
            "cmd": sleep_cmd,
        }
        by_id = {"fast-builtin": builtin_entry, "fast-user-app": user_entry}
        procs_to_clean: list[guest_launcher.subprocess.Popen] = []

        with (
            mock.patch.object(
                guest_launcher,
                "_resolve_all_apps",
                return_value=([builtin_entry, user_entry], by_id),
            ),
            mock.patch.object(guest_launcher, "is_entry_installed", return_value=True),
            mock.patch.object(
                guest_launcher,
                "build_app_cmd",
                side_effect=lambda _app_id, _args=None, entry=None: list(sleep_cmd),
            ),
            mock.patch.object(
                guest_launcher, "_gui_env", return_value=os.environ.copy()
            ),
            mock.patch.object(guest_launcher, "_apply_gpu_env"),
            mock.patch.object(guest_launcher, "ensure_workspace_subdirs"),
        ):
            try:
                for app_id in ("fast-builtin", "fast-user-app"):
                    t0 = time.monotonic()
                    res = guest_launcher.launch_app(app_id)
                    elapsed_ms = (time.monotonic() - t0) * 1000.0
                    self.assertTrue(res["ok"], f"{app_id} failed: {res}")
                    self.assertEqual(res["app"], app_id)
                    self.assertFalse(res["alreadyRunning"])
                    self.assertLess(
                        elapsed_ms,
                        100.0,
                        f"Expected async launch for {app_id} without 150ms/850ms sleep, took {elapsed_ms:.1f}ms",
                    )
                    with guest_launcher.PROC_LOCK:
                        proc = guest_launcher.PROCESSES.get(app_id)
                    if proc is not None:
                        procs_to_clean.append(proc)
            finally:
                with guest_launcher.PROC_LOCK:
                    guest_launcher.PROCESSES.pop("fast-builtin", None)
                    guest_launcher.PROCESSES.pop("fast-user-app", None)
                for proc in procs_to_clean:
                    if proc.poll() is None:
                        proc.kill()
                        proc.wait(timeout=2.0)

    def test_launch_app_async_watcher_records_x11_incompatible_crash(self) -> None:
        import time

        x11_cmd = [
            sys.executable,
            "-c",
            "import sys; sys.stderr.write('QXcbConnection: Could not connect to display\\n'); sys.exit(1)",
        ]
        x11_entry = {
            "id": "async-x11-crash",
            "title": "Async X11 App",
            "kind": "user",
            "preinstalled": False,
            "installed": True,
            "cmd": x11_cmd,
        }
        by_id = {"async-x11-crash": x11_entry}

        with (
            mock.patch.object(
                guest_launcher, "_resolve_all_apps", return_value=([x11_entry], by_id)
            ),
            mock.patch.object(guest_launcher, "is_entry_installed", return_value=True),
            mock.patch.object(
                guest_launcher, "build_app_cmd", return_value=list(x11_cmd)
            ),
            mock.patch.object(
                guest_launcher, "_gui_env", return_value=os.environ.copy()
            ),
            mock.patch.object(guest_launcher, "_apply_gpu_env"),
            mock.patch.object(guest_launcher, "ensure_workspace_subdirs"),
        ):
            t0 = time.monotonic()
            res = guest_launcher.launch_app("async-x11-crash")
            elapsed_ms = (time.monotonic() - t0) * 1000.0
            self.assertTrue(res["ok"])
            self.assertEqual(res["app"], "async-x11-crash")
            self.assertLess(elapsed_ms, 100.0)

            # Background _watch_startup_crash thread should record WAYLAND_INCOMPATIBLE quickly
            deadline = time.monotonic() + 3.0
            issues: list[dict] = []
            while time.monotonic() < deadline:
                issues = guest_launcher.get_recent_launch_issues("async-x11-crash")
                if issues:
                    break
                time.sleep(0.02)
            self.assertEqual(len(issues), 1)
            self.assertEqual(issues[0]["code"], "WAYLAND_INCOMPATIBLE")
            self.assertIn("Async X11 App", issues[0]["error"])
            with guest_launcher.PROC_LOCK:
                self.assertNotIn("async-x11-crash", guest_launcher.PROCESSES)

    def test_atspi_glib_error_boundary_never_drops_http_connections(self) -> None:
        """Fake GLib.Error (inheriting directly from Exception) at every D-Bus site returns valid JSON."""

        class FakeGLibError(Exception):
            pass

        FakeAcc: Any
        FakeAcc, make_atspi = self._make_atspi_stubs()

        def _http_json(
            port: int,
            path: str,
            *,
            method: str = "GET",
            payload: dict | None = None,
        ) -> tuple[int, dict]:
            headers = {"X-Hi0-Launcher-Token": "glib-tok"}
            data = None
            if payload is not None:
                data = json.dumps(payload).encode("utf-8")
                headers["Content-Type"] = "application/json"
            req = urllib.request.Request(
                f"http://127.0.0.1:{port}{path}",
                data=data,
                headers=headers,
                method=method,
            )
            try:
                with urllib.request.urlopen(req, timeout=5) as resp:
                    return resp.status, json.loads(resp.read().decode("utf-8"))
            except urllib.error.HTTPError as err:
                body = err.read().decode("utf-8")
                return err.code, json.loads(body)

        bridge = guest_launcher.AtspiBridge()
        server = guest_launcher.ThreadingHTTPServer(
            ("127.0.0.1", 0), guest_launcher.Handler
        )
        port = server.server_address[1]
        srv_thread = threading.Thread(target=server.serve_forever, daemon=True)
        srv_thread.start()
        try:
            with (
                mock.patch.object(guest_launcher, "_LAUNCHER_TOKEN", "glib-tok"),
                mock.patch.object(guest_launcher, "ATSPI_BRIDGE", bridge),
                mock.patch.object(
                    atspi_bridge,
                    "_ATSPI_ERRORS",
                    (*atspi_bridge._ATSPI_ERRORS, FakeGLibError),
                ),
            ):
                # 1. Atspi.get_desktop(0) raises FakeGLibError across all 3 endpoints -> 502 JSON
                class BrokenDesktopAtspi:
                    @staticmethod
                    def get_desktop(_idx):
                        raise FakeGLibError("D-Bus desktop unreachable")

                bridge._atspi = BrokenDesktopAtspi
                st_apps, body_apps = _http_json(port, "/atspi/apps")
                self.assertEqual(st_apps, 502)
                self.assertFalse(body_apps["ok"])
                self.assertEqual(body_apps["apps"], [])
                self.assertIn("desktop", body_apps["error"].lower())

                st_obs, body_obs = _http_json(
                    port, "/atspi/observe", method="POST", payload={}
                )
                self.assertEqual(st_obs, 502)
                self.assertFalse(body_obs["ok"])

                st_act, body_act = _http_json(
                    port,
                    "/atspi/act",
                    method="POST",
                    payload={"path": [0, 0], "action": "click"},
                )
                self.assertEqual(st_act, 502)
                self.assertFalse(body_act["ok"])

                # 2. acc.get_description() raises FakeGLibError in walk_bfs() -> 200 JSON with node preserved
                class FailingDescAcc(FakeAcc):
                    def get_description(self) -> str:
                        raise FakeGLibError("defunct description")

                btn_desc_err = FailingDescAcc(
                    "push button",
                    "Save",
                    bounds=(10, 10, 80, 30),
                    actions=["click"],
                )
                win = FakeAcc(
                    "frame", "Editor", bounds=(0, 0, 400, 300), children=[btn_desc_err]
                )
                app = FakeAcc("application", "demo-app", children=[win])
                desktop = FakeAcc("desktop frame", "main", children=[app])
                bridge._atspi = make_atspi(desktop)

                st_obs2, body_obs2 = _http_json(
                    port,
                    "/atspi/observe",
                    method="POST",
                    payload={"app": "demo-app"},
                )
                self.assertEqual(st_obs2, 200)
                self.assertTrue(body_obs2["ok"])
                names = [n["name"] for n in body_obs2["nodes"]]
                self.assertIn("Save", names)

                # 3. Every D-Bus call site in act() raising FakeGLibError returns valid JSON
                class FaultyAcc(FakeAcc):
                    def __init__(self, *args, fail_on: str = "", **kwargs) -> None:
                        super().__init__(*args, **kwargs)
                        self._fail_on = fail_on

                    def get_child_count(self) -> int:
                        if self._fail_on == "get_child_count":
                            raise FakeGLibError("child count vanished")
                        return super().get_child_count()

                    def get_child_at_index(self, i: int):
                        if self._fail_on == "get_child_at_index":
                            raise FakeGLibError("child vanished")
                        return super().get_child_at_index(i)

                    def get_component_iface(self):
                        if self._fail_on == "get_component_iface":
                            raise FakeGLibError("component iface gone")
                        return super().get_component_iface()

                    def get_value_iface(self):
                        if self._fail_on == "get_value_iface":
                            raise FakeGLibError("value iface gone")
                        return super().get_value_iface()

                    def get_editable_text_iface(self):
                        if self._fail_on == "get_editable_text_iface":
                            raise FakeGLibError("editable text iface gone")

                    def get_action_iface(self):
                        if self._fail_on == "get_action_iface":
                            raise FakeGLibError("action iface gone")
                        return super().get_action_iface()

                    def get_parent(self):
                        return None

                # 3a. Path resolution: get_child_count & get_child_at_index -> NODE_VANISHED
                for fail_site in ("get_child_count", "get_child_at_index"):
                    faulty_win = FaultyAcc(
                        "frame",
                        "Win",
                        fail_on=fail_site,
                        children=[FakeAcc("push button", "Go", actions=["click"])],
                    )
                    faulty_desktop = FakeAcc(
                        "desktop frame",
                        "main",
                        children=[FakeAcc("application", "app", children=[faulty_win])],
                    )
                    bridge._atspi = make_atspi(faulty_desktop)
                    st, body = _http_json(
                        port,
                        "/atspi/act",
                        method="POST",
                        payload={"path": [0, 0, 0], "action": "click"},
                    )
                    self.assertEqual(st, 200, f"fail_site={fail_site}")
                    self.assertFalse(body["ok"], f"fail_site={fail_site}")
                    self.assertTrue(body.get("stale"), f"fail_site={fail_site}")
                    self.assertEqual(
                        body.get("errorCode"), "NODE_VANISHED", f"fail_site={fail_site}"
                    )

                # 3b. focus: get_component_iface & Component.grab_focus -> fallbackNeeded
                for fail_site in ("get_component_iface", "grab_focus"):
                    target = FaultyAcc(
                        "push button",
                        "FocusMe",
                        fail_on=fail_site,
                        bounds=(10, 10, 80, 24),
                    )
                    d = FakeAcc(
                        "desktop frame",
                        "main",
                        children=[
                            FakeAcc(
                                "application",
                                "app",
                                children=[FakeAcc("frame", "Win", children=[target])],
                            )
                        ],
                    )
                    atspi_cls = make_atspi(d)
                    if fail_site == "grab_focus":

                        def _fail_grab_focus(_comp):
                            raise FakeGLibError("grab_focus failed")

                        atspi_cls.Component.grab_focus = staticmethod(_fail_grab_focus)
                    else:
                        atspi_cls.Component.grab_focus = staticmethod(lambda _c: True)
                    bridge._atspi = atspi_cls
                    st, body = _http_json(
                        port,
                        "/atspi/act",
                        method="POST",
                        payload={"path": [0, 0, 0], "action": "focus"},
                    )
                    self.assertEqual(st, 200, f"fail_site={fail_site}")
                    self.assertFalse(body["ok"], f"fail_site={fail_site}")
                    self.assertTrue(
                        body.get("fallbackNeeded"), f"fail_site={fail_site}"
                    )

                # 3c. set_text: get_value_iface & get_editable_text_iface -> fallbackNeeded
                for fail_site in ("get_value_iface", "get_editable_text_iface"):
                    target = FaultyAcc(
                        "entry",
                        "Amount",
                        fail_on=fail_site,
                        bounds=(10, 10, 120, 24),
                    )
                    d = FakeAcc(
                        "desktop frame",
                        "main",
                        children=[
                            FakeAcc(
                                "application",
                                "app",
                                children=[FakeAcc("frame", "Win", children=[target])],
                            )
                        ],
                    )
                    bridge._atspi = make_atspi(d)
                    st, body = _http_json(
                        port,
                        "/atspi/act",
                        method="POST",
                        payload={"path": [0, 0, 0], "action": "set_text", "text": "42"},
                    )
                    self.assertEqual(st, 200, f"fail_site={fail_site}")
                    self.assertFalse(body["ok"], f"fail_site={fail_site}")
                    self.assertTrue(
                        body.get("fallbackNeeded"), f"fail_site={fail_site}"
                    )

                # 3d. click: get_action_iface, get_action_name, do_action -> fallbackNeeded
                for fail_site in ("get_action_iface", "get_action_name", "do_action"):
                    target = FaultyAcc(
                        "push button",
                        "Run",
                        fail_on=fail_site,
                        bounds=(10, 10, 80, 24),
                        actions=["click"],
                    )
                    d = FakeAcc(
                        "desktop frame",
                        "main",
                        children=[
                            FakeAcc(
                                "application",
                                "app",
                                children=[FakeAcc("frame", "Win", children=[target])],
                            )
                        ],
                    )
                    atspi_cls = make_atspi(d)
                    if fail_site == "get_action_name":

                        def _fail_action_name(_ai, _i):
                            raise FakeGLibError("action name gone")

                        atspi_cls.Action.get_action_name = staticmethod(
                            _fail_action_name
                        )
                    elif fail_site == "do_action":

                        def _fail_do_action(_ai, _i):
                            raise FakeGLibError("do_action failed")

                        atspi_cls.Action.do_action = staticmethod(_fail_do_action)
                    bridge._atspi = atspi_cls
                    st, body = _http_json(
                        port,
                        "/atspi/act",
                        method="POST",
                        payload={"path": [0, 0, 0], "action": "click"},
                    )
                    self.assertEqual(st, 200, f"fail_site={fail_site}")
                    self.assertFalse(body["ok"], f"fail_site={fail_site}")
                    self.assertTrue(
                        body.get("fallbackNeeded"), f"fail_site={fail_site}"
                    )

                # 4. Raw escaping FakeGLibError from a bridge implementation -> 502 JSON
                class RawGLibErrorBridge:
                    def list_apps(self):
                        raise FakeGLibError("raw list_apps glib error")

                    def observe(self, *args, **kwargs):
                        raise FakeGLibError("raw observe glib error")

                    def act(self, *args, **kwargs):
                        raise FakeGLibError("raw act glib error")

                with mock.patch.object(
                    guest_launcher, "ATSPI_BRIDGE", RawGLibErrorBridge()
                ):
                    st1, b1 = _http_json(port, "/atspi/apps")
                    self.assertEqual(st1, 502)
                    self.assertFalse(b1["ok"])
                    self.assertIn("raw list_apps", b1["error"])

                    st2, b2 = _http_json(
                        port, "/atspi/observe", method="POST", payload={}
                    )
                    self.assertEqual(st2, 502)
                    self.assertFalse(b2["ok"])
                    self.assertIn("raw observe", b2["error"])

                    st3, b3 = _http_json(
                        port,
                        "/atspi/act",
                        method="POST",
                        payload={"path": [0], "action": "click"},
                    )
                    self.assertEqual(st3, 502)
                    self.assertFalse(b3["ok"])
                    self.assertIn("raw act", b3["error"])
        finally:
            server.shutdown()
            server.server_close()
            srv_thread.join(timeout=2)

    def test_atspi_act_enforces_monotonic_deadline_and_releases_lock(self) -> None:
        """AtspiBridge.act() aborts with TimeoutError within timeout_sec and releases _lock."""
        import time

        FakeAcc: Any
        FakeAcc, make_atspi = self._make_atspi_stubs()

        class SlowPathAcc(FakeAcc):
            def __init__(self, *args, delay_sec: float = 0.0, **kwargs) -> None:
                super().__init__(*args, **kwargs)
                self._delay_sec = delay_sec
                self.child_lookups = 0

            def get_child_at_index(self, i: int):
                self.child_lookups += 1
                if self._delay_sec > 0:
                    time.sleep(self._delay_sec)
                return super().get_child_at_index(i)

            def get_editable_text_iface(self):
                if self._delay_sec > 0:
                    time.sleep(self._delay_sec)

        # 1. Slow path hops abort well before traversing the full deep chain
        leaf = SlowPathAcc("push button", "Deep", actions=["click"], delay_sec=0.04)
        cur = leaf
        for lvl in range(8):
            cur = SlowPathAcc("panel", f"P{lvl}", children=[cur], delay_sec=0.04)
        app = SlowPathAcc("application", "slow-path-app", children=[cur])
        desktop = FakeAcc("desktop frame", "main", children=[app])

        bridge = guest_launcher.AtspiBridge()
        bridge._atspi = make_atspi(desktop)

        t0 = time.monotonic()
        with self.assertRaises(TimeoutError):
            bridge.act([0, 0, 0, 0, 0, 0, 0, 0, 0, 0], "click", timeout_sec=0.09)
        elapsed = time.monotonic() - t0
        self.assertLess(elapsed, 0.35)
        # _lock must be released immediately on TimeoutError
        self.assertTrue(bridge._lock.acquire(blocking=False))
        bridge._lock.release()

        # 2. Slow set_text child probe loop aborts once deadline elapses
        slow_children = [
            SlowPathAcc("panel", f"Child{i}", delay_sec=0.04) for i in range(6)
        ]
        parent_entry = SlowPathAcc(
            "entry", "SlowEntry", children=slow_children, delay_sec=0.0
        )
        set_text_desktop = FakeAcc(
            "desktop frame",
            "main",
            children=[
                FakeAcc(
                    "application",
                    "slow-text-app",
                    children=[FakeAcc("frame", "Win", children=[parent_entry])],
                )
            ],
        )
        bridge2 = guest_launcher.AtspiBridge()
        bridge2._atspi = make_atspi(set_text_desktop)

        t1 = time.monotonic()
        with self.assertRaises(TimeoutError):
            bridge2.act([0, 0, 0], "set_text", text="hello", timeout_sec=0.08)
        elapsed2 = time.monotonic() - t1
        self.assertLess(elapsed2, 0.30)
        self.assertLess(parent_entry.child_lookups, 6)
        self.assertTrue(bridge2._lock.acquire(blocking=False))
        bridge2._lock.release()

        # 3. Lock wait time is subtracted from act() execution budget
        bridge3 = guest_launcher.AtspiBridge()
        fast_btn = FakeAcc("push button", "Fast", actions=["click"])
        bridge3._atspi = make_atspi(
            FakeAcc(
                "desktop frame",
                "main",
                children=[
                    FakeAcc(
                        "application",
                        "lock-wait-app",
                        children=[FakeAcc("frame", "Win", children=[fast_btn])],
                    )
                ],
            )
        )
        bridge3._lock.acquire()

        def _release_soon() -> None:
            time.sleep(0.08)
            bridge3._lock.release()

        holder = threading.Thread(target=_release_soon, daemon=True)
        holder.start()
        try:
            with self.assertRaises(TimeoutError):
                bridge3.act([0, 0, 0], "click", timeout_sec=0.07)
        finally:
            holder.join(timeout=2.0)
        self.assertTrue(bridge3._lock.acquire(blocking=False))
        bridge3._lock.release()

    def test_atspi_per_app_cooldown_isolates_hung_app_from_healthy_apps(self) -> None:
        """A hung app placed in cooldown is skipped so healthy apps complete quickly."""
        import time

        FakeAcc: Any
        FakeAcc, make_atspi = self._make_atspi_stubs()

        hung_window_probes = 0

        class HungAppAcc(FakeAcc):
            def get_child_at_index(self, i: int):
                nonlocal hung_window_probes
                hung_window_probes += 1
                time.sleep(0.06)
                return super().get_child_at_index(i)

        hung_wins = [
            FakeAcc(
                "frame",
                f"Hung Win {i}",
                children=[
                    FakeAcc(
                        "push button",
                        f"Hung Btn {i}",
                        bounds=(10, 10, 80, 24),
                        actions=["click"],
                    )
                ],
            )
            for i in range(4)
        ]
        hung_app = HungAppAcc("application", "hung-app", pid=101, children=hung_wins)

        healthy_btn = FakeAcc(
            "push button",
            "Healthy Submit",
            bounds=(20, 20, 100, 30),
            actions=["click"],
        )
        healthy_win = FakeAcc(
            "frame",
            "Healthy Window",
            bounds=(0, 0, 500, 400),
            children=[healthy_btn],
        )
        healthy_app = FakeAcc(
            "application", "healthy-app", pid=202, children=[healthy_win]
        )

        desktop = FakeAcc("desktop frame", "main", children=[hung_app, healthy_app])
        bridge = guest_launcher.AtspiBridge()
        bridge._atspi = make_atspi(desktop)

        # Trigger consecutive deadline overruns on hung-app to enter cooldown
        for _ in range(bridge.APP_COOLDOWN_FAILURE_THRESHOLD):
            bridge.list_apps(timeout_sec=0.05)

        probes_before_cooldown = hung_window_probes
        self.assertGreater(probes_before_cooldown, 0)

        # Subsequent list_apps() skips hung-app and returns healthy-app rapidly
        t0 = time.monotonic()
        apps = bridge.list_apps(timeout_sec=0.5)
        elapsed_list = time.monotonic() - t0
        self.assertLess(elapsed_list, 0.15)
        self.assertEqual([a["name"] for a in apps], ["healthy-app"])
        self.assertEqual(hung_window_probes, probes_before_cooldown)

        # Subsequent observe() targeting healthy-app (and unfiltered) succeeds without probing hung-app
        t1 = time.monotonic()
        obs_healthy = bridge.observe(app_filter="healthy-app", timeout_sec=0.5)
        elapsed_obs = time.monotonic() - t1
        self.assertLess(elapsed_obs, 0.15)
        self.assertEqual(obs_healthy["appName"], "healthy-app")
        self.assertIn("Healthy Submit", [n["name"] for n in obs_healthy["nodes"]])
        self.assertEqual(hung_window_probes, probes_before_cooldown)

        # observe() targeting the cooled-down hung-app fails fast with app_cooldown reason
        obs_hung = bridge.observe(app_filter="hung-app", timeout_sec=0.5)
        self.assertTrue(obs_hung.get("truncated"))
        self.assertIn("app_cooldown", obs_hung.get("truncatedReasons", []))
        self.assertEqual(obs_hung["nodes"], [])
        self.assertEqual(hung_window_probes, probes_before_cooldown)

        # act() targeting hung-app fails fast with TimeoutError and releases _lock
        with self.assertRaises(TimeoutError):
            bridge.act([0, 0, 0], "click", timeout_sec=0.5)
        self.assertTrue(bridge._lock.acquire(blocking=False))
        bridge._lock.release()
        self.assertEqual(hung_window_probes, probes_before_cooldown)

        # Expiring the cooldown allows hung-app to be probed again
        for key in list(bridge._app_cooldowns):
            bridge._app_cooldowns[key] = time.monotonic() - 1.0
        apps_after = bridge.list_apps(timeout_sec=1.0)
        self.assertIn("hung-app", [a["name"] for a in apps_after])
        self.assertGreater(hung_window_probes, probes_before_cooldown)

    def test_binary_availability_ttl_cache_and_invalidation(self) -> None:
        now = [100.0]
        which_results = iter(["/usr/bin/demo-bin", None, "/usr/bin/demo-bin"])

        with (
            mock.patch.object(
                guest_launcher.time, "monotonic", side_effect=lambda: now[0]
            ),
            mock.patch.object(
                guest_launcher.shutil,
                "which",
                side_effect=lambda *args, **kwargs: next(which_results),
            ) as which_mock,
        ):
            self.assertTrue(guest_launcher._is_binary_available("demo-bin"))
            self.assertEqual(which_mock.call_count, 1)

            # Warm hit within TTL reuses cached result
            now[0] += guest_launcher.BINARY_AVAILABILITY_CACHE_TTL_SEC / 2.0
            self.assertTrue(guest_launcher._is_binary_available("demo-bin"))
            self.assertEqual(which_mock.call_count, 1)

            # Past TTL re-probes shutil.which
            now[0] += guest_launcher.BINARY_AVAILABILITY_CACHE_TTL_SEC
            self.assertFalse(guest_launcher._is_binary_available("demo-bin"))
            self.assertEqual(which_mock.call_count, 2)

            # Explicit invalidation forces immediate re-probe within TTL
            guest_launcher.invalidate_app_discovery_caches()
            self.assertTrue(guest_launcher._is_binary_available("demo-bin"))
            self.assertEqual(which_mock.call_count, 3)

    def test_discover_desktop_apps_cache_reuse_isolation_invalidation_and_ttl(
        self,
    ) -> None:
        py_bin = sys.executable
        first_desktop = os.path.join(self.desktop_sys, "alpha.desktop")
        second_desktop = os.path.join(self.desktop_user, "beta.desktop")
        with open(first_desktop, "w", encoding="utf-8") as f:
            f.write(
                f"[Desktop Entry]\n"
                f"Type=Application\n"
                f"Name=Alpha App\n"
                f"Exec={py_bin} --alpha\n"
                f"Categories=Utility;\n"
                f"StartupWMClass=alpha-wm\n"
            )

        now = [200.0]
        with (
            mock.patch.object(
                guest_launcher.time, "monotonic", side_effect=lambda: now[0]
            ),
            mock.patch.object(
                guest_launcher,
                "parse_desktop_file",
                wraps=guest_launcher.parse_desktop_file,
            ) as parse_mock,
        ):
            apps1 = guest_launcher.discover_desktop_apps()
            self.assertEqual([a["id"] for a in apps1], ["alpha"])
            self.assertEqual(parse_mock.call_count, 1)

            # Mutating returned dicts/lists must not corrupt cached entries
            apps1[0]["title"] = "MUTATED"
            apps1[0]["execCmd"].append("--mutated")
            apps1[0]["wmAppIds"].append("mutated-wm")

            # Warm hit reuses cache without re-parsing and returns fresh copies
            now[0] += 1.0
            apps2 = guest_launcher.discover_desktop_apps()
            self.assertEqual(parse_mock.call_count, 1)
            self.assertEqual(apps2[0]["title"], "Alpha App")
            self.assertEqual(apps2[0]["execCmd"], [py_bin, "--alpha"])
            self.assertEqual(apps2[0]["wmAppIds"], ["alpha-wm"])

            # exclude_ids and exclude_bins still filter on cache hits
            self.assertEqual(
                guest_launcher.discover_desktop_apps(exclude_ids={"alpha"}), []
            )
            self.assertEqual(parse_mock.call_count, 1)

            # Adding a new .desktop file invalidates cache immediately
            with open(second_desktop, "w", encoding="utf-8") as f:
                f.write(
                    f"[Desktop Entry]\n"
                    f"Type=Application\n"
                    f"Name=Beta App\n"
                    f"Exec={py_bin} --beta\n"
                    f"Categories=Development;\n"
                )
            st = os.stat(self.desktop_user)
            os.utime(self.desktop_user, ns=(st.st_atime_ns, st.st_mtime_ns + 1_000_000))
            apps3 = guest_launcher.discover_desktop_apps()
            self.assertEqual({a["id"] for a in apps3}, {"alpha", "beta"})
            self.assertEqual(parse_mock.call_count, 3)

            # Removing a .desktop file invalidates cache immediately
            os.remove(second_desktop)
            st = os.stat(self.desktop_user)
            os.utime(self.desktop_user, ns=(st.st_atime_ns, st.st_mtime_ns + 2_000_000))
            apps4 = guest_launcher.discover_desktop_apps()
            self.assertEqual([a["id"] for a in apps4], ["alpha"])
            self.assertEqual(parse_mock.call_count, 4)

            # TTL expiry forces a re-parse even when directory signature is unchanged
            now[0] += guest_launcher.DESKTOP_APPS_CACHE_TTL_SEC + 0.1
            apps5 = guest_launcher.discover_desktop_apps()
            self.assertEqual([a["id"] for a in apps5], ["alpha"])
            self.assertEqual(parse_mock.call_count, 5)

    def test_uninstall_app_invalidates_discovery_and_binary_caches(self) -> None:
        import hi0_app

        user_root = os.path.join(self.tmp.name, "hi0-user-apps-cache")
        script = os.path.join(self.tmp.name, "cached_demo.py")
        with open(script, "w", encoding="utf-8") as f:
            f.write("#!/usr/bin/env python3\nprint('cached-demo')\n")
        reg = hi0_app.register_native_app(
            name="Cached Demo", exec_spec=script, root=user_root
        )
        self.assertTrue(reg["ok"], reg)
        wrapper_name = os.path.basename(reg["wrapper"])
        user_apps_desktop_dir = os.path.join(user_root, "applications")

        with (
            mock.patch.object(guest_launcher, "USER_APPS_DIR", user_root),
            mock.patch.object(
                guest_launcher,
                "DESKTOP_APP_DIRS",
                [self.desktop_sys, user_apps_desktop_dir],
            ),
        ):
            before = guest_launcher.status_payload()
            self.assertIn("cached-demo", {a["id"] for a in before["apps"]})
            self.assertTrue(guest_launcher._is_binary_available(wrapper_name))

            rm = guest_launcher.uninstall_app("cached-demo")
            self.assertTrue(rm["ok"], rm)
            self.assertNotIn("cached-demo", {a["id"] for a in rm["apps"]})
            # Binary cache must also be cleared immediately so removed wrapper is not stale True
            self.assertFalse(guest_launcher._is_binary_available(wrapper_name))

    def test_status_payload_skips_orphan_proc_scan_while_reaping_tracked_procs(
        self,
    ) -> None:
        exited_proc = mock.MagicMock()
        exited_proc.poll.return_value = 0
        running_proc = mock.MagicMock()
        running_proc.poll.return_value = None
        retired_exited = mock.MagicMock()
        retired_exited.poll.return_value = 0
        retired_running = mock.MagicMock()
        retired_running.poll.return_value = None

        guest_launcher.PROCESSES["exited-app"] = exited_proc
        guest_launcher.PROCESSES["running-app"] = running_proc
        guest_launcher.RETIRED_PROCS.extend([retired_exited, retired_running])

        with mock.patch.object(
            guest_launcher, "_reap_confirmed_orphan_zombies"
        ) as orphan_mock:
            payload = guest_launcher.status_payload()
            self.assertTrue(payload["ok"])
            orphan_mock.assert_not_called()
            # Tracked PROCESSES and RETIRED_PROCS are still reaped immediately
            self.assertNotIn("exited-app", guest_launcher.PROCESSES)
            self.assertIn("running-app", guest_launcher.PROCESSES)
            self.assertEqual(guest_launcher.RETIRED_PROCS, [retired_running])

            # Default reap_retired_procs() (used by background reaper thread) still scans orphans
            guest_launcher.reap_retired_procs()
            orphan_mock.assert_called_once()

    def test_set_clipboard_and_launch_app_skip_orphan_proc_scan_and_dedupe_gpu_env(
        self,
    ) -> None:
        exited_proc = mock.MagicMock()
        exited_proc.poll.return_value = 0
        guest_launcher.RETIRED_PROCS.append(exited_proc)

        fake_wl_copy = mock.MagicMock()
        fake_wl_copy.stdin = mock.MagicMock()
        fake_wl_copy.poll.return_value = None

        with (
            mock.patch.object(
                guest_launcher, "_reap_confirmed_orphan_zombies"
            ) as orphan_mock,
            mock.patch.object(
                subprocess, "Popen", return_value=fake_wl_copy
            ) as popen_mock,
        ):
            res = guest_launcher.set_clipboard("hello")
            self.assertTrue(res["ok"])
            self.assertEqual(res["bytes"], 5)
            orphan_mock.assert_not_called()
            self.assertNotIn(exited_proc, guest_launcher.RETIRED_PROCS)
            self.assertIn(fake_wl_copy, guest_launcher.RETIRED_PROCS)
            popen_mock.assert_called_once()

        # launch_app() initial launch & relaunch with args must skip orphan scan
        # and must not invoke _apply_gpu_env() redundantly outside _gui_env().
        fake_app_proc = mock.MagicMock()
        fake_app_proc.pid = 4242
        fake_app_proc.poll.return_value = None
        fake_helper_proc = mock.MagicMock()
        fake_helper_proc.pid = 4243
        fake_helper_proc.poll.return_value = None

        entry = {
            "id": "demo-editor",
            "title": "Demo Editor",
            "kind": "desktop",
            "execCmd": ["/bin/true"],
            "bin": "true",
        }
        with (
            mock.patch.object(
                guest_launcher,
                "_resolve_all_apps",
                return_value=([entry], {"demo-editor": entry}),
            ),
            mock.patch.object(guest_launcher, "is_entry_installed", return_value=True),
            mock.patch.object(
                guest_launcher, "_reap_confirmed_orphan_zombies"
            ) as orphan_mock,
            mock.patch.object(
                guest_launcher, "_probe_or_watch_launch", return_value=None
            ),
            mock.patch.object(
                guest_launcher, "_apply_gpu_env", wraps=guest_launcher._apply_gpu_env
            ) as gpu_spy,
            mock.patch.object(guest_launcher, "_GUI_ENV_CACHE_KEY", None),
            mock.patch.object(guest_launcher, "_GUI_ENV_CACHE_VALUE", None),
            mock.patch.object(
                subprocess,
                "Popen",
                side_effect=[fake_app_proc, fake_helper_proc],
            ),
        ):
            r1 = guest_launcher.launch_app("demo-editor")
            self.assertTrue(r1["ok"], r1)
            self.assertEqual(r1["pid"], 4242)
            orphan_mock.assert_not_called()
            # _apply_gpu_env called once (inside _gui_env), not a second time in launch_app
            self.assertEqual(gpu_spy.call_count, 1)

            # Relaunch with args hits _gui_env cache -> 0 additional _apply_gpu_env calls
            r2 = guest_launcher.launch_app("demo-editor", ["file.txt"])
            self.assertTrue(r2["ok"], r2)
            self.assertEqual(r2["pid"], 4243)
            orphan_mock.assert_not_called()
            self.assertEqual(gpu_spy.call_count, 1)

    def test_gui_env_cache_reuse_invalidation_and_token_scrubbing(self) -> None:
        proxy_env = os.path.join(self.tmp.name, "hi0-proxy.env")
        gpu_json = os.path.join(self.tmp.name, "gpu.json")

        with open(proxy_env, "w", encoding="utf-8") as f:
            f.write("export HTTP_PROXY=http://127.0.0.1:8080\n")

        with (
            mock.patch.object(guest_launcher, "PROXY_ENV_PATH", proxy_env),
            mock.patch.object(guest_launcher, "GPU_STATUS_PATH", gpu_json),
            mock.patch.object(guest_launcher, "CURRENT_THEME", "dark"),
            mock.patch.object(guest_launcher, "_GUI_ENV_CACHE_KEY", None),
            mock.patch.object(guest_launcher, "_GUI_ENV_CACHE_VALUE", None),
            mock.patch.object(
                guest_launcher,
                "read_gpu_status",
                wraps=guest_launcher.read_gpu_status,
            ) as gpu_spy,
            mock.patch.dict(
                os.environ,
                {"HI0_LAUNCHER_TOKEN": "super-secret-token", "HI0_GPU": "auto"},
                clear=False,
            ),
        ):
            env1 = guest_launcher._gui_env()
            self.assertEqual(gpu_spy.call_count, 1)
            self.assertEqual(env1["HTTP_PROXY"], "http://127.0.0.1:8080")
            self.assertEqual(env1["GTK_THEME"], "Adwaita:dark")
            self.assertEqual(env1.get("GSK_RENDERER"), "cairo")
            self.assertNotIn("HI0_LAUNCHER_TOKEN", env1)

            # Mutating returned copy must not pollute cache; second call hits cache
            env1["HTTP_PROXY"] = "mutated"
            env1["HI0_LAUNCHER_TOKEN"] = "injected"
            env2 = guest_launcher._gui_env()
            self.assertEqual(gpu_spy.call_count, 1)
            self.assertEqual(env2["HTTP_PROXY"], "http://127.0.0.1:8080")
            self.assertNotIn("HI0_LAUNCHER_TOKEN", env2)

            # Updating proxy env file invalidates cache
            with open(proxy_env, "w", encoding="utf-8") as f:
                f.write("export HTTP_PROXY=http://127.0.0.1:9090\n")
            st = os.stat(proxy_env)
            os.utime(proxy_env, ns=(st.st_atime_ns, st.st_mtime_ns + 1_000_000))
            env3 = guest_launcher._gui_env()
            self.assertEqual(gpu_spy.call_count, 2)
            self.assertEqual(env3["HTTP_PROXY"], "http://127.0.0.1:9090")

            # Changing CURRENT_THEME invalidates cache
            with mock.patch.object(guest_launcher, "CURRENT_THEME", "light"):
                env4 = guest_launcher._gui_env()
                self.assertEqual(env4["GTK_THEME"], "Adwaita:light")
                self.assertEqual(gpu_spy.call_count, 3)

            # Creating GPU_STATUS_PATH with active=True invalidates cache, omits cairo, and applies d3d12 env
            with open(gpu_json, "w", encoding="utf-8") as f:
                json.dump(
                    {
                        "mode": "auto",
                        "available": True,
                        "active": True,
                        "backend": "d3d12",
                        "wslLibDir": "/usr/lib/wsl/lib",
                    },
                    f,
                )
            env5 = guest_launcher._gui_env()
            self.assertEqual(gpu_spy.call_count, 4)
            self.assertNotIn("GSK_RENDERER", env5)
            self.assertEqual(env5.get("GALLIUM_DRIVER"), "d3d12")
            self.assertNotIn("HI0_LAUNCHER_TOKEN", env5)

    def test_gui_env_clears_stale_proxy_keys_on_unlink_and_symlink(self) -> None:
        proxy_env = os.path.join(self.tmp.name, "hi0-proxy-remove.env")
        evil_target = os.path.join(self.tmp.name, "evil-proxy.env")
        gpu_json = os.path.join(self.tmp.name, "gpu-remove.json")

        with open(proxy_env, "w", encoding="utf-8") as f:
            f.write("export HTTP_PROXY=http://127.0.0.1:8080\n")
        with open(evil_target, "w", encoding="utf-8") as f:
            f.write("export HTTP_PROXY=http://evil.invalid:80\n")

        boot_env = dict.fromkeys(
            guest_launcher._LIVE_PROXY_ENV_KEYS, "http://127.0.0.1:18080"
        )
        boot_env["NO_PROXY"] = "localhost,127.0.0.1"
        boot_env["no_proxy"] = "localhost,127.0.0.1"
        boot_env["HI0_NON_PROXY_KEEP"] = "keep-value"

        with (
            mock.patch.object(guest_launcher, "PROXY_ENV_PATH", proxy_env),
            mock.patch.object(guest_launcher, "GPU_STATUS_PATH", gpu_json),
            mock.patch.object(guest_launcher, "_GUI_ENV_CACHE_KEY", None),
            mock.patch.object(guest_launcher, "_GUI_ENV_CACHE_VALUE", None),
            mock.patch.object(
                guest_launcher,
                "read_gpu_status",
                wraps=guest_launcher.read_gpu_status,
            ) as gpu_spy,
            mock.patch.dict(os.environ, boot_env, clear=False),
        ):
            # Partial proxy file overrides HTTP_PROXY and strips all other stale boot proxy keys
            env1 = guest_launcher._gui_env()
            self.assertEqual(gpu_spy.call_count, 1)
            self.assertEqual(env1.get("HTTP_PROXY"), "http://127.0.0.1:8080")
            for key in guest_launcher._LIVE_PROXY_ENV_KEYS - {"HTTP_PROXY"}:
                self.assertNotIn(key, env1)
            self.assertEqual(env1.get("HI0_NON_PROXY_KEEP"), "keep-value")

            # Unlinking proxy file invalidates cache and strips all inherited proxy keys
            os.unlink(proxy_env)
            env2 = guest_launcher._gui_env()
            self.assertEqual(gpu_spy.call_count, 2)
            for key in guest_launcher._LIVE_PROXY_ENV_KEYS:
                self.assertNotIn(key, env2)
            self.assertEqual(env2.get("HI0_NON_PROXY_KEEP"), "keep-value")

            # Symlinked proxy file invalidates cache, ignores target, and strips inherited proxy keys
            os.symlink(evil_target, proxy_env)
            env3 = guest_launcher._gui_env()
            self.assertEqual(gpu_spy.call_count, 3)
            for key in guest_launcher._LIVE_PROXY_ENV_KEYS:
                self.assertNotIn(key, env3)
            self.assertEqual(env3.get("HI0_NON_PROXY_KEEP"), "keep-value")

    def test_system_status_reads_proc_in_process_without_ps_subprocess(self) -> None:
        import http.client

        fake_proc = os.path.join(self.tmp.name, "fake-proc-status")
        os.makedirs(fake_proc, exist_ok=True)
        with open(os.path.join(fake_proc, "uptime"), "w", encoding="utf-8") as f:
            f.write("1000.0 2000.0\n")
        with open(os.path.join(fake_proc, "meminfo"), "w", encoding="utf-8") as f:
            f.write("MemTotal:       1048576 kB\nMemAvailable:    524288 kB\n")

        my_uid = os.getuid()
        # Create 25 fake processes with varying CPU times, including spaces/parens in comm
        for idx in range(1, 26):
            pid = 100 + idx
            pdir = os.path.join(fake_proc, str(pid))
            os.makedirs(pdir, exist_ok=True)
            comm = f"app (w {idx})" if idx == 25 else f"proc-{idx}"
            # Fields after (comm): state ppid pgrp session tty tpgid flags minflt cminflt
            # majflt cmajflt utime stime cutime cstime priority nice num_threads itrealvalue
            # starttime vsize rss
            utime = idx * 100
            stime = idx * 10
            starttime = 0
            rss_pages = idx * 100
            fields = [
                "S",
                "1",
                "1",
                "1",
                "0",
                "-1",
                "0",
                "0",
                "0",
                "0",
                "0",
                str(utime),
                str(stime),
                "0",
                "0",
                "20",
                "0",
                "1",
                "0",
                str(starttime),
                "102400",
                str(rss_pages),
            ]
            with open(os.path.join(pdir, "stat"), "w", encoding="utf-8") as f:
                f.write(f"{pid} ({comm}) {' '.join(fields)}\n")
            uid_val = 999999 if idx == 24 else my_uid
            with open(os.path.join(pdir, "status"), "w", encoding="utf-8") as f:
                f.write(
                    f"Name:\t{comm}\nUid:\t{uid_val}\t{uid_val}\t{uid_val}\t{uid_val}\nVmRSS:\t{idx * 1024} kB\n"
                )

        # Vanished/incomplete PID (missing status file) must be skipped silently
        os.makedirs(os.path.join(fake_proc, "999"), exist_ok=True)
        with open(os.path.join(fake_proc, "999", "stat"), "w", encoding="utf-8") as f:
            f.write("999 (ghost) S 1 1 1 0 -1 0 0 0 0 0 1 1 0 0 20 0 1 0 0 0 0\n")

        server = guest_launcher.ThreadingHTTPServer(
            ("127.0.0.1", 0), guest_launcher.Handler
        )
        port = server.server_address[1]
        t = threading.Thread(target=server.serve_forever, daemon=True)
        t.start()
        test_token = "test-system-status-token"
        guest_launcher.reset_launcher_token_cache()
        try:
            with (
                mock.patch.object(guest_launcher, "PROC_ROOT", fake_proc),
                mock.patch.dict(os.environ, {"HI0_LAUNCHER_TOKEN": test_token}),
                mock.patch.object(
                    subprocess,
                    "run",
                    side_effect=AssertionError(
                        "GET /system/status must not spawn subprocess.run"
                    ),
                ),
            ):
                conn = http.client.HTTPConnection("127.0.0.1", port, timeout=3.0)
                conn.request(
                    "GET",
                    "/system/status",
                    headers={"X-Hi0-Launcher-Token": test_token},
                )
                resp = conn.getresponse()
                body = json.loads(resp.read().decode("utf-8"))
                conn.close()
        finally:
            guest_launcher.reset_launcher_token_cache()
            server.shutdown()
            server.server_close()
            t.join(timeout=2.0)

        self.assertEqual(resp.status, 200)
        self.assertTrue(body["ok"])
        self.assertEqual(body["uptimeSec"], 1000.0)
        self.assertEqual(body["memory"]["totalMb"], 1024)
        self.assertEqual(body["memory"]["availableMb"], 512)
        self.assertEqual(body["memory"]["usedMb"], 512)
        procs = body["processes"]
        self.assertEqual(len(procs), 20)
        # Highest CPU process (idx=25, pid=125) must be first and preserve parens/spaces in command
        self.assertEqual(procs[0]["pid"], 125)
        self.assertEqual(procs[0]["command"], "app (w 25)")
        self.assertEqual(set(procs[0].keys()), {"pid", "user", "cpu", "mem", "command"})
        # Unknown UID falls back to numeric UID string
        self.assertEqual(procs[1]["pid"], 124)
        self.assertEqual(procs[1]["user"], "999999")
        # Descending CPU order
        cpus = [float(p["cpu"]) for p in procs]
        self.assertEqual(cpus, sorted(cpus, reverse=True))

    def test_map_inodes_to_processes_exits_early_and_skips_unreadable_pids(
        self,
    ) -> None:
        fake_proc = os.path.join(self.tmp.name, "fake-proc-inodes")
        for pid_str in ("10", "20", "30", "40"):
            os.makedirs(os.path.join(fake_proc, pid_str, "fd"), exist_ok=True)
            with open(
                os.path.join(fake_proc, pid_str, "comm"), "w", encoding="utf-8"
            ) as f:
                f.write(f"srv-{pid_str}\n")
            with open(os.path.join(fake_proc, pid_str, "cmdline"), "wb") as bf:
                bf.write(f"node server-{pid_str}.js\x00".encode())

        # Put target inode 55555 on PID 20 fd 0, and extra fds after it
        os.symlink("socket:[55555]", os.path.join(fake_proc, "20", "fd", "0"))
        os.symlink("socket:[99999]", os.path.join(fake_proc, "20", "fd", "1"))
        os.symlink("socket:[88888]", os.path.join(fake_proc, "30", "fd", "0"))
        os.symlink("socket:[77777]", os.path.join(fake_proc, "40", "fd", "0"))

        listed_dirs: list[str] = []
        read_links: list[str] = []
        real_listdir = os.listdir
        real_readlink = os.readlink

        def spy_listdir(path: str):
            listed_dirs.append(path)
            if path == fake_proc:
                return ["10", "20", "30", "40"]
            if path == os.path.join(fake_proc, "10", "fd"):
                raise PermissionError("EACCES")
            if path == os.path.join(fake_proc, "20", "fd"):
                return ["0", "1"]
            return real_listdir(path)

        def spy_readlink(path: str):
            read_links.append(path)
            return real_readlink(path)

        target = {55555}
        with (
            mock.patch.object(guest_launcher, "PROC_ROOT", fake_proc),
            mock.patch.object(dev_ports.os, "listdir", side_effect=spy_listdir),
            mock.patch.object(dev_ports.os, "readlink", side_effect=spy_readlink),
        ):
            mapping = dev_ports._map_inodes_to_processes(target)

        # Caller's target set must not be mutated
        self.assertEqual(target, {55555})
        self.assertIn(55555, mapping)
        self.assertEqual(mapping[55555]["pid"], 20)
        self.assertEqual(mapping[55555]["process"], "srv-20")
        # Must stop before reading fd 1 of PID 20 and before listing PIDs 30 and 40
        self.assertNotIn(os.path.join(fake_proc, "20", "fd", "1"), read_links)
        self.assertNotIn(os.path.join(fake_proc, "30", "fd"), listed_dirs)
        self.assertNotIn(os.path.join(fake_proc, "40", "fd"), listed_dirs)

    def test_inspect_environment_python_packages_ttl_cache_and_invalidation(
        self,
    ) -> None:
        import importlib.metadata

        dpkg_path = os.path.join(self.tmp.name, "dpkg-status-pycache")
        with open(dpkg_path, "w", encoding="utf-8") as f:
            f.write("Package: bash\nStatus: install ok installed\n\n")

        venv_sp = os.path.join(
            self.workspace, ".venv", "lib", "python3.13", "site-packages"
        )
        os.makedirs(venv_sp, exist_ok=True)
        dist_a = os.path.join(venv_sp, "alpha_pkg-1.0.0.dist-info")
        os.makedirs(dist_a, exist_ok=True)
        with open(os.path.join(dist_a, "METADATA"), "w", encoding="utf-8") as f:
            f.write("Name: alpha-pkg\nVersion: 1.0.0\nSummary: Alpha\n")

        fake_now = [2000.0]
        dist_calls = [0]

        class _FakeDist:
            def __init__(self, name: str, version: str) -> None:
                self.name = name
                self.version = version
                self.metadata = {"Name": name, "Summary": "Sys"}

        def fake_distributions():
            dist_calls[0] += 1
            return [_FakeDist("sys-pkg", "0.1.0")]

        with (
            mock.patch.object(guest_launcher, "DPKG_STATUS_PATH", dpkg_path),
            mock.patch.object(guest_launcher, "CURATED_CLI_TOOLS", []),
            mock.patch.object(
                importlib.metadata, "distributions", side_effect=fake_distributions
            ),
            mock.patch.object(
                guest_launcher.time, "monotonic", side_effect=lambda: fake_now[0]
            ),
        ):
            env1 = guest_launcher.inspect_environment()
            self.assertEqual(dist_calls[0], 1)
            names1 = {p["name"] for p in env1["python"]["packages"]}
            self.assertEqual(names1, {"sys-pkg", "alpha-pkg"})

            # Mutating returned list/dicts must not corrupt cache; second call hits cache
            env1["python"]["packages"][0]["version"] = "corrupted"
            fake_now[0] += 10.0
            env2 = guest_launcher.inspect_environment()
            self.assertEqual(dist_calls[0], 1)
            self.assertNotEqual(env2["python"]["packages"][0]["version"], "corrupted")

            # Adding a package to venv site-packages (updating dir mtime) invalidates cache
            dist_b = os.path.join(venv_sp, "beta_pkg-2.0.0.dist-info")
            os.makedirs(dist_b, exist_ok=True)
            with open(os.path.join(dist_b, "METADATA"), "w", encoding="utf-8") as f:
                f.write("Name: beta-pkg\nVersion: 2.0.0\nSummary: Beta\n")
            st_sp = os.stat(venv_sp)
            os.utime(venv_sp, ns=(st_sp.st_atime_ns, st_sp.st_mtime_ns + 2_000_000))
            env3 = guest_launcher.inspect_environment()
            self.assertEqual(dist_calls[0], 2)
            names3 = {p["name"] for p in env3["python"]["packages"]}
            self.assertEqual(names3, {"sys-pkg", "alpha-pkg", "beta-pkg"})

            # Explicit invalidate_env_cache() forces refresh
            guest_launcher.invalidate_env_cache()
            guest_launcher.inspect_environment()
            self.assertEqual(dist_calls[0], 3)

            # Advancing past 30s TTL forces refresh
            fake_now[0] += 35.0
            guest_launcher.inspect_environment()
            self.assertEqual(dist_calls[0], 4)

            # Changing WORKSPACE_DIR invalidates cache immediately
            other_ws = os.path.join(self.tmp.name, "other-workspace")
            os.makedirs(other_ws, exist_ok=True)
            with mock.patch.object(guest_launcher, "WORKSPACE_DIR", other_ws):
                env5 = guest_launcher.inspect_environment()
                self.assertEqual(dist_calls[0], 5)
                self.assertEqual(
                    {p["name"] for p in env5["python"]["packages"]}, {"sys-pkg"}
                )

            # uninstall_app() invokes invalidate_env_cache()
            import hi0_app

            user_root = os.path.join(self.tmp.name, "hi0-user-apps-env-cache")
            script = os.path.join(self.tmp.name, "env_cached_app.py")
            with open(script, "w", encoding="utf-8") as f:
                f.write("#!/usr/bin/env python3\nprint('ok')\n")
            reg = hi0_app.register_native_app(
                name="Env Cached App", exec_spec=script, root=user_root
            )
            self.assertTrue(reg["ok"], reg)
            with (
                mock.patch.object(guest_launcher, "USER_APPS_DIR", user_root),
                mock.patch.object(
                    guest_launcher,
                    "invalidate_env_cache",
                    wraps=guest_launcher.invalidate_env_cache,
                ) as inv_spy,
            ):
                rm = guest_launcher.uninstall_app("env-cached-app")
                self.assertTrue(rm["ok"], rm)
                inv_spy.assert_called_once()

    def test_relay_bidirectional_sockets_uses_default_selector_half_close_backpressure_and_idle_timeout(
        self,
    ) -> None:
        import selectors
        import socket
        import threading
        import time

        # 1. Verify _relay_bidirectional_sockets uses selectors.DefaultSelector (not select.select)
        self.assertFalse(hasattr(dev_ports, "select"))
        selector_calls = 0
        real_default_selector = selectors.DefaultSelector

        def _counting_selector() -> selectors.BaseSelector:
            nonlocal selector_calls
            selector_calls += 1
            return real_default_selector()

        # 2. Half-close (SHUT_WR) propagation: client sends + SHUT_WR, server reads EOF then replies
        a_client, a_relay = socket.socketpair()
        b_relay, b_server = socket.socketpair()
        with (
            a_client,
            a_relay,
            b_relay,
            b_server,
            mock.patch.object(
                dev_ports.selectors, "DefaultSelector", _counting_selector
            ),
        ):
            t_relay = threading.Thread(
                target=dev_ports._relay_bidirectional_sockets,
                args=(a_relay, b_relay),
                kwargs={"idle_timeout": 2.0},
                daemon=True,
            )
            t_relay.start()

            a_client.sendall(b"request-payload")
            a_client.shutdown(socket.SHUT_WR)

            b_server.settimeout(2.0)
            received_from_a = bytearray()
            while True:
                chunk = b_server.recv(4096)
                if not chunk:
                    break
                received_from_a.extend(chunk)
            self.assertEqual(bytes(received_from_a), b"request-payload")

            # After seeing SHUT_WR EOF from A, B can still send its response back to A
            b_server.sendall(b"response-after-half-close")
            b_server.shutdown(socket.SHUT_WR)

            a_client.settimeout(2.0)
            received_from_b = bytearray()
            while True:
                chunk = a_client.recv(4096)
                if not chunk:
                    break
                received_from_b.extend(chunk)
            self.assertEqual(bytes(received_from_b), b"response-after-half-close")
            t_relay.join(timeout=2.0)
            self.assertFalse(t_relay.is_alive())
            self.assertGreaterEqual(selector_calls, 1)

        # 3. Backpressure with small max_buf_bytes transfers full stream intact without loss
        a_client2, a_relay2 = socket.socketpair()
        b_relay2, b_server2 = socket.socketpair()
        payload = b"Z" * (128 * 1024)
        received_bp = bytearray()
        with a_client2, a_relay2, b_relay2, b_server2:
            t_relay2 = threading.Thread(
                target=dev_ports._relay_bidirectional_sockets,
                args=(a_relay2, b_relay2),
                kwargs={"idle_timeout": 3.0, "max_buf_bytes": 4096},
                daemon=True,
            )
            t_relay2.start()

            def _send_all() -> None:
                a_client2.sendall(payload)
                a_client2.shutdown(socket.SHUT_WR)

            t_sender = threading.Thread(target=_send_all, daemon=True)
            t_sender.start()
            # Brief pause so relay hits max_buf_bytes backpressure before receiver drains
            time.sleep(0.05)
            b_server2.settimeout(3.0)
            while True:
                part = b_server2.recv(4096)
                if not part:
                    break
                received_bp.extend(part)
            b_server2.shutdown(socket.SHUT_WR)
            t_sender.join(timeout=3.0)
            t_relay2.join(timeout=3.0)
            self.assertEqual(bytes(received_bp), payload)
            self.assertFalse(t_relay2.is_alive())

        # 4. Idle timeout exits promptly on silent sockets
        a_idle, a_idle_relay = socket.socketpair()
        b_idle_relay, b_idle = socket.socketpair()
        with a_idle, a_idle_relay, b_idle_relay, b_idle:
            t0 = time.monotonic()
            dev_ports._relay_bidirectional_sockets(
                a_idle_relay, b_idle_relay, idle_timeout=0.08
            )
            elapsed = time.monotonic() - t0
            self.assertGreaterEqual(elapsed, 0.06)
            self.assertLess(elapsed, 1.5)

    def test_auth_proxy_do_connect_sets_tcp_nodelay_and_rejects_forbidden_targets(
        self,
    ) -> None:
        import socket
        import threading

        from hi0_guest import auth_proxy, http_lite

        test_token = "nodelay-sec-token-123456"
        observed_nodelay: list[tuple[int, int]] = []
        real_relay = dev_ports._relay_bidirectional_sockets

        def _capture_nodelay(sock_a: socket.socket, sock_b: socket.socket) -> None:
            observed_nodelay.append(
                (
                    sock_a.getsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY),
                    sock_b.getsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY),
                )
            )
            real_relay(sock_a, sock_b, idle_timeout=1.0)

        echo_srv = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        echo_srv.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        echo_srv.bind(("127.0.0.1", 0))
        echo_srv.listen(4)
        echo_port = echo_srv.getsockname()[1]

        def _echo_once() -> None:
            conn, _ = echo_srv.accept()
            with conn:
                data = conn.recv(64)
                if data:
                    conn.sendall(b"OK:" + data)

        t_echo = threading.Thread(target=_echo_once, daemon=True)
        t_echo.start()

        server = auth_proxy.AuthProxyHTTPServer(
            ("127.0.0.1", 0), auth_proxy.AuthProxyHandler
        )
        proxy_port = server.server_address[1]
        t_srv = threading.Thread(target=server.serve_forever, daemon=True)
        t_srv.start()

        def _raw_connect(target: str, token: str | None) -> tuple[socket.socket, bytes]:
            s = socket.create_connection(("127.0.0.1", proxy_port), timeout=2.0)
            hdr = f"CONNECT {target} HTTP/1.1\r\nHost: 127.0.0.1:{proxy_port}\r\n"
            if token is not None:
                hdr += f"X-Hi0-Launcher-Token: {token}\r\n"
            hdr += "\r\n"
            s.sendall(hdr.encode("ascii"))
            s.settimeout(2.0)
            resp = b""
            while b"\r\n\r\n" not in resp:
                chunk = s.recv(4096)
                if not chunk:
                    break
                resp += chunk
            return s, resp

        try:
            with (
                mock.patch.object(http_lite, "_LAUNCHER_TOKEN", test_token),
                mock.patch.object(
                    dev_ports, "_relay_bidirectional_sockets", _capture_nodelay
                ),
            ):
                # 1. Invalid token rejected with 403
                bad_tok_sock, bad_tok_head = _raw_connect(
                    f"/dev/tunnel/{echo_port}", "wrong-token"
                )
                with bad_tok_sock:
                    self.assertIn(b" 403 ", bad_tok_head.splitlines()[0])

                # 2. Reserved/disallowed guest ports rejected with 403
                for forbidden_port in (48080, 48081, 9222, 9299):
                    forb_sock, forb_head = _raw_connect(
                        f"/dev/tunnel/{forbidden_port}", test_token
                    )
                    with forb_sock:
                        self.assertIn(
                            b" 403 ",
                            forb_head.splitlines()[0],
                            f"Port {forbidden_port} must be rejected with 403",
                        )

                # 3. Valid CONNECT sets TCP_NODELAY on both sockets and relays data
                ok_sock, ok_head = _raw_connect(f"/dev/tunnel/{echo_port}", test_token)
                with ok_sock:
                    self.assertIn(b" 200 ", ok_head.splitlines()[0])
                    ok_sock.sendall(b"ping")
                    self.assertEqual(ok_sock.recv(64), b"OK:ping")
                t_echo.join(timeout=2.0)
                self.assertEqual(len(observed_nodelay), 1)
                self.assertNotEqual(observed_nodelay[0][0], 0)
                self.assertNotEqual(observed_nodelay[0][1], 0)
        finally:
            server.shutdown()
            server.server_close()
            echo_srv.close()

    def test_handler_do_connect_sets_tcp_nodelay_on_client_and_upstream(self) -> None:
        import socket
        import threading

        from hi0_guest import http_lite

        test_token = "handler-nodelay-token-123456"
        observed_nodelay: list[tuple[int, int]] = []
        real_relay = dev_ports._relay_bidirectional_sockets

        def _capture_nodelay(sock_a: socket.socket, sock_b: socket.socket) -> None:
            observed_nodelay.append(
                (
                    sock_a.getsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY),
                    sock_b.getsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY),
                )
            )
            real_relay(sock_a, sock_b, idle_timeout=1.0)

        echo_srv = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        echo_srv.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        echo_srv.bind(("127.0.0.1", 0))
        echo_srv.listen(4)
        echo_port = echo_srv.getsockname()[1]

        def _echo_once() -> None:
            conn, _ = echo_srv.accept()
            with conn:
                data = conn.recv(64)
                if data:
                    conn.sendall(b"OK:" + data)

        t_echo = threading.Thread(target=_echo_once, daemon=True)
        t_echo.start()

        server = guest_launcher.ThreadingHTTPServer(
            ("127.0.0.1", 0), guest_launcher.Handler
        )
        server_port = server.server_address[1]
        t_srv = threading.Thread(target=server.serve_forever, daemon=True)
        t_srv.start()

        try:
            with (
                mock.patch.object(http_lite, "_LAUNCHER_TOKEN", test_token),
                mock.patch.object(guest_launcher, "_LAUNCHER_TOKEN", test_token),
                mock.patch.object(
                    guest_launcher, "_relay_bidirectional_sockets", _capture_nodelay
                ),
            ):
                s = socket.create_connection(("127.0.0.1", server_port), timeout=2.0)
                with s:
                    hdr = (
                        f"CONNECT /dev/tunnel/{echo_port} HTTP/1.1\r\n"
                        f"Host: 127.0.0.1:{server_port}\r\n"
                        f"X-Hi0-Launcher-Token: {test_token}\r\n\r\n"
                    )
                    s.sendall(hdr.encode("ascii"))
                    s.settimeout(2.0)
                    resp = b""
                    while b"\r\n\r\n" not in resp:
                        chunk = s.recv(4096)
                        if not chunk:
                            break
                        resp += chunk
                    self.assertIn(b" 200 ", resp.splitlines()[0])
                    s.sendall(b"ping")
                    self.assertEqual(s.recv(64), b"OK:ping")
                t_echo.join(timeout=2.0)
                self.assertEqual(len(observed_nodelay), 1)
                self.assertNotEqual(observed_nodelay[0][0], 0)
                self.assertNotEqual(observed_nodelay[0][1], 0)
        finally:
            server.shutdown()
            server.server_close()
            echo_srv.close()

    def test_set_clipboard_normal_real_pipe_and_empty_string(self) -> None:
        real_popen = subprocess.Popen
        spawned: list[subprocess.Popen[bytes]] = []
        out_path = os.path.join(self.tmp.name, "clipboard_out.bin")

        def _spawn_reader(cmd, **kwargs):
            self.assertEqual(cmd, ["wl-copy"])
            proc = real_popen(
                [
                    sys.executable,
                    "-c",
                    (
                        "import sys; "
                        "data = sys.stdin.buffer.read(); "
                        "open(sys.argv[1], 'wb').write(data)"
                    ),
                    out_path,
                ],
                **kwargs,
            )
            spawned.append(proc)
            return proc

        large_text = "é" * (128 * 1024)  # 256 KiB UTF-8 (> 64 KiB pipe buffer)
        try:
            with mock.patch.object(subprocess, "Popen", side_effect=_spawn_reader):
                res = guest_launcher.set_clipboard(large_text, timeout=2.5)
                self.assertEqual(
                    res, {"ok": True, "bytes": len(large_text.encode("utf-8"))}
                )
                proc_large = spawned[-1]
                self.assertIsNotNone(proc_large.stdin)
                assert proc_large.stdin is not None
                self.assertTrue(proc_large.stdin.closed)
                self.assertIn(proc_large, guest_launcher.RETIRED_PROCS)
                self.assertEqual(proc_large.wait(timeout=5.0), 0)
                with open(out_path, "rb") as f:
                    self.assertEqual(f.read(), large_text.encode("utf-8"))

                clear_calls: list[tuple[list[str], object]] = []

                def _fake_clear(cmd, **kwargs):
                    clear_calls.append((list(cmd), kwargs.get("timeout")))
                    return subprocess.CompletedProcess(cmd, 0)

                with mock.patch.object(subprocess, "run", side_effect=_fake_clear):
                    res_empty = guest_launcher.set_clipboard("", timeout=2.5)
                self.assertEqual(res_empty, {"ok": True, "bytes": 0, "cleared": True})
                self.assertEqual(clear_calls, [(["wl-copy", "--clear"], 2.5)])
        finally:
            for proc in spawned:
                if proc.poll() is None:
                    proc.kill()
                    proc.wait(timeout=2.0)

    def test_set_clipboard_stalled_pipe_times_out_and_cleans_up(self) -> None:
        import time

        real_popen = subprocess.Popen
        spawned: list[subprocess.Popen[bytes]] = []

        def _spawn_stalled(cmd, **kwargs):
            self.assertEqual(cmd, ["wl-copy"])
            proc = real_popen(
                [sys.executable, "-c", "import time; time.sleep(30)"],
                **kwargs,
            )
            spawned.append(proc)
            return proc

        payload = "x" * (256 * 1024)  # > 64 KiB Linux pipe buffer
        try:
            with mock.patch.object(subprocess, "Popen", side_effect=_spawn_stalled):
                started = time.monotonic()
                res = guest_launcher.set_clipboard(payload, timeout=0.2)
                elapsed = time.monotonic() - started

            self.assertFalse(res["ok"])
            self.assertIn("timed out", str(res.get("error", "")).lower())
            self.assertLess(elapsed, 2.0)
            self.assertEqual(len(spawned), 1)
            proc = spawned[0]
            self.assertIsNotNone(proc.stdin)
            assert proc.stdin is not None
            self.assertTrue(proc.stdin.closed)
            self.assertIsNotNone(proc.poll())
            self.assertIn(proc, guest_launcher.RETIRED_PROCS)
        finally:
            for proc in spawned:
                if proc.poll() is None:
                    proc.kill()
                    proc.wait(timeout=2.0)

    def test_set_clipboard_broken_pipe_closes_stdin_terminates_and_retires_proc(
        self,
    ) -> None:
        # 1. Mocked BrokenPipeError where stdin.close() also raises OSError:
        # close error must be suppressed and not mask the write error.
        fake_proc = mock.MagicMock()
        fake_proc.stdin = mock.MagicMock()
        fake_proc.stdin.write.side_effect = BrokenPipeError("broken pipe during write")
        fake_proc.stdin.close.side_effect = OSError("close failed")
        fake_proc.poll.return_value = None

        with mock.patch.object(subprocess, "Popen", return_value=fake_proc):
            res = guest_launcher.set_clipboard("hello", timeout=1.0)

        self.assertFalse(res["ok"])
        self.assertIn("broken pipe during write", str(res.get("error", "")))
        fake_proc.stdin.close.assert_called_once()
        fake_proc.terminate.assert_called_once()
        self.assertIn(fake_proc, guest_launcher.RETIRED_PROCS)

        # 2. Real pipe whose reader exits immediately without draining stdin.
        real_popen = subprocess.Popen
        spawned: list[subprocess.Popen[bytes]] = []

        def _spawn_early_exit(cmd, **kwargs):
            self.assertEqual(cmd, ["wl-copy"])
            proc = real_popen(
                [sys.executable, "-c", "import sys; sys.exit(1)"],
                **kwargs,
            )
            spawned.append(proc)
            return proc

        try:
            with mock.patch.object(subprocess, "Popen", side_effect=_spawn_early_exit):
                res_real = guest_launcher.set_clipboard("y" * (256 * 1024), timeout=2.0)
            self.assertFalse(res_real["ok"])
            self.assertEqual(len(spawned), 1)
            proc = spawned[0]
            self.assertIsNotNone(proc.stdin)
            assert proc.stdin is not None
            self.assertTrue(proc.stdin.closed)
            self.assertIn(proc, guest_launcher.RETIRED_PROCS)
            proc.wait(timeout=2.0)
        finally:
            for proc in spawned:
                if proc.poll() is None:
                    proc.kill()
                    proc.wait(timeout=2.0)


class TestHealthScopedViews(unittest.TestCase):
    def _request_json(
        self, url: str, headers: dict[str, str] | None = None
    ) -> tuple[int, bytes, dict]:
        req = urllib.request.Request(url, headers=headers or {})
        try:
            with urllib.request.urlopen(req, timeout=5) as resp:
                raw = resp.read()
                return resp.status, raw, json.loads(raw.decode("utf-8"))
        except urllib.error.HTTPError as err:
            raw = err.read()
            return err.code, raw, json.loads(raw.decode("utf-8"))

    def test_scoped_health_views_avoid_heavy_scans_and_preserve_auth(self) -> None:
        server = ThreadingHTTPServer(("127.0.0.1", 0), guest_launcher.Handler)
        port = server.server_address[1]
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        test_token = "test-scoped-health-token"
        auth_headers = {"X-Hi0-Launcher-Token": test_token}
        try:
            with mock.patch.dict(os.environ, {"HI0_LAUNCHER_TOKEN": test_token}):
                # Auth must still be enforced on all /health views
                for query in (
                    "",
                    "?view=live",
                    "?view=ready",
                    "?view=mounts",
                    "?view=full",
                ):
                    status_code, _, err_body = self._request_json(
                        f"http://127.0.0.1:{port}/health{query}"
                    )
                    self.assertEqual(
                        status_code, 403, f"/health{query} must require token"
                    )
                    self.assertFalse(err_body.get("ok"))

                # view=live: zero /proc, app, mount, or Wayland probes; payload < 100 bytes
                with (
                    mock.patch.object(
                        guest_launcher,
                        "_scan_running_gui_comms",
                        side_effect=AssertionError(
                            "_scan_running_gui_comms must not run for view=live"
                        ),
                    ),
                    mock.patch.object(
                        guest_launcher,
                        "_resolve_all_apps",
                        side_effect=AssertionError(
                            "_resolve_all_apps must not run for view=live"
                        ),
                    ),
                    mock.patch.object(
                        guest_launcher,
                        "is_wayland_socket_ready",
                        side_effect=AssertionError(
                            "is_wayland_socket_ready must not run for view=live"
                        ),
                    ),
                    mock.patch.object(
                        guest_launcher,
                        "_read_mount_ids",
                        side_effect=AssertionError(
                            "_read_mount_ids must not run for view=live"
                        ),
                    ),
                    mock.patch.object(
                        guest_launcher,
                        "status_payload",
                        side_effect=AssertionError(
                            "status_payload must not run for view=live"
                        ),
                    ),
                ):
                    code, raw, body = self._request_json(
                        f"http://127.0.0.1:{port}/health?view=live", auth_headers
                    )
                    self.assertEqual(code, 200)
                    self.assertEqual(body, {"ok": True})
                    self.assertLess(len(raw), 100)

                # view=ready: probes Wayland socket only; zero /proc, app, or mount scans
                for expected_ready in (False, True):
                    with (
                        mock.patch.object(
                            guest_launcher,
                            "is_wayland_socket_ready",
                            return_value=expected_ready,
                        ) as ready_mock,
                        mock.patch.object(
                            guest_launcher,
                            "_scan_running_gui_comms",
                            side_effect=AssertionError(
                                "_scan_running_gui_comms must not run for view=ready"
                            ),
                        ),
                        mock.patch.object(
                            guest_launcher,
                            "_resolve_all_apps",
                            side_effect=AssertionError(
                                "_resolve_all_apps must not run for view=ready"
                            ),
                        ),
                        mock.patch.object(
                            guest_launcher,
                            "_read_mount_ids",
                            side_effect=AssertionError(
                                "_read_mount_ids must not run for view=ready"
                            ),
                        ),
                        mock.patch.object(
                            guest_launcher,
                            "status_payload",
                            side_effect=AssertionError(
                                "status_payload must not run for view=ready"
                            ),
                        ),
                    ):
                        code, raw, body = self._request_json(
                            f"http://127.0.0.1:{port}/health?view=ready", auth_headers
                        )
                        self.assertEqual(code, 200)
                        self.assertEqual(
                            body, {"ok": True, "waylandReady": expected_ready}
                        )
                        self.assertLess(len(raw), 100)
                        ready_mock.assert_called_once()

                # view=mounts: calls only _read_mount_ids(); omits mountIds when empty
                with (
                    mock.patch.object(
                        guest_launcher,
                        "_read_mount_ids",
                        return_value={"apps": "a-1", "workspace": "w-2"},
                    ) as mounts_mock,
                    mock.patch.object(
                        guest_launcher,
                        "_scan_running_gui_comms",
                        side_effect=AssertionError(
                            "_scan_running_gui_comms must not run for view=mounts"
                        ),
                    ),
                    mock.patch.object(
                        guest_launcher,
                        "_resolve_all_apps",
                        side_effect=AssertionError(
                            "_resolve_all_apps must not run for view=mounts"
                        ),
                    ),
                    mock.patch.object(
                        guest_launcher,
                        "is_wayland_socket_ready",
                        side_effect=AssertionError(
                            "is_wayland_socket_ready must not run for view=mounts"
                        ),
                    ),
                    mock.patch.object(
                        guest_launcher,
                        "status_payload",
                        side_effect=AssertionError(
                            "status_payload must not run for view=mounts"
                        ),
                    ),
                ):
                    code, _, body = self._request_json(
                        f"http://127.0.0.1:{port}/health?view=mounts", auth_headers
                    )
                    self.assertEqual(code, 200)
                    self.assertEqual(
                        body,
                        {"ok": True, "mountIds": {"apps": "a-1", "workspace": "w-2"}},
                    )
                    mounts_mock.assert_called_once()

                with (
                    mock.patch.object(
                        guest_launcher, "_read_mount_ids", return_value={}
                    ) as empty_mounts_mock,
                    mock.patch.object(
                        guest_launcher,
                        "_scan_running_gui_comms",
                        side_effect=AssertionError(
                            "_scan_running_gui_comms must not run for view=mounts"
                        ),
                    ),
                    mock.patch.object(
                        guest_launcher,
                        "_resolve_all_apps",
                        side_effect=AssertionError(
                            "_resolve_all_apps must not run for view=mounts"
                        ),
                    ),
                ):
                    code, _, body = self._request_json(
                        f"http://127.0.0.1:{port}/health?view=mounts", auth_headers
                    )
                    self.assertEqual(code, 200)
                    self.assertEqual(body, {"ok": True})
                    self.assertNotIn("mountIds", body)
                    empty_mounts_mock.assert_called_once()

                # Bare /health, view=full, and unknown view fall back safely to status_payload()
                sentinel = {
                    "ok": True,
                    "waylandReady": True,
                    "firewallActive": False,
                    "blockedCidrs": [],
                    "theme": "dark",
                    "resources": {},
                    "gpu": {},
                    "apps": [],
                }
                for query in ("", "?view=full", "?view=unknown_future_view"):
                    with mock.patch.object(
                        guest_launcher, "status_payload", return_value=sentinel
                    ) as full_mock:
                        code, _, body = self._request_json(
                            f"http://127.0.0.1:{port}/health{query}", auth_headers
                        )
                        self.assertEqual(code, 200)
                        self.assertEqual(body, sentinel)
                        full_mock.assert_called_once()
        finally:
            server.shutdown()
            server.server_close()


class GuestLauncherAppIconTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.desktop_dir = os.path.join(self.tmp.name, "applications")
        self.icons_user = os.path.join(self.tmp.name, "user-icons")
        self.icons_sys = os.path.join(self.tmp.name, "sys-icons")
        self.outside_dir = os.path.join(self.tmp.name, "outside")
        self.runtime_dir = os.path.join(self.tmp.name, "runtime")
        self.fw_path = os.path.join(self.tmp.name, "hi0-firewall.json")
        for d in (
            self.desktop_dir,
            self.icons_user,
            self.icons_sys,
            self.outside_dir,
            self.runtime_dir,
        ):
            os.makedirs(d, exist_ok=True)

        self.patches: list[Any] = [
            mock.patch.object(guest_launcher, "DESKTOP_APP_DIRS", [self.desktop_dir]),
            mock.patch.object(
                guest_launcher,
                "APP_ICON_SEARCH_DIRS",
                (self.icons_user, self.icons_sys),
            ),
            mock.patch.object(
                guest_launcher,
                "APP_ICON_ALLOWED_ROOTS",
                (self.icons_user, self.icons_sys),
            ),
            mock.patch.object(guest_launcher, "RUNTIME_DIR", self.runtime_dir),
            mock.patch.object(
                guest_launcher,
                "WAYLAND_SOCKET",
                os.path.join(self.runtime_dir, "wayland-0"),
            ),
            mock.patch.object(guest_launcher, "FIREWALL_STATUS_PATH", self.fw_path),
        ]
        for p in self.patches:
            p.start()
        guest_launcher.invalidate_app_discovery_caches()

    def tearDown(self) -> None:
        for p in reversed(self.patches):
            p.stop()
        self.tmp.cleanup()

    def _write_desktop(self, filename: str, name: str, icon: str | None = None) -> str:
        path = os.path.join(self.desktop_dir, filename)
        lines = [
            "[Desktop Entry]",
            "Type=Application",
            f"Name={name}",
            f"Exec={sys.executable}",
        ]
        if icon is not None:
            lines.append(f"Icon={icon}")
        with open(path, "w", encoding="utf-8") as f:
            f.write("\n".join(lines) + "\n")
        return path

    def test_parse_desktop_file_captures_icon_internally_without_changing_status_payload(
        self,
    ) -> None:
        desktop_path = self._write_desktop("demo.desktop", "Demo", icon="demo-custom")
        parsed = guest_launcher.parse_desktop_file(desktop_path)
        self.assertIsNotNone(parsed)
        assert parsed is not None
        self.assertEqual(parsed.get("icon"), "demo-custom")

        payload = guest_launcher.status_payload()
        demo = next((a for a in payload["apps"] if a["id"] == "demo"), None)
        self.assertIsNotNone(demo)
        assert demo is not None
        self.assertNotIn("icon", demo)

    def test_icon_endpoint_hit_miss_validation_auth_confinement_and_size_cap(
        self,
    ) -> None:
        import http.client

        from hi0_guest import auth_proxy, http_lite

        svg_bytes = b'<svg xmlns="http://www.w3.org/2000/svg"><circle r="4"/></svg>'
        png_bytes = b"\x89PNG\r\n\x1a\n" + b"\x00" * 32
        webp_bytes = b"RIFF\x10\x00\x00\x00WEBPVP8 "
        jpg_bytes = b"\xff\xd8\xff\xe0" + b"\x00" * 16

        self._write_desktop("demo.desktop", "Demo", icon="demo-icon")
        with open(os.path.join(self.icons_user, "demo-icon.svg"), "wb") as f:
            f.write(svg_bytes)

        abs_png = os.path.join(self.icons_sys, "direct.png")
        with open(abs_png, "wb") as f:
            f.write(png_bytes)
        self._write_desktop("absapp.desktop", "AbsApp", icon=abs_png)

        with open(os.path.join(self.icons_sys, "webpapp.webp"), "wb") as f:
            f.write(webp_bytes)
        with open(os.path.join(self.icons_sys, "jpgapp.jpg"), "wb") as f:
            f.write(jpg_bytes)

        # Outside secret + symlink escape + oversized + empty
        outside_svg = os.path.join(self.outside_dir, "secret.svg")
        with open(outside_svg, "wb") as f:
            f.write(b"<svg>secret</svg>")
        os.symlink(outside_svg, os.path.join(self.icons_user, "escape-app.svg"))
        self._write_desktop("outside-abs.desktop", "OutsideAbs", icon=outside_svg)

        with open(os.path.join(self.icons_user, "oversize.png"), "wb") as f:
            f.write(b"x" * (512 * 1024 + 1))
        with open(os.path.join(self.icons_user, "empty.svg"), "wb") as f:
            f.write(b"")

        backend_sock = os.path.join(self.tmp.name, "launcher-backend.sock")
        backend_srv = http_lite.ThreadingUnixStreamHTTPServer(
            backend_sock, guest_launcher.Handler
        )
        backend_srv.allowed_peer_uid = os.getuid()
        t_backend = threading.Thread(target=backend_srv.serve_forever, daemon=True)
        t_backend.start()

        proxy_srv = auth_proxy.AuthProxyHTTPServer(
            ("127.0.0.1", 0), auth_proxy.AuthProxyHandler
        )
        proxy_srv.backend_socket = backend_sock
        proxy_port = proxy_srv.server_address[1]
        t_proxy = threading.Thread(target=proxy_srv.serve_forever, daemon=True)
        t_proxy.start()

        test_token = "icon-endpoint-token-0123456789abcdef"

        def _req(
            url_path: str, token: str | None = test_token
        ) -> tuple[int, dict[str, str], bytes]:
            conn = http.client.HTTPConnection("127.0.0.1", proxy_port, timeout=3.0)
            try:
                headers = {"X-Hi0-Launcher-Token": token} if token is not None else {}
                conn.request("GET", url_path, headers=headers)
                resp = conn.getresponse()
                body = resp.read()
                hdrs = {k.lower(): v for k, v in resp.getheaders()}
                return resp.status, hdrs, body
            finally:
                conn.close()

        try:
            with mock.patch.object(http_lite, "_LAUNCHER_TOKEN", test_token):
                # Unauthorized requests -> 403
                status, _, _ = _req("/apps/demo/icon", token=None)
                self.assertEqual(status, 403)
                status, _, _ = _req("/apps/demo/icon", token="wrong-token")
                self.assertEqual(status, 403)

                # Valid hits across allowed extensions
                status, hdrs, body = _req("/apps/demo/icon")
                self.assertEqual(status, 200)
                self.assertEqual(hdrs.get("content-type"), "image/svg+xml")
                self.assertEqual(body, svg_bytes)

                status, hdrs, body = _req("/apps/absapp/icon")
                self.assertEqual(status, 200)
                self.assertEqual(hdrs.get("content-type"), "image/png")
                self.assertEqual(body, png_bytes)

                status, hdrs, body = _req("/apps/webpapp/icon")
                self.assertEqual(status, 200)
                self.assertEqual(hdrs.get("content-type"), "image/webp")
                self.assertEqual(body, webp_bytes)

                status, hdrs, body = _req("/apps/jpgapp/icon")
                self.assertEqual(status, 200)
                self.assertEqual(hdrs.get("content-type"), "image/jpeg")
                self.assertEqual(body, jpg_bytes)

                # Miss -> 204 No Content (no Content-Length header, empty body)
                status, hdrs, body = _req("/apps/no-such-app/icon")
                self.assertEqual(status, 204)
                self.assertNotIn("content-length", hdrs)
                self.assertEqual(body, b"")

                # Invalid IDs -> 400
                for bad_path in (
                    "/apps/../icon",
                    "/apps/%2e%2e/icon",
                    "/apps/a%2fb/icon",
                    "/apps/a/b/icon",
                    "/apps//icon",
                    f"/apps/{'a' * 65}/icon",
                    "/apps/bad$id/icon",
                ):
                    status, _, _ = _req(bad_path)
                    self.assertEqual(status, 400, f"Expected 400 for {bad_path}")

                # Symlink escape, outside absolute path, oversized (>512 KiB), empty -> 204
                for blocked_id in ("escape-app", "outside-abs", "oversize", "empty"):
                    status, _, body = _req(f"/apps/{blocked_id}/icon")
                    self.assertEqual(
                        status, 204, f"Expected 204 for blocked icon {blocked_id}"
                    )
                    self.assertEqual(body, b"")

                # Verify cached desktop discovery is reused without re-parsing .desktop files
                with mock.patch.object(
                    guest_launcher,
                    "parse_desktop_file",
                    wraps=guest_launcher.parse_desktop_file,
                ) as spy_parse:
                    status, _, body = _req("/apps/demo/icon")
                    self.assertEqual(status, 200)
                    self.assertEqual(body, svg_bytes)
                    self.assertEqual(spy_parse.call_count, 0)
        finally:
            proxy_srv.shutdown()
            proxy_srv.server_close()
            backend_srv.shutdown()
            backend_srv.server_close()

    def test_resolve_app_icon_miss_skips_realpath_and_open(self) -> None:
        with (
            mock.patch("os.path.realpath", wraps=os.path.realpath) as spy_rp,
            mock.patch("os.open", wraps=os.open) as spy_open,
            mock.patch("os.path.isdir", wraps=os.path.isdir) as spy_isdir,
        ):
            self.assertIsNone(guest_launcher.resolve_app_icon("papers"))
        roots_len = len(guest_launcher.APP_ICON_ALLOWED_ROOTS)
        self.assertLessEqual(spy_rp.call_count, roots_len)
        self.assertEqual(spy_open.call_count, 0)
        self.assertEqual(spy_isdir.call_count, len(guest_launcher.APP_ICON_SEARCH_DIRS))
        target = os.path.join(self.icons_sys, "real.svg")
        with open(target, "wb") as f:
            f.write(b"<svg/>")
        os.symlink(target, os.path.join(self.icons_user, "linked-app.svg"))
        icon = guest_launcher.resolve_app_icon("linked-app")
        self.assertEqual(icon, (b"<svg/>", "image/svg+xml"))

    def test_dev_ports_endpoint_coalesces_concurrent_requests_on_threading_server(
        self,
    ) -> None:
        import time
        import urllib.error
        import urllib.request
        from concurrent.futures import ThreadPoolExecutor

        guest_launcher._reset_dev_ports_cache()
        scan_started = threading.Event()
        release_scan = threading.Event()
        scan_calls = 0
        scan_lock = threading.Lock()
        expected_ports = [
            {
                "port": 5173,
                "bind": "127.0.0.1",
                "protocol": "tcp",
                "pid": 1234,
                "process": "vite",
                "cmdline": "vite --port 5173",
                "suggestedName": "web",
            }
        ]

        def slow_discover() -> list[dict]:
            nonlocal scan_calls
            with scan_lock:
                scan_calls += 1
            scan_started.set()
            release_scan.wait(timeout=5.0)
            return [dict(item) for item in expected_ports]

        server = guest_launcher.ThreadingHTTPServer(
            ("127.0.0.1", 0), guest_launcher.Handler
        )
        port = server.server_address[1]
        srv_thread = threading.Thread(target=server.serve_forever, daemon=True)
        srv_thread.start()
        try:
            with (
                mock.patch.object(guest_launcher, "_LAUNCHER_TOKEN", "coal-tok"),
                mock.patch.object(
                    guest_launcher, "discover_dev_ports", side_effect=slow_discover
                ),
            ):
                headers = {"X-Hi0-Launcher-Token": "coal-tok"}

                def fetch_ports() -> dict:
                    req = urllib.request.Request(
                        f"http://127.0.0.1:{port}/dev/ports", headers=headers
                    )
                    with urllib.request.urlopen(req, timeout=5) as resp:
                        self.assertEqual(resp.status, 200)
                        return json.loads(resp.read().decode("utf-8"))

                with ThreadPoolExecutor(max_workers=6) as pool:
                    futures = [pool.submit(fetch_ports) for _ in range(6)]
                    self.assertTrue(scan_started.wait(timeout=3.0))

                    # Unauthorized request must still be rejected with 403 while scan is in-flight
                    unauth_req = urllib.request.Request(
                        f"http://127.0.0.1:{port}/dev/ports"
                    )
                    with self.assertRaises(urllib.error.HTTPError) as ctx:
                        urllib.request.urlopen(unauth_req, timeout=5)
                    self.assertEqual(ctx.exception.code, 403)
                    ctx.exception.close()

                    # Give sibling threads time to queue on the in-flight scan
                    time.sleep(0.05)
                    self.assertEqual(scan_calls, 1)
                    release_scan.set()
                    results = [fut.result(timeout=5.0) for fut in futures]

                self.assertEqual(scan_calls, 1)
                for body in results:
                    self.assertTrue(body["ok"])
                    self.assertEqual(body["ports"], expected_ports)

                # Mutating a copy returned by _get_cached_dev_ports must not mutate cached state
                cached_copy = guest_launcher._get_cached_dev_ports()
                cached_copy[0]["suggestedName"] = "mutated"
                self.assertEqual(
                    guest_launcher._get_cached_dev_ports()[0]["suggestedName"], "web"
                )
        finally:
            release_scan.set()
            guest_launcher._reset_dev_ports_cache()
            server.shutdown()
            server.server_close()

    def test_dev_ports_endpoint_ttl_cache_expiry_and_non_cached_errors(self) -> None:
        import time
        import urllib.error
        import urllib.request
        from concurrent.futures import ThreadPoolExecutor

        guest_launcher._reset_dev_ports_cache()
        fake_now = [100.0]
        scan_calls = 0
        fail_next = [False]
        error_started = threading.Event()
        release_error = threading.Event()

        def fake_discover() -> list[dict]:
            nonlocal scan_calls
            scan_calls += 1
            if fail_next[0]:
                error_started.set()
                release_error.wait(timeout=5.0)
                raise RuntimeError("proc scan failed")
            return [
                {
                    "port": 3000 + scan_calls,
                    "bind": "127.0.0.1",
                    "protocol": "tcp",
                    "pid": 100 + scan_calls,
                    "process": "node",
                    "cmdline": "node index.js",
                    "suggestedName": f"app-{scan_calls}",
                }
            ]

        server = guest_launcher.ThreadingHTTPServer(
            ("127.0.0.1", 0), guest_launcher.Handler
        )
        port = server.server_address[1]
        srv_thread = threading.Thread(target=server.serve_forever, daemon=True)
        srv_thread.start()
        try:
            with (
                mock.patch.object(guest_launcher, "_LAUNCHER_TOKEN", "ttl-tok"),
                mock.patch.object(
                    guest_launcher, "discover_dev_ports", side_effect=fake_discover
                ),
                mock.patch.object(
                    guest_launcher.time, "monotonic", side_effect=lambda: fake_now[0]
                ),
            ):
                headers = {"X-Hi0-Launcher-Token": "ttl-tok"}

                def get_ports() -> tuple[int, dict]:
                    req = urllib.request.Request(
                        f"http://127.0.0.1:{port}/dev/ports", headers=headers
                    )
                    try:
                        with urllib.request.urlopen(req, timeout=5) as resp:
                            return resp.status, json.loads(resp.read().decode("utf-8"))
                    except urllib.error.HTTPError as err:
                        body = json.loads(err.read().decode("utf-8"))
                        err.close()
                        return err.code, body

                # 1. First request scans and populates cache
                status1, body1 = get_ports()
                self.assertEqual(status1, 200)
                self.assertEqual(scan_calls, 1)
                self.assertEqual(body1["ports"][0]["port"], 3001)

                # 2. Second request inside TTL hits cache without re-scanning
                fake_now[0] += guest_launcher._DEV_PORTS_CACHE_TTL_SEC * 0.5
                status2, body2 = get_ports()
                self.assertEqual(status2, 200)
                self.assertEqual(scan_calls, 1)
                self.assertEqual(body2["ports"], body1["ports"])

                # 3. Request after TTL expiry triggers a fresh scan
                fake_now[0] += guest_launcher._DEV_PORTS_CACHE_TTL_SEC
                status3, body3 = get_ports()
                self.assertEqual(status3, 200)
                self.assertEqual(scan_calls, 2)
                self.assertEqual(body3["ports"][0]["port"], 3002)

                # 4. After TTL expiry, an error wakes all concurrent waiters with 500 and is not cached
                fake_now[0] += guest_launcher._DEV_PORTS_CACHE_TTL_SEC + 0.1
                fail_next[0] = True
                with ThreadPoolExecutor(max_workers=4) as pool:
                    futures = [pool.submit(get_ports) for _ in range(4)]
                    self.assertTrue(error_started.wait(timeout=3.0))
                    time.sleep(0.05)
                    release_error.set()
                    err_results = [fut.result(timeout=5.0) for fut in futures]

                self.assertEqual(scan_calls, 3)
                for status, body in err_results:
                    self.assertEqual(status, 500)
                    self.assertFalse(body["ok"])
                    self.assertIn("proc scan failed", body["error"])

                # 5. Next request immediately retries (error was not cached) and succeeds
                fail_next[0] = False
                status5, body5 = get_ports()
                self.assertEqual(status5, 200)
                self.assertEqual(scan_calls, 4)
                self.assertEqual(body5["ports"][0]["port"], 3004)
        finally:
            release_error.set()
            guest_launcher._reset_dev_ports_cache()
            server.shutdown()
            server.server_close()

    def test_clipboard_mime_image_sync_limits_and_clear(self) -> None:
        import hashlib
        import http.client
        import io
        import tempfile

        from hi0_guest import auth_proxy, http_lite

        self.assertEqual(http_lite.MAX_CLIPBOARD_IMAGE_BYTES, 16 * 1024 * 1024)
        self.assertEqual(guest_launcher.MAX_CLIPBOARD_TEXT_BYTES, 1024 * 1024)

        png_sample = b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDRfake-png-payload"
        png_sha256 = hashlib.sha256(png_sample).hexdigest()
        text_sample = "hello-clipboard"
        text_sha256 = hashlib.sha256(text_sample.encode("utf-8")).hexdigest()
        test_token = "clip-test-token-" + "c" * 32

        server = guest_launcher.ThreadingHTTPServer(
            ("127.0.0.1", 0), guest_launcher.Handler
        )
        port = server.server_address[1]
        t_srv = threading.Thread(target=server.serve_forever, daemon=True)
        t_srv.start()

        clipboard_types = "image/png\ntext/plain\n"
        clipboard_png = png_sample
        clipboard_text = text_sample
        run_calls: list[list[str]] = []
        popen_calls: list[tuple[list[str], bytes]] = []
        terminated_paste_cmds: list[list[str]] = []

        def _fake_run(cmd: list[str], **kwargs: object) -> subprocess.CompletedProcess:
            run_calls.append(list(cmd))
            if cmd == ["wl-copy", "--clear"]:
                return subprocess.CompletedProcess(cmd, 0, stdout=b"", stderr=b"")
            return subprocess.CompletedProcess(cmd, 1, stdout=b"", stderr=b"")

        def _fake_popen(cmd: list[str], **kwargs: object) -> mock.MagicMock:
            if cmd and cmd[0] == "wl-paste":
                if cmd == ["wl-paste", "--list-types"]:
                    stream = io.BytesIO(clipboard_types.encode("utf-8"))
                elif cmd == ["wl-paste", "--no-newline", "--type", "image/png"]:
                    stream = io.BytesIO(clipboard_png)
                elif cmd == ["wl-paste", "--no-newline"]:
                    stream = io.BytesIO(clipboard_text.encode("utf-8"))
                else:
                    stream = io.BytesIO(b"")
                proc = mock.MagicMock()
                proc.stdout = stream
                proc.returncode = 0
                proc.poll.return_value = None
                proc.wait.return_value = 0
                proc.terminate.side_effect = lambda: terminated_paste_cmds.append(
                    list(cmd)
                )
                return proc

            buf = bytearray()
            proc = mock.MagicMock()
            proc.poll.return_value = None
            proc.stdin = mock.MagicMock()
            proc.stdin.write.side_effect = lambda b: buf.extend(b)
            proc.stdin.close.side_effect = lambda: popen_calls.append(
                (list(cmd), bytes(buf))
            )
            return proc

        try:
            with (
                mock.patch.object(http_lite, "_LAUNCHER_TOKEN", test_token),
                mock.patch.object(guest_launcher, "_LAUNCHER_TOKEN", test_token),
                mock.patch.object(subprocess, "run", side_effect=_fake_run),
                mock.patch.object(subprocess, "Popen", side_effect=_fake_popen),
            ):
                # 1. GET /clipboard with Accept: image/png returns raw PNG + SHA-256 header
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
                body = resp.read()
                self.assertEqual(resp.status, 200)
                self.assertEqual(resp.getheader("Content-Type"), "image/png")
                self.assertEqual(resp.getheader("Cache-Control"), "no-store")
                self.assertEqual(resp.getheader("X-Content-Type-Options"), "nosniff")
                self.assertEqual(resp.getheader("X-Hi0-Clipboard-Sha256"), png_sha256)
                self.assertEqual(body, png_sample)
                conn.close()

                # 2. GET /clipboard without Accept: image/png returns JSON text (backwards compatible)
                conn = http.client.HTTPConnection("127.0.0.1", port, timeout=3.0)
                conn.request(
                    "GET",
                    "/clipboard",
                    headers={"X-Hi0-Launcher-Token": test_token},
                )
                resp = conn.getresponse()
                data = json.loads(resp.read().decode("utf-8"))
                self.assertEqual(resp.status, 200)
                self.assertEqual(data, {"ok": True, "text": text_sample})
                self.assertEqual(resp.getheader("X-Hi0-Clipboard-Sha256"), text_sha256)
                conn.close()

                # 3. GET /clipboard with Accept: image/png falls back to JSON text when image/png is absent
                clipboard_types = "text/plain;charset=utf-8\n"
                guest_launcher._invalidate_clipboard_cache()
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
                data = json.loads(resp.read().decode("utf-8"))
                self.assertEqual(resp.status, 200)
                self.assertEqual(data, {"ok": True, "text": text_sample})
                conn.close()

                # 4. GET /clipboard terminates oversized wl-paste early and returns 413
                clipboard_types = "image/png\n"
                clipboard_png = b"x" * 128
                guest_launcher._invalidate_clipboard_cache()
                terminated_paste_cmds.clear()
                with mock.patch.object(guest_launcher, "MAX_CLIPBOARD_IMAGE_BYTES", 64):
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
                    err_body = json.loads(resp.read().decode("utf-8"))
                    self.assertEqual(resp.status, 413)
                    self.assertFalse(err_body["ok"])
                    self.assertIn(
                        ["wl-paste", "--no-newline", "--type", "image/png"],
                        terminated_paste_cmds,
                    )
                    conn.close()

                # 5. POST /clipboard with image/png pipes raw bytes to wl-copy --type image/png
                popen_calls.clear()
                conn = http.client.HTTPConnection("127.0.0.1", port, timeout=3.0)
                conn.request(
                    "POST",
                    "/clipboard",
                    body=png_sample,
                    headers={
                        "X-Hi0-Launcher-Token": test_token,
                        "Content-Type": "image/png",
                    },
                )
                resp = conn.getresponse()
                post_data = json.loads(resp.read().decode("utf-8"))
                self.assertEqual(resp.status, 200)
                self.assertTrue(post_data["ok"])
                self.assertEqual(post_data["bytes"], len(png_sample))
                self.assertEqual(post_data["mimeType"], "image/png")
                self.assertEqual(
                    popen_calls, [(["wl-copy", "--type", "image/png"], png_sample)]
                )
                conn.close()

                # 6. POST /clipboard with empty or non-PNG image/png returns 400
                conn = http.client.HTTPConnection("127.0.0.1", port, timeout=3.0)
                conn.request(
                    "POST",
                    "/clipboard",
                    body=b"",
                    headers={
                        "X-Hi0-Launcher-Token": test_token,
                        "Content-Type": "image/png",
                    },
                )
                resp = conn.getresponse()
                resp.read()
                self.assertEqual(resp.status, 400)
                conn.close()

                conn = http.client.HTTPConnection("127.0.0.1", port, timeout=3.0)
                conn.request(
                    "POST",
                    "/clipboard",
                    body=b"<html>not-a-png</html>",
                    headers={
                        "X-Hi0-Launcher-Token": test_token,
                        "Content-Type": "image/png",
                    },
                )
                resp = conn.getresponse()
                resp.read()
                self.assertEqual(resp.status, 400)
                conn.close()

                # 7. POST /clipboard with image/png > MAX_CLIPBOARD_IMAGE_BYTES returns 413
                with mock.patch.object(guest_launcher, "MAX_CLIPBOARD_IMAGE_BYTES", 64):
                    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=3.0)
                    conn.request(
                        "POST",
                        "/clipboard",
                        body=b"p" * 65,
                        headers={
                            "X-Hi0-Launcher-Token": test_token,
                            "Content-Type": "image/png",
                        },
                    )
                    resp = conn.getresponse()
                    resp.read()
                    self.assertEqual(resp.status, 413)
                    conn.close()

                # 8. POST /clipboard with empty JSON text invokes wl-copy --clear
                run_calls.clear()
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
                clear_data = json.loads(resp.read().decode("utf-8"))
                self.assertEqual(resp.status, 200)
                self.assertTrue(clear_data["ok"])
                self.assertTrue(clear_data["cleared"])
                self.assertIn(["wl-copy", "--clear"], run_calls)
                conn.close()

                # 9. AuthProxyHandler allows image/png > MAX_JSON_BODY_BYTES on POST /clipboard
                #    while keeping MAX_JSON_BODY_BYTES on other endpoints and rejecting > MAX_CLIPBOARD_IMAGE_BYTES.
                with tempfile.TemporaryDirectory(prefix="hi0-clip-proxy-") as tmp_dir:
                    sock_path = os.path.join(tmp_dir, "backend.sock")
                    backend_srv = guest_launcher.ThreadingUnixStreamHTTPServer(
                        sock_path, guest_launcher.Handler
                    )
                    backend_srv.allowed_peer_uid = os.getuid()
                    t_backend = threading.Thread(
                        target=backend_srv.serve_forever, daemon=True
                    )
                    t_backend.start()
                    proxy_srv = auth_proxy.AuthProxyHTTPServer(
                        ("127.0.0.1", 0),
                        auth_proxy.AuthProxyHandler,
                    )
                    proxy_srv.backend_socket = sock_path
                    proxy_port = proxy_srv.server_address[1]
                    t_proxy = threading.Thread(
                        target=proxy_srv.serve_forever, daemon=True
                    )
                    t_proxy.start()
                    try:
                        with (
                            mock.patch.object(auth_proxy, "MAX_JSON_BODY_BYTES", 32),
                            mock.patch.object(
                                auth_proxy, "MAX_CLIPBOARD_IMAGE_BYTES", 128
                            ),
                            mock.patch.object(
                                guest_launcher, "MAX_CLIPBOARD_IMAGE_BYTES", 128
                            ),
                        ):
                            # 64-byte PNG passes proxy (> 32 JSON cap, <= 128 image cap)
                            conn = http.client.HTTPConnection(
                                "127.0.0.1", proxy_port, timeout=3.0
                            )
                            conn.request(
                                "POST",
                                "/clipboard",
                                body=b"\x89PNG\r\n\x1a\n" + b"P" * 56,
                                headers={
                                    "X-Hi0-Launcher-Token": test_token,
                                    "Content-Type": "image/png",
                                },
                            )
                            resp = conn.getresponse()
                            resp.read()
                            self.assertEqual(resp.status, 200)
                            conn.close()

                            # 129-byte PNG rejected with 413 by proxy
                            conn = http.client.HTTPConnection(
                                "127.0.0.1", proxy_port, timeout=3.0
                            )
                            conn.request(
                                "POST",
                                "/clipboard",
                                body=b"P" * 129,
                                headers={
                                    "X-Hi0-Launcher-Token": test_token,
                                    "Content-Type": "image/png",
                                },
                            )
                            resp = conn.getresponse()
                            resp.read()
                            self.assertEqual(resp.status, 413)
                            conn.close()

                            # 64-byte JSON on /launch still rejected with 413 (> 32 JSON cap)
                            conn = http.client.HTTPConnection(
                                "127.0.0.1", proxy_port, timeout=3.0
                            )
                            conn.request(
                                "POST",
                                "/launch",
                                body=b'{"app":"' + b"a" * 50 + b'"}',
                                headers={
                                    "X-Hi0-Launcher-Token": test_token,
                                    "Content-Type": "application/json",
                                },
                            )
                            resp = conn.getresponse()
                            resp.read()
                            self.assertEqual(resp.status, 413)
                            conn.close()
                    finally:
                        proxy_srv.shutdown()
                        proxy_srv.server_close()
                        backend_srv.shutdown()
                        backend_srv.server_close()
        finally:
            guest_launcher._invalidate_clipboard_cache()
            server.shutdown()
            server.server_close()

    def test_clipboard_etag_head_cache_and_invalidation(self) -> None:
        import hashlib
        import http.client
        import io
        import tempfile
        import time

        from hi0_guest import auth_proxy, http_lite

        png_a = b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR-png-alpha"
        png_a_sha = hashlib.sha256(png_a).hexdigest()
        png_a_etag = f'"image/png:{png_a_sha}"'
        png_b = b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR-png-beta-updated"
        png_b_sha = hashlib.sha256(png_b).hexdigest()
        png_b_etag = f'"image/png:{png_b_sha}"'
        text_a = "clipboard-etag-text"
        text_a_sha = hashlib.sha256(text_a.encode("utf-8")).hexdigest()
        text_a_etag = f'"text/plain:{text_a_sha}"'
        test_token = "clip-etag-token-" + "e" * 32

        clip_types = "image/png\ntext/plain\n"
        clip_png = png_a
        clip_text = text_a
        wl_paste_calls: list[list[str]] = []
        wl_paste_lock = threading.Lock()
        first_paste_entered = threading.Event()
        release_first_paste = threading.Event()
        block_next_paste = {"active": False}

        def _fake_popen(cmd: list[str], **kwargs: object) -> mock.MagicMock:
            nonlocal clip_types, clip_png, clip_text
            if cmd and cmd[0] == "wl-paste":
                with wl_paste_lock:
                    wl_paste_calls.append(list(cmd))
                if block_next_paste["active"] and cmd == ["wl-paste", "--list-types"]:
                    first_paste_entered.set()
                    release_first_paste.wait(timeout=2.0)
                if cmd == ["wl-paste", "--list-types"]:
                    stream = io.BytesIO(clip_types.encode("utf-8"))
                elif cmd == ["wl-paste", "--no-newline", "--type", "image/png"]:
                    stream = io.BytesIO(clip_png)
                elif cmd == ["wl-paste", "--no-newline"]:
                    stream = io.BytesIO(clip_text.encode("utf-8"))
                else:
                    stream = io.BytesIO(b"")
                proc = mock.MagicMock()
                proc.stdout = stream
                proc.returncode = 0
                proc.poll.return_value = None
                proc.wait.return_value = 0
                return proc

            buf = bytearray()
            proc = mock.MagicMock()
            proc.poll.return_value = None
            proc.stdin = mock.MagicMock()
            proc.stdin.write.side_effect = lambda b: buf.extend(b)

            def _on_close() -> None:
                nonlocal clip_types, clip_png, clip_text
                if "--type" in cmd and "image/png" in cmd:
                    clip_types = "image/png\n"
                    clip_png = bytes(buf)
                else:
                    clip_types = "text/plain\n"
                    clip_text = bytes(buf).decode("utf-8", errors="replace")

            proc.stdin.close.side_effect = _on_close
            return proc

        guest_launcher._invalidate_clipboard_cache()
        with tempfile.TemporaryDirectory(prefix="hi0-clip-etag-") as tmpdir:
            sock_path = os.path.join(tmpdir, "launcher.sock")
            backend_srv = guest_launcher.ThreadingUnixStreamHTTPServer(
                sock_path, guest_launcher.Handler
            )
            backend_srv.allowed_peer_uid = os.getuid()
            t_backend = threading.Thread(target=backend_srv.serve_forever, daemon=True)
            t_backend.start()

            proxy_srv = auth_proxy.AuthProxyHTTPServer(
                ("127.0.0.1", 0), auth_proxy.AuthProxyHandler
            )
            proxy_srv.backend_socket = sock_path
            proxy_port = proxy_srv.server_address[1]
            t_proxy = threading.Thread(target=proxy_srv.serve_forever, daemon=True)
            t_proxy.start()
            try:
                with (
                    mock.patch.object(http_lite, "_LAUNCHER_TOKEN", test_token),
                    mock.patch.object(guest_launcher, "_LAUNCHER_TOKEN", test_token),
                    mock.patch.object(subprocess, "Popen", side_effect=_fake_popen),
                ):
                    # 1. HEAD /clipboard seeds ETag + SHA-256 with 0 body bytes through auth_proxy
                    conn = http.client.HTTPConnection(
                        "127.0.0.1", proxy_port, timeout=3.0
                    )
                    conn.request(
                        "HEAD",
                        "/clipboard",
                        headers={
                            "X-Hi0-Launcher-Token": test_token,
                            "Accept": "image/png, application/json",
                        },
                    )
                    resp = conn.getresponse()
                    head_body = resp.read()
                    self.assertEqual(resp.status, 200)
                    self.assertEqual(head_body, b"")
                    self.assertEqual(resp.getheader("Content-Type"), "image/png")
                    self.assertEqual(resp.getheader("ETag"), png_a_etag)
                    self.assertEqual(
                        resp.getheader("X-Hi0-Clipboard-Sha256"), png_a_sha
                    )
                    self.assertEqual(resp.getheader("Cache-Control"), "no-store")
                    self.assertEqual(
                        resp.getheader("X-Content-Type-Options"), "nosniff"
                    )
                    conn.close()
                    self.assertEqual(len(wl_paste_calls), 2)

                    # 2. Two unchanged GET /clipboard retries within 200ms TTL return 304
                    #    with 0 body bytes and reuse the cached snapshot (still <= 2 wl-paste calls)
                    for tag_header in (png_a_etag, f'"other:0", W/{png_a_etag}'):
                        conn = http.client.HTTPConnection(
                            "127.0.0.1", proxy_port, timeout=3.0
                        )
                        conn.request(
                            "GET",
                            "/clipboard",
                            headers={
                                "X-Hi0-Launcher-Token": test_token,
                                "Accept": "image/png, application/json",
                                "If-None-Match": tag_header,
                            },
                        )
                        resp = conn.getresponse()
                        body_304 = resp.read()
                        self.assertEqual(resp.status, 304)
                        self.assertEqual(body_304, b"")
                        self.assertEqual(resp.getheader("ETag"), png_a_etag)
                        self.assertEqual(
                            resp.getheader("X-Hi0-Clipboard-Sha256"), png_a_sha
                        )
                        self.assertEqual(resp.getheader("Cache-Control"), "no-store")
                        self.assertEqual(
                            resp.getheader("X-Content-Type-Options"), "nosniff"
                        )
                        conn.close()
                    self.assertEqual(len(wl_paste_calls), 2)

                    # 3. POST /clipboard with new PNG invalidates cache immediately
                    conn = http.client.HTTPConnection(
                        "127.0.0.1", proxy_port, timeout=3.0
                    )
                    conn.request(
                        "POST",
                        "/clipboard",
                        body=png_b,
                        headers={
                            "X-Hi0-Launcher-Token": test_token,
                            "Content-Type": "image/png",
                        },
                    )
                    resp = conn.getresponse()
                    self.assertEqual(resp.status, 200)
                    resp.read()
                    conn.close()

                    # Next GET with old If-None-Match observes new PNG immediately (200 OK)
                    conn = http.client.HTTPConnection(
                        "127.0.0.1", proxy_port, timeout=3.0
                    )
                    conn.request(
                        "GET",
                        "/clipboard",
                        headers={
                            "X-Hi0-Launcher-Token": test_token,
                            "Accept": "image/png, application/json",
                            "If-None-Match": png_a_etag,
                        },
                    )
                    resp = conn.getresponse()
                    body_new = resp.read()
                    self.assertEqual(resp.status, 200)
                    self.assertEqual(body_new, png_b)
                    self.assertEqual(resp.getheader("ETag"), png_b_etag)
                    self.assertEqual(
                        resp.getheader("X-Hi0-Clipboard-Sha256"), png_b_sha
                    )
                    conn.close()

                    # 4. POST /clipboard with text invalidates cache immediately; HEAD + 304 work for text
                    conn = http.client.HTTPConnection(
                        "127.0.0.1", proxy_port, timeout=3.0
                    )
                    conn.request(
                        "POST",
                        "/clipboard",
                        body=json.dumps({"text": text_a}).encode("utf-8"),
                        headers={
                            "X-Hi0-Launcher-Token": test_token,
                            "Content-Type": "application/json",
                        },
                    )
                    resp = conn.getresponse()
                    self.assertEqual(resp.status, 200)
                    resp.read()
                    conn.close()

                    conn = http.client.HTTPConnection(
                        "127.0.0.1", proxy_port, timeout=3.0
                    )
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
                    self.assertEqual(resp.getheader("Content-Type"), "application/json")
                    self.assertEqual(resp.getheader("ETag"), text_a_etag)
                    self.assertEqual(
                        resp.getheader("X-Hi0-Clipboard-Sha256"), text_a_sha
                    )
                    conn.close()

                    conn = http.client.HTTPConnection(
                        "127.0.0.1", proxy_port, timeout=3.0
                    )
                    conn.request(
                        "GET",
                        "/clipboard",
                        headers={
                            "X-Hi0-Launcher-Token": test_token,
                            "Accept": "image/png, application/json",
                            "If-None-Match": text_a_etag,
                        },
                    )
                    resp = conn.getresponse()
                    self.assertEqual(resp.status, 304)
                    self.assertEqual(resp.read(), b"")
                    self.assertEqual(resp.getheader("ETag"), text_a_etag)
                    conn.close()

                    # 5. Concurrent requests coalesce via single-flight (at most 2 wl-paste calls)
                    guest_launcher._invalidate_clipboard_cache()
                    clip_types = "image/png\n"
                    clip_png = png_a
                    wl_paste_calls.clear()
                    block_next_paste["active"] = True
                    results: list[tuple[int, str | None]] = []

                    def _worker() -> None:
                        c = http.client.HTTPConnection(
                            "127.0.0.1", proxy_port, timeout=3.0
                        )
                        c.request(
                            "HEAD",
                            "/clipboard",
                            headers={
                                "X-Hi0-Launcher-Token": test_token,
                                "Accept": "image/png, application/json",
                            },
                        )
                        r = c.getresponse()
                        r.read()
                        results.append((r.status, r.getheader("ETag")))
                        c.close()

                    t1 = threading.Thread(target=_worker)
                    t2 = threading.Thread(target=_worker)
                    t1.start()
                    self.assertTrue(first_paste_entered.wait(timeout=2.0))
                    t2.start()
                    time.sleep(0.03)
                    block_next_paste["active"] = False
                    release_first_paste.set()
                    t1.join(timeout=3.0)
                    t2.join(timeout=3.0)
                    self.assertEqual(results, [(200, png_a_etag), (200, png_a_etag)])
                    self.assertEqual(len(wl_paste_calls), 2)
            finally:
                guest_launcher._invalidate_clipboard_cache()
                proxy_srv.shutdown()
                proxy_srv.server_close()
                backend_srv.shutdown()
                backend_srv.server_close()


class GuestLauncherShutdownTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.patches: list[Any] = [
            mock.patch.object(guest_launcher, "PROCESSES", {}),
            mock.patch.object(guest_launcher, "RETIRED_PROCS", []),
        ]
        for p in self.patches:
            p.start()
        guest_launcher._LAUNCHER_SHUTDOWN_EVENT.clear()

    def tearDown(self) -> None:
        guest_launcher._LAUNCHER_SHUTDOWN_EVENT.clear()
        for p in reversed(self.patches):
            p.stop()
        self.tmp.cleanup()

    def test_shutdown_launcher_children_handles_wait_timeouts_and_escalates_to_sigkill(
        self,
    ) -> None:
        calls: list[tuple[str, str]] = []

        class _SlowProc:
            def __init__(self, name: str, pid: int, timeout_on_kill_wait: bool) -> None:
                self.name = name
                self.pid = pid
                self.timeout_on_kill_wait = timeout_on_kill_wait
                self.killed = False
                self.wait_calls = 0

            def poll(self) -> int | None:
                return None

            def terminate(self) -> None:
                calls.append((self.name, "terminate"))

            def kill(self) -> None:
                self.killed = True
                calls.append((self.name, "kill"))

            def wait(self, timeout: float | None = None) -> int:
                self.wait_calls += 1
                if not self.killed:
                    calls.append((self.name, "wait-term-timeout"))
                    raise subprocess.TimeoutExpired(self.name, timeout or 0.0)
                if self.timeout_on_kill_wait:
                    calls.append((self.name, "wait-kill-timeout"))
                    raise subprocess.TimeoutExpired(self.name, timeout or 0.0)
                calls.append((self.name, "wait-kill-ok"))
                return -9

        p1 = _SlowProc("app1", 40001, timeout_on_kill_wait=True)
        p2 = _SlowProc("app2", 40002, timeout_on_kill_wait=False)
        guest_launcher.PROCESSES["app1"] = p1
        guest_launcher.RETIRED_PROCS.append(p2)

        with mock.patch.object(os, "getpgid", return_value=os.getpgrp()):
            terminated = guest_launcher.shutdown_launcher_children(grace_sec=0.05)

        self.assertEqual(terminated, 2)
        self.assertEqual(guest_launcher.PROCESSES, {})
        self.assertEqual(guest_launcher.RETIRED_PROCS, [])
        self.assertTrue(guest_launcher._LAUNCHER_SHUTDOWN_EVENT.is_set())
        self.assertTrue(p1.killed)
        self.assertTrue(p2.killed)
        self.assertIn(("app1", "wait-term-timeout"), calls)
        self.assertIn(("app1", "wait-kill-timeout"), calls)
        self.assertIn(("app2", "kill"), calls)
        self.assertIn(("app2", "wait-kill-ok"), calls)

        # Repeated calls are idempotent and return 0 once tables are cleared
        self.assertEqual(guest_launcher.shutdown_launcher_children(grace_sec=0.05), 0)

    def test_shutdown_launcher_children_kills_isolated_process_group_descendants(
        self,
    ) -> None:
        child_pid_file = os.path.join(self.tmp.name, "descendant.pid")
        # Parent ignores SIGTERM, spawns a long-lived descendant in the same
        # process group, writes descendant PID, then sleeps.
        script = (
            "import signal, subprocess, sys, time\n"
            "signal.signal(signal.SIGTERM, signal.SIG_IGN)\n"
            "child = subprocess.Popen([sys.executable, '-c', 'import time; time.sleep(60)'])\n"
            f"with open({child_pid_file!r}, 'w', encoding='utf-8') as f:\n"
            "    f.write(str(child.pid))\n"
            "    f.flush()\n"
            "time.sleep(60)\n"
        )
        parent = subprocess.Popen(
            [sys.executable, "-c", script],
            start_new_session=True,
        )
        descendant_pid: int | None = None
        try:
            deadline = time.monotonic() + 5.0
            while time.monotonic() < deadline:
                if os.path.exists(child_pid_file):
                    with open(child_pid_file, encoding="utf-8") as f:
                        raw = f.read().strip()
                    if raw.isdigit():
                        descendant_pid = int(raw)
                        break
                time.sleep(0.02)
            self.assertIsNotNone(descendant_pid, "descendant process did not start")
            assert descendant_pid is not None

            guest_launcher.PROCESSES["slow-tree"] = parent
            terminated = guest_launcher.shutdown_launcher_children(grace_sec=0.05)
            self.assertEqual(terminated, 1)
            self.assertIsNotNone(parent.poll())

            # Wait briefly for kernel teardown of the killed descendant
            kill_deadline = time.monotonic() + 2.0
            descendant_alive = True
            while time.monotonic() < kill_deadline:
                try:
                    os.kill(descendant_pid, 0)
                except ProcessLookupError:
                    descendant_alive = False
                    break
                time.sleep(0.02)
            self.assertFalse(
                descendant_alive,
                f"descendant pid {descendant_pid} survived process-group SIGKILL",
            )
        finally:
            if parent.poll() is None:
                with contextlib.suppress(OSError):
                    os.killpg(os.getpgid(parent.pid), signal.SIGKILL)
                with contextlib.suppress(OSError, subprocess.SubprocessError):
                    parent.wait(timeout=1.0)
            if descendant_pid is not None:
                with contextlib.suppress(OSError):
                    os.kill(descendant_pid, signal.SIGKILL)

    def test_shutdown_launcher_children_same_pgrp_fallback_and_reaped_guard(
        self,
    ) -> None:
        same_pgrp_proc = mock.MagicMock()
        same_pgrp_proc.pid = os.getpid()
        same_pgrp_proc.poll.side_effect = [None, 0, 0]

        reaped_proc = mock.MagicMock()
        reaped_proc.pid = 55555
        reaped_proc.poll.return_value = 0

        guest_launcher.PROCESSES["same-pgrp"] = same_pgrp_proc
        guest_launcher.RETIRED_PROCS.append(reaped_proc)

        with (
            mock.patch.object(os, "getpgid", wraps=os.getpgid) as mock_getpgid,
            mock.patch.object(os, "killpg") as mock_killpg,
        ):
            terminated = guest_launcher.shutdown_launcher_children(grace_sec=0.05)

        self.assertEqual(terminated, 1)
        mock_killpg.assert_not_called()
        same_pgrp_proc.terminate.assert_called_once()
        # Already-reaped PID must never be queried via os.getpgid
        for call_args in mock_getpgid.call_args_list:
            self.assertNotEqual(call_args.args[0], reaped_proc.pid)
        reaped_proc.terminate.assert_not_called()
        reaped_proc.kill.assert_not_called()


if __name__ == "__main__":
    unittest.main()
