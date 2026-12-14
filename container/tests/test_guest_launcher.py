import io
import json
import os
import shutil
import sys
import tempfile
import threading
import unittest
import urllib.error
import urllib.request
from http.server import ThreadingHTTPServer
from unittest import mock

CONTAINER_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if CONTAINER_DIR not in sys.path:
    sys.path.insert(0, CONTAINER_DIR)

import guest_launcher  # noqa: E402


class GuestLauncherTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.workspace = os.path.join(self.tmp.name, "workspace")
        self.desktop_sys = os.path.join(self.tmp.name, "usr-apps")
        self.desktop_user = os.path.join(self.tmp.name, "user-apps")
        self.profile_dir = os.path.join(self.tmp.name, "browser-profile")
        self.cache_dir = os.path.join(self.tmp.name, "chromium-cache")
        self.runtime_dir = os.path.join(self.tmp.name, "runtime")
        self.log_dir = os.path.join(self.tmp.name, "logs")
        self.fw_path = os.path.join(self.tmp.name, "hi0-firewall.json")

        for d in (
            self.workspace,
            self.desktop_sys,
            self.desktop_user,
            self.profile_dir,
            self.cache_dir,
            self.runtime_dir,
            self.log_dir,
        ):
            os.makedirs(d, exist_ok=True)

        self.patches = [
            mock.patch.object(guest_launcher, "WORKSPACE_DIR", self.workspace),
            mock.patch.object(guest_launcher, "DESKTOP_APP_DIRS", [self.desktop_sys, self.desktop_user]),
            mock.patch.object(guest_launcher, "PROFILE_DIR", self.profile_dir),
            mock.patch.object(guest_launcher, "CHROMIUM_CACHE_DIR", self.cache_dir),
            mock.patch.object(guest_launcher, "RUNTIME_DIR", self.runtime_dir),
            mock.patch.object(guest_launcher, "WAYLAND_SOCKET", os.path.join(self.runtime_dir, "wayland-0")),
            mock.patch.object(guest_launcher, "WAYLAND_LODPI_SOCKET", os.path.join(self.runtime_dir, "wayland-0-lodpi")),
            mock.patch.object(guest_launcher, "LOG_DIR", self.log_dir),
            mock.patch.object(guest_launcher, "FIREWALL_STATUS_PATH", self.fw_path),
            mock.patch.object(guest_launcher, "PROCESSES", {}),
            mock.patch.object(guest_launcher, "RETIRED_PROCS", []),
            # Isolate unit tests from the host Linux runner's real /proc/net/tcp (GitHub Actions
            # ubuntu-latest runs as UID 1001, which otherwise collides with container SHELLUSER_UID).
            mock.patch.object(guest_launcher, "PROC_NET_TCP_PATHS", (), create=True),
        ]
        for p in self.patches:
            p.start()

    def tearDown(self) -> None:
        for p in reversed(self.patches):
            p.stop()
        self.tmp.cleanup()

    def test_catalog_load_has_builtins_curated_cli_and_presets(self) -> None:
        catalog = guest_launcher.load_app_catalog()
        builtin_ids = {a["id"] for a in catalog["builtins"]}
        self.assertEqual(
            builtin_ids,
            {"chromium", "nautilus", "foot", "canvas", "eog", "gnome-text-editor", "papers"},
        )

        catalog_ids = {a["id"] for a in catalog["catalog"]}
        self.assertTrue(
            {
                "vscode",
                "marimo",
                "jupyterlab",
                "dbeaver",
                "obsidian",
                "siyuan",
                "zotero",
                "libreoffice-writer",
                "libreoffice-calc",
                "libreoffice-impress",
                "okular",
                "losslesscut",
                "blender",
                "inkscape",
                "gimp",
            }.issubset(catalog_ids)
        )
        for item in catalog["catalog"]:
            self.assertIn(item["kind"], ("catalog", "apt", "deb-url", "tarball", "local-service"))
            self.assertIn("title", item)
            if item["kind"] in ("catalog", "apt"):
                self.assertIn("pkg", item)
            elif item["kind"] == "local-service":
                self.assertIn("localService", item)
                self.assertIn("pipPackage", item)
            else:
                self.assertIn("artifactUrl", item)
                self.assertIn("artifactSha256", item)
            self.assertTrue(item.get("bin") or item.get("exec"))
            self.assertIn("category", item)
            self.assertIn("description", item)
            self.assertIn("pinnedInDock", item)

        cli_map = {a["id"]: a for a in catalog["cli"]}
        self.assertEqual(set(cli_map.keys()), {"git", "ripgrep", "jq", "ffmpeg", "pandoc", "nodejs"})
        self.assertEqual(cli_map["ripgrep"]["pkg"], "ripgrep")
        self.assertEqual(cli_map["ripgrep"]["bin"], "rg")
        self.assertEqual(cli_map["nodejs"]["bin"], "node")
        self.assertNotIn("webAppPresets", catalog)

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
            with open(os.path.join(self.desktop_sys, fname), "w", encoding="utf-8") as f:
                f.write(
                    f"""[Desktop Entry]
Name=SkipMe
Exec={py_bin}
{extra}
"""
                )

        # Catalog duplicate (e.g. gimp.desktop) should be deduplicated when exclude_ids includes gimp
        with open(os.path.join(self.desktop_sys, "gimp.desktop"), "w", encoding="utf-8") as f:
            f.write(
                f"""[Desktop Entry]
Type=Application
Name=GNU Image Manipulation Program
Exec={py_bin}
"""
            )

        apps = guest_launcher.discover_desktop_apps(exclude_ids={"gimp"}, exclude_bins={"chromium"})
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

    def test_apps_json_persistence_and_install_validation(self) -> None:
        # Invalid package names rejected without calling sudo
        for bad_pkg in ("../evil", "-rf", "a", "foo;rm -rf /", "UPPERCASE"):
            res = guest_launcher.install_app(bad_pkg)
            self.assertFalse(res["ok"])
            self.assertEqual(res.get("status"), 400)

        # Mock sudo install success -> records package into /workspace/.hi0/apps.json
        fake_done = mock.MagicMock(returncode=0, stdout="", stderr="")
        with mock.patch("subprocess.run", return_value=fake_done) as run_mock, \
             mock.patch.object(guest_launcher, "_is_dpkg_installed", return_value=False), \
             mock.patch.object(guest_launcher, "is_entry_installed", return_value=False):
            res = guest_launcher.install_app("ripgrep")
        self.assertTrue(res["ok"])
        self.assertEqual(res["pkg"], "ripgrep")
        run_mock.assert_called_once()
        self.assertEqual(
            run_mock.call_args[0][0],
            ["sudo", "/usr/local/sbin/hi0-install-app", "ripgrep"],
        )

        manifest = guest_launcher.load_apps_manifest()
        self.assertEqual(manifest["installedPackages"], ["ripgrep"])

        # Corrupt apps.json should degrade gracefully instead of crashing
        manifest_path = guest_launcher.apps_manifest_path()
        with open(manifest_path, "w", encoding="utf-8") as f:
            f.write("{broken json")
        recovered = guest_launcher.load_apps_manifest()
        self.assertEqual(recovered, {"installedPackages": [], "installedDebs": []})

    def test_chromium_tuning_preserved_and_builtin_launch_flags(self) -> None:
        # Missing lodpi socket always falls back to wayland-0
        with mock.patch.dict(os.environ, {}, clear=False):
            os.environ.pop("HI0_CHROMIUM_LODPI", None)
            self.assertEqual(guest_launcher._chromium_wayland_display(), "wayland-0")

        lodpi_sock = os.path.join(self.runtime_dir, "wayland-0-lodpi")
        with open(lodpi_sock, "w", encoding="utf-8") as f:
            f.write("")

        # Auto mode: uses 1x lodpi under software rendering (no GPU), crisp 2x when GPU is active
        with mock.patch.dict(os.environ, {}, clear=False):
            os.environ.pop("HI0_CHROMIUM_LODPI", None)
            with mock.patch.object(guest_launcher, "read_gpu_status", return_value={"chromiumGpu": False}):
                self.assertEqual(guest_launcher._chromium_wayland_display(), "wayland-0-lodpi")
            with mock.patch.object(guest_launcher, "read_gpu_status", return_value={"chromiumGpu": True}):
                self.assertEqual(guest_launcher._chromium_wayland_display(), "wayland-0")

        with mock.patch.dict(os.environ, {"HI0_CHROMIUM_LODPI": "0"}):
            with mock.patch.object(guest_launcher, "read_gpu_status", return_value={"chromiumGpu": False}):
                self.assertEqual(guest_launcher._chromium_wayland_display(), "wayland-0")
        with mock.patch.dict(os.environ, {"HI0_CHROMIUM_LODPI": "1"}):
            with mock.patch.object(guest_launcher, "read_gpu_status", return_value={"chromiumGpu": True}):
                self.assertEqual(guest_launcher._chromium_wayland_display(), "wayland-0-lodpi")

        with mock.patch.dict(os.environ, {}, clear=False):
            os.environ.pop("HI0_CHROMIUM_A11Y", None)
            cmd = guest_launcher.build_app_cmd("chromium", ["https://www.notion.so"])
            self.assertIn("--ozone-platform=wayland", cmd)
            self.assertIn("--num-raster-threads=4", cmd)
            self.assertIn("--disable-smooth-scrolling", cmd)
            self.assertIn("--disable-component-update", cmd)
            self.assertNotIn("--force-renderer-accessibility", cmd)
            self.assertIn(f"--disk-cache-dir={self.cache_dir}", cmd)
            self.assertIn("https://www.notion.so", cmd)

        with mock.patch.dict(os.environ, {"HI0_CHROMIUM_A11Y": "1"}):
            cmd_a11y = guest_launcher.build_app_cmd("chromium", ["https://www.notion.so"])
            self.assertIn("--force-renderer-accessibility", cmd_a11y)

        # All GTK4 builtin system apps must resolve cleanly to executable commands
        self.assertEqual(guest_launcher.build_app_cmd("nautilus"), ["nautilus", "/workspace"])
        self.assertEqual(guest_launcher.build_app_cmd("eog"), ["eog", "/workspace"])
        self.assertEqual(guest_launcher.build_app_cmd("gnome-text-editor"), ["gnome-text-editor"])
        self.assertEqual(guest_launcher.build_app_cmd("papers"), ["papers"])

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
                health_req = urllib.request.Request(f"http://127.0.0.1:{port}/health", headers=auth_headers)
                with urllib.request.urlopen(health_req, timeout=5) as resp:
                    self.assertEqual(resp.status, 200)
                    health = json.loads(resp.read().decode("utf-8"))
                self.assertTrue(health["ok"])
                self.assertTrue(health["firewallActive"])
                self.assertEqual(health["blockedCidrs"], ["10.0.0.0/8", "192.168.0.0/16"])
                self.assertTrue(any(a["id"] == "chromium" and a["pinnedInDock"] for a in health["apps"]))
                self.assertFalse(any(a.get("kind") == "webapp" for a in health["apps"]))

                # Legacy /apps/webapp endpoints are removed (404)
                req = urllib.request.Request(
                    f"http://127.0.0.1:{port}/apps/webapp",
                    data=json.dumps({"title": "Linear Custom", "url": "https://linear.app/team"}).encode("utf-8"),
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

                # POST /launch with a direct URL opens a Chromium browser tab with tuned flags
                fake_proc = mock.MagicMock()
                fake_proc.pid = 4242
                fake_proc.poll.return_value = None
                with mock.patch.object(guest_launcher, "is_running", side_effect=[(False, None), (False, None), (True, 4242)]), \
                     mock.patch.object(guest_launcher, "_is_pid_alive_non_zombie", return_value=True), \
                     mock.patch.object(guest_launcher, "_is_binary_available", return_value=True), \
                     mock.patch("subprocess.Popen", return_value=fake_proc) as popen_mock:
                    launch_req = urllib.request.Request(
                        f"http://127.0.0.1:{port}/launch",
                        data=json.dumps({"app": "https://www.notion.so"}).encode("utf-8"),
                        headers={"Content-Type": "application/json", **auth_headers},
                        method="POST",
                    )
                    with urllib.request.urlopen(launch_req, timeout=5) as resp:
                        self.assertEqual(resp.status, 200)
                        launched = json.loads(resp.read().decode("utf-8"))
                self.assertTrue(launched["ok"])
                self.assertEqual(launched["app"], "chromium")
                self.assertEqual(launched["openedUrl"], "https://www.notion.so")
                self.assertTrue(launched.get("cdp"))
                spawn_cmd = popen_mock.call_args[0][0]
                cmd_text = " ".join(spawn_cmd)
                self.assertIn("--remote-debugging-pipe", cmd_text)
                self.assertIn("/browser/t/", cmd_text)
                self.assertIn("--num-raster-threads=4", cmd_text)
                self.assertIn(f"--disk-cache-dir={self.cache_dir}", cmd_text)
                self.assertEqual(popen_mock.call_args[1]["env"]["WAYLAND_DISPLAY"], "wayland-0")
                self.assertNotIn("HI0_LAUNCHER_TOKEN", popen_mock.call_args[1]["env"])
        finally:
            server.shutdown()
            server.server_close()

    def test_direct_url_launch_opens_chromium_tab_without_spawning_webapp_entry(self) -> None:
        fake_cdp = mock.MagicMock()
        fake_cdp._closed = False
        fake_cdp.get_targets.side_effect = [
            [],
            [{"targetId": "T-TAB-1", "type": "page", "url": "https://httpbin.org/forms/post", "title": "httpbin"}],
            [{"targetId": "T-TAB-1", "type": "page", "url": "https://httpbin.org/forms/post", "title": "httpbin"}],
        ]
        fake_proc = mock.MagicMock(pid=7001)
        fake_proc.poll.return_value = None
        os.makedirs(guest_launcher.PROFILE_DIR, exist_ok=True)
        sock_path = os.path.join(guest_launcher.PROFILE_DIR, "SingletonSocket")
        with open(sock_path, "w", encoding="utf-8") as f:
            f.write("")

        with mock.patch.object(guest_launcher, "CDP_CLIENT", fake_cdp), \
             mock.patch.object(guest_launcher, "_is_pid_alive_non_zombie", return_value=True), \
             mock.patch.object(guest_launcher, "_is_binary_available", return_value=True), \
             mock.patch("subprocess.run", return_value=mock.MagicMock(returncode=0, stdout="")) as run_mock, \
             mock.patch("subprocess.Popen") as popen_mock:
            guest_launcher.PROCESSES["chromium"] = fake_proc
            res = guest_launcher.launch_app("https://httpbin.org/forms/post")
            self.assertTrue(res["ok"])
            self.assertEqual(res["app"], "chromium")
            self.assertEqual(res["targetId"], "T-TAB-1")
            self.assertTrue(res["cdp"])
            # Never spawns a second competing Chromium against PROFILE_DIR
            popen_mock.assert_not_called()
            run_mock.assert_called_once()
            self.assertIn("/browser/t/", " ".join(run_mock.call_args[0][0]))
            st = guest_launcher.status_payload()
            self.assertFalse(any(a.get("kind") == "webapp" for a in st["apps"]))

    def test_parse_proc_stat_filters_zombies(self) -> None:
        self.assertEqual(guest_launcher._parse_proc_stat_state("206 (chromium) Z 1 206"), "Z")
        self.assertEqual(guest_launcher._parse_proc_stat_state("207 (chrome (main)) S 1 207"), "S")
        self.assertEqual(guest_launcher._parse_proc_stat_state("208 (foot) R 1 208"), "R")

    def test_atspi_app_matches_wayland_appid_to_atspi_name(self) -> None:
        self.assertTrue(guest_launcher._atspi_app_matches("org.gnome.TextEditor", "gnome-text-editor"))
        self.assertTrue(guest_launcher._atspi_app_matches("gnome-text-editor", "gnome-text-editor"))
        self.assertTrue(guest_launcher._atspi_app_matches("nautilus", "org.gnome.Nautilus"))
        self.assertFalse(guest_launcher._atspi_app_matches("nautilus", "gnome-text-editor"))

    def test_is_running_skips_cli_and_uses_exact_comm_match(self) -> None:
        with mock.patch("subprocess.run") as run_mock:
            running, pid = guest_launcher.is_running("ripgrep")
        self.assertEqual((running, pid), (False, None))
        run_mock.assert_not_called()

        proc_dir = os.path.join(self.tmp.name, "fake-proc")
        gui_uid = guest_launcher._resolve_guiuser_uid() if hasattr(guest_launcher, "_resolve_guiuser_uid") else os.getuid()
        # PID 1234: alive guiuser process with 15-char truncated comm
        os.makedirs(os.path.join(proc_dir, "1234"), exist_ok=True)
        with open(os.path.join(proc_dir, "1234", "comm"), "w", encoding="utf-8") as f:
            f.write("super-long-bina\n")
        with open(os.path.join(proc_dir, "1234", "status"), "w", encoding="utf-8") as f:
            f.write(f"Name:\tsuper-long-bina\nState:\tS (sleeping)\nUid:\t{gui_uid}\t{gui_uid}\t{gui_uid}\t{gui_uid}\n")
        # PID 1111: shelluser (non-guiuser) process with same comm (must be ignored!)
        other_uid = gui_uid + 1
        os.makedirs(os.path.join(proc_dir, "1111"), exist_ok=True)
        with open(os.path.join(proc_dir, "1111", "comm"), "w", encoding="utf-8") as f:
            f.write("super-long-bina\n")
        with open(os.path.join(proc_dir, "1111", "status"), "w", encoding="utf-8") as f:
            f.write(f"Name:\tsuper-long-bina\nState:\tS (sleeping)\nUid:\t{other_uid}\t{other_uid}\t{other_uid}\t{other_uid}\n")
        # PID 1050: zombie guiuser process (must be ignored!)
        os.makedirs(os.path.join(proc_dir, "1050"), exist_ok=True)
        with open(os.path.join(proc_dir, "1050", "comm"), "w", encoding="utf-8") as f:
            f.write("zombie-app\n")
        with open(os.path.join(proc_dir, "1050", "status"), "w", encoding="utf-8") as f:
            f.write(f"Name:\tzombie-app\nState:\tZ (zombie)\nUid:\t{gui_uid}\t{gui_uid}\t{gui_uid}\t{gui_uid}\n")

        with mock.patch.object(guest_launcher, "PROC_ROOT", proc_dir, create=True), \
             mock.patch("subprocess.run") as run_mock:
            running, pid = guest_launcher.is_running(
                "custom-editor",
                meta={"id": "custom-editor", "kind": "desktop", "bin": "/usr/bin/super-long-binary-name"},
            )
            z_running, z_pid = guest_launcher.is_running(
                "zombie-app",
                meta={"id": "zombie-app", "kind": "desktop", "bin": "/usr/bin/zombie-app"},
            )
        self.assertEqual((running, pid), (True, 1234))
        self.assertEqual((z_running, z_pid), (False, None))
        run_mock.assert_not_called()

    def test_chromium_clears_crash_restore_preferences_and_flags(self) -> None:
        default_dir = os.path.join(self.profile_dir, "Default")
        os.makedirs(default_dir, exist_ok=True)
        prefs_path = os.path.join(default_dir, "Preferences")
        with open(prefs_path, "w", encoding="utf-8") as f:
            json.dump(
                {
                    "download": {"default_directory": "/workspace/downloads"},
                    "profile": {"exit_type": "Crashed", "exited_cleanly": False, "name": "Person 1"},
                },
                f,
            )

        cmd = guest_launcher.build_app_cmd("chromium")
        self.assertIn("--no-default-browser-check", cmd)
        self.assertIn("--hide-crash-restore-bubble", cmd)
        self.assertIn("--disable-session-crashed-bubble", cmd)

        with open(prefs_path, "r", encoding="utf-8") as f:
            prefs = json.load(f)
        self.assertEqual(prefs["profile"]["exit_type"], "Normal")
        self.assertIs(prefs["profile"]["exited_cleanly"], True)
        self.assertEqual(prefs["profile"]["name"], "Person 1")
        self.assertEqual(prefs["download"]["default_directory"], "/workspace/downloads")
        self.assertIs(prefs["browser"]["custom_chrome_frame"], False)
        self.assertIs(prefs["vertical_tabs"]["enabled"], True)
        self.assertIn("--enable-features=VerticalTabs,VerticalTabsLaunch", cmd)

    def test_relaunch_with_args_forwards_to_running_chromium_and_gtk_apps(self) -> None:
        running_chromium = mock.MagicMock()
        running_chromium = mock.MagicMock()
        running_chromium.pid = os.getpid()
        running_chromium.poll.return_value = None
        guest_launcher.PROCESSES["chromium"] = running_chromium

        singleton_sock = os.path.join(guest_launcher.PROFILE_DIR, "SingletonSocket")
        os.makedirs(guest_launcher.PROFILE_DIR, exist_ok=True)
        with open(singleton_sock, "w", encoding="utf-8") as f:
            f.write("")

        fake_cdp = mock.MagicMock()
        fake_cdp._closed = False
        target_calls = {"n": 0}

        def fake_get_targets():
            target_calls["n"] += 1
            if target_calls["n"] == 1:
                return []
            return [{"type": "page", "targetId": "tab-99", "url": "file:///workspace/out/report.html"}]

        fake_cdp.get_targets.side_effect = fake_get_targets
        fake_cdp.call.return_value = {"result": {"frameId": "main"}}
        with mock.patch.object(guest_launcher, "CDP_CLIENT", fake_cdp), \
             mock.patch.object(guest_launcher, "is_entry_installed", return_value=True), \
             mock.patch.object(guest_launcher, "_is_binary_available", return_value=True), \
             mock.patch("subprocess.run", return_value=mock.MagicMock(returncode=0)):
            res = guest_launcher.launch_app("chromium", ["/workspace/out/report.html"])
        self.assertTrue(res["ok"])
        self.assertTrue(res["alreadyRunning"])
        self.assertEqual(res["openedUrl"], "file:///workspace/out/report.html")
        self.assertEqual(res["targetId"], "tab-99")
        fake_cdp.call.assert_any_call("Page.navigate", {"url": "file:///workspace/out/report.html"}, "tab-99")

        running_nautilus = mock.MagicMock()
        running_nautilus.pid = os.getpid()
        running_nautilus.poll.return_value = None
        guest_launcher.PROCESSES["nautilus"] = running_nautilus

        helper_proc = mock.MagicMock()
        helper_proc.pid = 7003
        helper_proc.poll.return_value = None
        with mock.patch.object(guest_launcher, "is_entry_installed", return_value=True), \
             mock.patch("subprocess.Popen", return_value=helper_proc) as popen_mock:
            nres = guest_launcher.launch_app("nautilus", ["/workspace/out/tcga-lihc-wgcna"])
        self.assertTrue(nres["ok"])
        self.assertTrue(nres["alreadyRunning"])
        self.assertEqual(nres["forwardedArgs"], ["/workspace/out/tcga-lihc-wgcna"])
        self.assertEqual(popen_mock.call_args[0][0], ["nautilus", "/workspace/out/tcga-lihc-wgcna"])

    def test_status_payload_includes_resource_profile(self) -> None:
        fake_disk = mock.MagicMock(total=64 * (1024 ** 3), free=42 * (1024 ** 3))
        fake_meminfo = "MemTotal:        4194304 kB\nMemAvailable:    2097152 kB\n"
        with mock.patch("shutil.disk_usage", return_value=fake_disk), \
             mock.patch("os.cpu_count", return_value=4), \
             mock.patch("os.path.isfile", side_effect=lambda p: p == "/proc/meminfo"), \
             mock.patch("builtins.open", mock.mock_open(read_data=fake_meminfo)):
            res = guest_launcher.read_resource_profile()
        self.assertEqual(res["cpuCores"], 4)
        self.assertEqual(res["memoryTotalMb"], 4096)
        self.assertEqual(res["memoryAvailableMb"], 2048)
        self.assertEqual(res["diskTotalGb"], 64.0)
        self.assertEqual(res["diskFreeGb"], 42.0)

        with mock.patch.object(guest_launcher, "read_resource_profile", return_value=res):
            st = guest_launcher.status_payload()
        self.assertEqual(st["resources"], res)

    def test_apply_theme_and_environment_inspector_and_pkg_validation(self) -> None:
        real_isdir = os.path.isdir
        with mock.patch("os.path.isdir", side_effect=lambda p: False if p == "/home/guiuser" else real_isdir(p)), \
             mock.patch("os.path.expanduser", return_value=self.tmp.name), \
             mock.patch("shutil.which", return_value=None):
            res_light = guest_launcher.apply_theme("light")
            self.assertTrue(res_light["ok"])
            self.assertEqual(res_light["theme"], "light")
            gtk4 = os.path.join(self.tmp.name, ".config", "gtk-4.0", "settings.ini")
            with open(gtk4, "r", encoding="utf-8") as f:
                self.assertIn("gtk-application-prefer-dark-theme=0", f.read())

            res_dark = guest_launcher.apply_theme("dark")
            self.assertEqual(res_dark["theme"], "dark")
            with open(gtk4, "r", encoding="utf-8") as f:
                self.assertIn("gtk-application-prefer-dark-theme=1", f.read())

        env = guest_launcher.inspect_environment()
        self.assertTrue(env["ok"])
        self.assertIn("python", env)
        self.assertIsInstance(env["python"]["packages"], list)
        self.assertIsInstance(env["cliTools"], list)

        # Reject shell metacharacters in Python package installer
        bad = guest_launcher.manage_python_packages("install", ["numpy; rm -rf /"])
        self.assertFalse(bad["ok"])
        self.assertIn("Invalid Python package specifier", bad["error"])

    def test_canvas_builtin_route_and_legacy_alias(self) -> None:
        server = guest_launcher.ThreadingHTTPServer(("127.0.0.1", 0), guest_launcher.Handler)
        port = server.server_address[1]
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        test_token = "test-launcher-token-canvas"
        auth_headers = {"X-Hi0-Launcher-Token": test_token}
        try:
            with mock.patch.dict(os.environ, {"HI0_LAUNCHER_TOKEN": test_token}):
                for route in ("/apps/canvas", "/apps/draw-guess"):
                    req = urllib.request.Request(f"http://127.0.0.1:{port}{route}", headers=auth_headers)
                    with urllib.request.urlopen(req, timeout=3) as resp:
                        self.assertEqual(resp.status, 200)
                        body = resp.read().decode("utf-8")
                        self.assertIn("画板 · Hi0", body)
                        self.assertIn('aria-label="画板画布"', body)
                        self.assertIn('id="saveBtn"', body)
                        self.assertIn('id="redoBtn"', body)
                        self.assertNotIn('id="agentGateOverlay"', body)
                        self.assertNotIn('id="copyPromptBtn"', body)
                for icon_route in ("/apps/canvas/icon.svg", "/apps/draw-guess/icon.svg"):
                    req = urllib.request.Request(f"http://127.0.0.1:{port}{icon_route}", headers=auth_headers)
                    with urllib.request.urlopen(req, timeout=3) as resp:
                        self.assertEqual(resp.status, 200)
                        svg = resp.read().decode("utf-8")
                        self.assertIn("<svg", svg)
                cfg_req = urllib.request.Request(f"http://127.0.0.1:{port}/apps/canvas/config", headers=auth_headers)
                with urllib.request.urlopen(cfg_req, timeout=3) as resp:
                    self.assertEqual(resp.status, 200)
                    cfg = json.loads(resp.read().decode("utf-8"))
                    self.assertTrue(cfg["ok"])
                    self.assertTrue(cfg["session"]["active"])
        finally:
            server.shutdown()
            server.server_close()

    def test_store_v2_data_driven_launch_and_cdp_loopback_merge(self) -> None:
        merged = guest_launcher.merge_launch_args(
            [
                "--ozone-platform=wayland",
                "--enable-features=UseOzonePlatform",
                "--enable-features=WaylandWindowDecorations,UseOzonePlatform",
                "--remote-debugging-address=0.0.0.0",
            ],
            cdp_port=9230,
            app_id="vscode",
        )
        feature_flags = [a for a in merged if a.startswith("--enable-features=")]
        self.assertEqual(feature_flags, ["--enable-features=UseOzonePlatform,WaylandWindowDecorations"])
        self.assertIn("--remote-debugging-port=9230", merged)
        self.assertIn("--remote-debugging-address=127.0.0.1", merged)
        self.assertNotIn("--remote-debugging-address=0.0.0.0", merged)

        siyuan_cmd = guest_launcher.build_app_cmd("siyuan")
        self.assertEqual(siyuan_cmd[0], "/opt/SiYuan/siyuan")
        self.assertIn("--remote-debugging-port=9233", siyuan_cmd)

        lossless_cmd = guest_launcher.build_app_cmd("losslesscut")
        self.assertEqual(lossless_cmd[0], "/opt/hi0-apps/opt/losslesscut/losslesscut")
        self.assertIn("--remote-debugging-port=9234", lossless_cmd)

        writer_cmd = guest_launcher.build_app_cmd("libreoffice-writer", args=["/workspace/paper.docx"])
        self.assertEqual(
            writer_cmd,
            ["/usr/bin/libreoffice", "--writer", "--nologo", "--norestore", "/workspace/paper.docx"],
        )

        vscode_cmd = guest_launcher.build_app_cmd("vscode")
        self.assertEqual(vscode_cmd[0], "/usr/share/code/code")
        self.assertIn("--remote-debugging-port=9230", vscode_cmd)
        self.assertIn("--remote-debugging-address=127.0.0.1", vscode_cmd)

    def test_pure_wayland_incompatibility_diagnostics_and_early_crash(self) -> None:
        # 1. Known X11-only packages/debs should emit clear warnings; Wayland apps return None
        krita_warn = guest_launcher.check_known_x11_warning("krita")
        self.assertIsNotNone(krita_warn)
        self.assertEqual(krita_warn["code"], "WAYLAND_INCOMPATIBLE")
        self.assertIn("GIMP", krita_warn["suggestion"])

        oo_warn = guest_launcher.check_known_x11_warning("onlyoffice-desktopeditors_10.0.0_arm64.deb")
        self.assertIsNotNone(oo_warn)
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
            diag = guest_launcher.diagnose_wayland_incompatibility("custom-x11-app", sample, exit_code=1)
            self.assertIsNotNone(diag, f"Expected match for: {sample}")
            self.assertEqual(diag["code"], "WAYLAND_INCOMPATIBLE")
            self.assertIn("纯 Wayland", diag["reason"])

        # Clean stderr should not trigger false positive
        self.assertIsNone(
            guest_launcher.diagnose_wayland_incompatibility("custom-ok", "Listening on 127.0.0.1:8000", exit_code=1)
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
        self.assertFalse(err["ok"])
        self.assertEqual(err["code"], "WAYLAND_INCOMPATIBLE")
        self.assertIn("Fake X11 App", err["error"])
        issues = guest_launcher.get_recent_launch_issues("fake-x11")
        self.assertEqual(len(issues), 1)
        self.assertEqual(issues[0]["code"], "WAYLAND_INCOMPATIBLE")

    def test_legacy_webapps_ignored_and_vault_events_ram_only(self) -> None:
        manifest_path = guest_launcher.apps_manifest_path()
        os.makedirs(os.path.dirname(manifest_path), exist_ok=True)
        with open(manifest_path, "w", encoding="utf-8") as f:
            json.dump(
                {
                    "webApps": [
                        {
                            "id": "webapp-github",
                            "title": "GitHub",
                            "url": "https://github.com",
                        },
                        {
                            "id": "webapp-custom",
                            "title": "Custom",
                            "url": "https://example.org/app",
                        },
                    ],
                    "installedPackages": ["ripgrep"],
                },
                f,
            )
        _, by_id = guest_launcher._resolve_all_apps()
        self.assertNotIn("webapp-github", by_id)
        self.assertNotIn("webapp-custom", by_id)
        self.assertIn("ripgrep", by_id)

        # Zero-custody password policy: browser password capture script & vault event queue must be absent
        self.assertFalse(hasattr(guest_launcher, "VAULT_CAPTURE_SCRIPT"))
        self.assertFalse(hasattr(guest_launcher, "pop_vault_events"))
        self.assertFalse(hasattr(guest_launcher.CdpPipeClient, "_arm_target_vault"))

        # P1-1: new-tab HTML escapes tab_id attribute to prevent reflected HTML/XSS injection
        rendered_newtab = guest_launcher._render_browser_newtab_html('"><script>alert(1)</script>')
        self.assertNotIn("<script>alert(1)</script>", rendered_newtab)
        self.assertIn("&quot;&gt;&lt;script&gt;", rendered_newtab)

    def test_wsl2_dxg_gpu_acceleration_and_software_fallback(self) -> None:
        gpu_path = os.path.join(self.runtime_dir, "gpu.json")
        with mock.patch.object(guest_launcher, "GPU_STATUS_PATH", gpu_path), \
             mock.patch.object(guest_launcher, "CHROMIUM_GPU_FALLBACK", False), \
             mock.patch.object(guest_launcher, "CHROMIUM_GPU_FALLBACK_REASON", None):
            # 1. No gpu.json (macOS / non-WSL2) -> software rendering
            sw = guest_launcher.read_gpu_status()
            self.assertFalse(sw["active"])
            self.assertEqual(sw["backend"], "software")
            self.assertFalse(sw["chromiumGpu"])
            sw_cmd = guest_launcher._chromium_base_cmd(with_cdp_pipe=True)
            self.assertIn("--disable-gpu", sw_cmd)
            self.assertIn("--disable-gpu-compositing", sw_cmd)

            # 2. WSL2 /dev/dxg available -> upgrades Mesa & Blender env to d3d12 + enables Chromium ANGLE GL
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
            with mock.patch.dict(os.environ, {"HI0_GPU": "auto", "HI0_CHROMIUM_GPU": "1"}, clear=False):
                hw = guest_launcher.read_gpu_status()
                self.assertTrue(hw["active"])
                self.assertEqual(hw["backend"], "d3d12")
                self.assertTrue(hw["cudaAvailable"])
                self.assertTrue(hw["chromiumGpu"])
                self.assertEqual(hw["adapter"], "NVIDIA GeForce RTX 4090")

                blender_env = {"LIBGL_ALWAYS_SOFTWARE": "1", "GALLIUM_DRIVER": "llvmpipe", "PATH": "/usr/bin"}
                upgraded = guest_launcher._apply_gpu_env(blender_env, hw)
                self.assertNotIn("LIBGL_ALWAYS_SOFTWARE", upgraded)
                self.assertEqual(upgraded["GALLIUM_DRIVER"], "d3d12")
                self.assertIn("/usr/lib/wsl/lib", upgraded["LD_LIBRARY_PATH"])
                self.assertIn("/usr/lib/wsl/lib", upgraded["PATH"])

                hw_cmd = guest_launcher._chromium_base_cmd(with_cdp_pipe=True)
                self.assertNotIn("--disable-gpu", hw_cmd)
                self.assertIn("--use-gl=angle", hw_cmd)
                self.assertIn("--use-angle=gl", hw_cmd)
                self.assertIn("--ignore-gpu-blocklist", hw_cmd)

                st = guest_launcher.status_payload()
                self.assertEqual(st["gpu"]["backend"], "d3d12")
                self.assertTrue(st["gpu"]["active"])

            # 3. Runtime override HI0_GPU=software disables GPU cleanly
            with mock.patch.dict(os.environ, {"HI0_GPU": "software"}, clear=False):
                forced_sw = guest_launcher.read_gpu_status()
                self.assertFalse(forced_sw["active"])
                self.assertEqual(forced_sw["backend"], "software")
                self.assertFalse(forced_sw["chromiumGpu"])

    def test_catalog_install_preserves_install_kind_and_launch_args_separation(self) -> None:
        _, by_id = guest_launcher._resolve_all_apps()
        self.assertEqual(by_id["vscode"]["kind"], "catalog")
        self.assertEqual(by_id["vscode"]["installKind"], "deb-url")
        self.assertEqual(by_id["obsidian"]["installKind"], "tarball")
        self.assertEqual(by_id["zotero"]["installKind"], "tarball")
        self.assertEqual(by_id["libreoffice-calc"]["installKind"], "apt")

        # Default launch includes /workspace fallback; explicit file/workspace launch must NOT duplicate /workspace
        default_cmd = guest_launcher.build_app_cmd("vscode")
        self.assertIn("/workspace", default_cmd)
        self.assertIn("--ozone-platform=wayland", default_cmd)
        self.assertIn("--remote-debugging-port=9230", default_cmd)

        explicit_cmd = guest_launcher.build_app_cmd("vscode", ["/home/guiuser/project.code-workspace"])
        self.assertNotIn("/workspace", explicit_cmd)
        self.assertIn("/home/guiuser/project.code-workspace", explicit_cmd)
        self.assertIn("--ozone-platform=wayland", explicit_cmd)
        self.assertIn("--remote-debugging-port=9230", explicit_cmd)

        # install_app("vscode") must take the deb-url download path rather than `apt-get install code`
        downloaded: list[tuple[str, str, str | None]] = []

        def fake_download(url: str, dst: str, sha: str | None = None) -> str:
            downloaded.append((url, dst, sha))
            with open(dst, "wb") as fh:
                fh.write(b"fake-deb")
            return sha or "0" * 64

        fake_proc = mock.Mock(returncode=0, stdout="", stderr="")
        with (
            mock.patch.object(guest_launcher, "is_entry_installed", return_value=False),
            mock.patch.object(guest_launcher, "_download_artifact", side_effect=fake_download),
            mock.patch.object(guest_launcher.subprocess, "run", return_value=fake_proc) as run_mock,
        ):
            res = guest_launcher.install_app("vscode")
        self.assertTrue(res.get("ok"), res)
        self.assertEqual(len(downloaded), 1)
        self.assertTrue(downloaded[0][0].endswith(".deb"))
        self.assertEqual(run_mock.call_args[0][0][0:2], ["sudo", "/usr/local/sbin/hi0-install-app"])
        self.assertTrue(run_mock.call_args[0][0][2].endswith(".deb"))

    def test_atspi_observe_skips_collapsed_menus_and_uses_bfs_while_query_finds_menu_items(self) -> None:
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
            FakeAcc("menu item", f"Hidden Submenu Item {i}", states=["enabled"], actions=["click"])
            for i in range(40)
        ]
        closed_items.append(
            FakeAcc("menu item", "Insert Sheet...", states=["enabled"], actions=["click"])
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
        menubar = FakeAcc("menu bar", "", states=["showing", "visible"], children=[file_menu, insert_menu])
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

        queried = bridge.observe(app_filter="libreoffice-calc", query="Insert Sheet", max_nodes=10)
        qnames = [n["name"] for n in queried["nodes"]]
        self.assertIn("Insert Sheet...", qnames)

    def test_atspi_observe_and_act_support_value_interface_and_child_editable_text(self) -> None:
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
            def __init__(self, cur: float, lo: float = -127.0, hi: float = 127.0) -> None:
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

    def test_atspi_actionability_gate_refuses_defunct_disabled_and_hidden_nodes(self) -> None:
        bridge = guest_launcher.AtspiBridge()

        defunct = bridge._check_actionability(["defunct", "showing", "enabled"], "click")
        self.assertIsNotNone(defunct)
        self.assertEqual(defunct["errorCode"], "NODE_DEFUNCT")
        self.assertTrue(defunct["stale"])

        disabled = bridge._check_actionability(["showing", "visible"], "click")
        self.assertIsNotNone(disabled)
        self.assertEqual(disabled["errorCode"], "NODE_DISABLED")

        hidden = bridge._check_actionability(["enabled", "sensitive"], "click")
        self.assertIsNotNone(hidden)
        self.assertEqual(hidden["errorCode"], "NODE_HIDDEN")

        ok = bridge._check_actionability(["showing", "visible", "enabled", "sensitive"], "click")
        self.assertIsNone(ok)
        # Empty state list (e.g. minimal stubs) stays permissive
        self.assertIsNone(bridge._check_actionability([], "click"))

    def test_normalize_browser_input_url_blocks_dangerous_schemes_and_userinfo(self) -> None:
        self.assertEqual(guest_launcher._normalize_browser_input_url("https://example.com/a"), "https://example.com/a")
        self.assertEqual(guest_launcher._normalize_browser_input_url("about:blank"), "about:blank")
        self.assertEqual(
            guest_launcher._normalize_browser_input_url("file:///workspace/out/report.html"),
            "file:///workspace/out/report.html",
        )
        self.assertEqual(
            guest_launcher._normalize_browser_input_url("/workspace/out/demo.html"),
            "file:///workspace/out/demo.html",
        )
        for bad in (
            "javascript:alert(1)",
            "data:text/html,<script>alert(1)</script>",
            "chrome://settings",
            "devtools://devtools/bundled/inspector.html",
            "about:srcdoc",
            "file:///etc/passwd",
            "file:///workspace/../etc/passwd",
            "file://evil.example/workspace/a.html",
            "https://github.com@evil.example/login",
            "http://user:pass@example.com/",
            "https://example.com/\r\nfoo",
        ):
            self.assertEqual(guest_launcher._normalize_browser_input_url(bad), "", f"Should reject: {bad}")

    def test_cdp_pipe_call_batch_and_oversize_frame_recovery(self) -> None:
        c2s_r, c2s_w = os.pipe()
        s2c_r, s2c_w = os.pipe()
        client = guest_launcher.CdpPipeClient(c2s_w, s2c_r)
        received_chunks: list[bytes] = []

        def fake_chromium() -> None:
            try:
                buf = bytearray()
                while True:
                    chunk = os.read(c2s_r, 65536)
                    if not chunk:
                        break
                    received_chunks.append(chunk)
                    buf.extend(chunk)
                    while True:
                        sep = buf.find(b"\x00")
                        if sep == -1:
                            break
                        raw = bytes(buf[:sep])
                        del buf[: sep + 1]
                        if not raw:
                            continue
                        msg = json.loads(raw.decode("utf-8"))
                        mid = msg["id"]
                        method = msg["method"]
                        if method == "Target.attachToTarget":
                            reply = {"id": mid, "result": {"sessionId": "S-1"}}
                        elif method == "Emulation.setEmulatedMedia":
                            reply = {"id": mid, "result": {}}
                        elif method == "Echo.test":
                            reply = {"id": mid, "result": {"seq": msg.get("params", {}).get("seq")}}
                        else:
                            reply = {"id": mid, "result": {"ok": True}}
                        os.write(s2c_w, (json.dumps(reply) + "\x00").encode("utf-8"))
            except OSError:
                pass
            finally:
                for fd in (c2s_r, s2c_w):
                    try:
                        os.close(fd)
                    except OSError:
                        pass

        server_thread = threading.Thread(target=fake_chromium, daemon=True)
        server_thread.start()
        try:
            # Batch of 3 pipelined commands returns results in exact order
            out = client.call_batch(
                [
                    ("Echo.test", {"seq": 1}),
                    ("Echo.test", {"seq": 2}),
                    ("Echo.test", {"seq": 3}),
                ],
                target_id="T-1",
                timeout=5.0,
            )
            self.assertEqual(out["targetId"], "T-1")
            self.assertEqual(out["results"], [{"seq": 1}, {"seq": 2}, {"seq": 3}])

            # Reject oversized batch > MAX_CDP_BATCH_COMMANDS
            with self.assertRaises(ValueError):
                client.call_batch([("Echo.test", {"seq": i}) for i in range(guest_launcher.MAX_CDP_BATCH_COMMANDS + 1)], target_id="T-1")

            # Oversize frame on pipe is safely discarded and subsequent valid RPC still succeeds
            with mock.patch.object(guest_launcher, "MAX_CDP_FRAME_BYTES", 256):
                os.write(s2c_w, b'{"method":"Noise.huge","data":"' + (b"x" * 512) + b'"}\x00')
                ok_after = client.call("Echo.test", {"seq": 99}, target_id="T-1", timeout=5.0)
                self.assertEqual(ok_after["result"], {"seq": 99})
        finally:
            client.close()
            server_thread.join(timeout=2.0)

    def test_cdp_ws_frame_limit_and_port_proxy_pool_cap(self) -> None:
        # 1. Spoofed 64-bit WS frame length > MAX_CDP_FRAME_BYTES is rejected before allocation
        ws = object.__new__(guest_launcher._SimpleCdpWebSocket)
        ws.port = 9230
        ws._closed = False
        ws._sock = mock.Mock()
        # FIN=1, opcode=1 (text), unmasked, len=127 + 8-byte length = 128 MiB
        spoofed_header = bytes([0x81, 127]) + guest_launcher.struct.pack("!Q", 128 * 1024 * 1024)
        ws._buf = bytearray(spoofed_header)
        with self.assertRaises(ValueError):
            ws.recv_text(timeout=1.0)
        self.assertTrue(ws._closed)

        # 2. CdpPortProxy bounds _conns at MAX_CDP_PORT_CONNS
        proxy = guest_launcher.CdpPortProxy()
        for i in range(guest_launcher.MAX_CDP_PORT_CONNS + 12):
            proxy._get_or_create_conn_entry((9230, f"/devtools/page/tab-{i}"))
        self.assertLessEqual(len(proxy._conns), guest_launcher.MAX_CDP_PORT_CONNS)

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

        with mock.patch.object(guest_launcher, "DPKG_STATUS_PATH", dpkg_status, create=True), \
             mock.patch("builtins.open", side_effect=counting_open), \
             mock.patch("subprocess.run") as run_mock:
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

    def test_shelluser_loopback_uid_403_and_launcher_token_enforcement(self) -> None:
        import http.client
        import socket

        proc_tcp = os.path.join(self.tmp.name, "proc-net-tcp")
        proc_tcp6 = os.path.join(self.tmp.name, "proc-net-tcp6")
        header = "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode\n"

        def ipv4_hex(ip_str: str, port_num: int) -> str:
            word = guest_launcher.struct.unpack("=I", socket.inet_aton(ip_str))[0]
            return f"{word:08X}:{port_num:04X}"

        def ipv6_hex(ip_str: str, port_num: int) -> str:
            words = guest_launcher.struct.unpack("=4I", socket.inet_pton(socket.AF_INET6, ip_str))
            return f"{words[0]:08X}{words[1]:08X}{words[2]:08X}{words[3]:08X}:{port_num:04X}"

        with open(proc_tcp, "w", encoding="utf-8") as f:
            f.write(header)
        with open(proc_tcp6, "w", encoding="utf-8") as f:
            f.write(header)

        server = ThreadingHTTPServer(("127.0.0.1", 0), guest_launcher.Handler)
        srv_port = server.server_address[1]
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            with mock.patch.object(guest_launcher, "PROC_NET_TCP_PATHS", (proc_tcp, proc_tcp6), create=True):
                # 1. Loopback socket owned by shelluser (uid=1001) -> 403 Forbidden on GET, POST, and CONNECT
                for method, path, body in (
                    ("GET", "/health", None),
                    ("GET", "/clipboard", None),
                    ("POST", "/launch", json.dumps({"app": "foot"})),
                    ("CONNECT", "/dev/tunnel/3000", None),
                ):
                    conn = http.client.HTTPConnection("127.0.0.1", srv_port, timeout=5)
                    conn.connect()
                    cli_ip, cli_port = conn.sock.getsockname()[:2]
                    with open(proc_tcp, "w", encoding="utf-8") as f:
                        f.write(header)
                        f.write(
                            f"   0: {ipv4_hex(cli_ip, cli_port)} {ipv4_hex('127.0.0.1', srv_port)} "
                            f"01 00000000:00000000 00:00000000 00000000  1001        0 55555 1 0000000000000000\n"
                        )
                    conn.request(method, path, body=body, headers={"Content-Type": "application/json"} if body else {})
                    resp = conn.getresponse()
                    _ = resp.read()
                    self.assertEqual(resp.status, 403, f"Expected 403 for shelluser {method} {path}")
                    conn.close()

                # 2. Loopback socket owned by guiuser (uid=1000) -> 200 OK
                conn_gui = http.client.HTTPConnection("127.0.0.1", srv_port, timeout=5)
                conn_gui.connect()
                cli_ip, cli_port = conn_gui.sock.getsockname()[:2]
                with open(proc_tcp, "w", encoding="utf-8") as f:
                    f.write(header)
                    f.write(
                        f"   0: {ipv4_hex(cli_ip, cli_port)} {ipv4_hex('127.0.0.1', srv_port)} "
                        f"01 00000000:00000000 00:00000000 00000000  1000        0 55556 1 0000000000000000\n"
                    )
                conn_gui.request("GET", "/health")
                resp_gui = conn_gui.getresponse()
                _ = resp_gui.read()
                self.assertEqual(resp_gui.status, 200)
                conn_gui.close()

                # 3. Configurable HI0_BLOCKED_LOCAL_UIDS + IPv6 ::1 + non-loopback container eth0 IP (172.17.0.2) lookup
                with open(proc_tcp6, "w", encoding="utf-8") as f:
                    f.write(header)
                    f.write(
                        f"   0: {ipv6_hex('::1', 54321)} {ipv6_hex('::1', srv_port)} "
                        f"01 00000000:00000000 00:00000000 00000000  2022        0 55557 1 0000000000000000\n"
                    )
                self.assertEqual(
                    guest_launcher._lookup_loopback_peer_uid("::1", 54321, "::1", srv_port),
                    2022,
                )
                with open(proc_tcp, "w", encoding="utf-8") as f:
                    f.write(header)
                    f.write(
                        f"   0: {ipv4_hex('172.17.0.2', 54322)} {ipv4_hex('172.17.0.2', srv_port)} "
                        f"01 00000000:00000000 00:00000000 00000000  1001        0 55558 1 0000000000000000\n"
                    )
                self.assertEqual(
                    guest_launcher._lookup_loopback_peer_uid("172.17.0.2", 54322, "172.17.0.2", srv_port),
                    1001,
                )
                # External host peer not present in container /proc/net/tcp* resolves to None (never blocked)
                self.assertIsNone(
                    guest_launcher._lookup_loopback_peer_uid("172.17.0.1", 59999, "172.17.0.2", srv_port)
                )
                # Handler._authorize_request blocks in-container shelluser connecting via eth0 IP 172.17.0.2 with 403
                fake_handler = object.__new__(guest_launcher.Handler)
                fake_handler.client_address = ("172.17.0.2", 54322)
                fake_handler.connection = mock.Mock()
                fake_handler.connection.getsockname.return_value = ("172.17.0.2", srv_port)
                fake_handler.headers = {}
                rejected_codes: list[int] = []
                fake_handler._send_json = lambda code, body: rejected_codes.append(code)  # type: ignore[assignment]
                self.assertFalse(fake_handler._authorize_request())
                self.assertEqual(rejected_codes, [403])
                with mock.patch.dict(os.environ, {"HI0_BLOCKED_LOCAL_UIDS": "1001, 2022"}):
                    self.assertIn(2022, guest_launcher._resolve_blocked_local_uids())

                # 4. HI0_LAUNCHER_TOKEN enforcement when non-empty
                with open(proc_tcp, "w", encoding="utf-8") as f:
                    f.write(header)
                with mock.patch.dict(os.environ, {"HI0_LAUNCHER_TOKEN": "super-secret-launcher-token"}):
                    # Missing token -> 403
                    with self.assertRaises(urllib.error.HTTPError) as ctx_no_tok:
                        urllib.request.urlopen(f"http://127.0.0.1:{srv_port}/health", timeout=5)
                    self.assertEqual(ctx_no_tok.exception.code, 403)

                    # Wrong token -> 403
                    bad_req = urllib.request.Request(
                        f"http://127.0.0.1:{srv_port}/health",
                        headers={"X-Hi0-Launcher-Token": "wrong-token"},
                    )
                    with self.assertRaises(urllib.error.HTTPError) as ctx_bad_tok:
                        urllib.request.urlopen(bad_req, timeout=5)
                    self.assertEqual(ctx_bad_tok.exception.code, 403)

                    # Matching token -> 200
                    ok_req = urllib.request.Request(
                        f"http://127.0.0.1:{srv_port}/health",
                        headers={"X-Hi0-Launcher-Token": "super-secret-launcher-token"},
                    )
                    with urllib.request.urlopen(ok_req, timeout=5) as ok_resp:
                        self.assertEqual(ok_resp.status, 200)

                    # Verified guiuser (uid=1000) on loopback without token can load read-only static UI assets,
                    # but MUST be rejected (403) on control routes (/health, /launch, /clipboard)
                    conn_gui_asset = http.client.HTTPConnection("127.0.0.1", srv_port, timeout=5)
                    conn_gui_asset.connect()
                    cli_ip, cli_port = conn_gui_asset.sock.getsockname()[:2]
                    with open(proc_tcp, "w", encoding="utf-8") as f:
                        f.write(header)
                        f.write(
                            f"   0: {ipv4_hex(cli_ip, cli_port)} {ipv4_hex('127.0.0.1', srv_port)} "
                            f"01 00000000:00000000 00:00000000 00000000  1000        0 55560 1 0000000000000000\n"
                        )
                    conn_gui_asset.request("GET", "/apps/canvas/icon.svg")
                    resp_asset = conn_gui_asset.getresponse()
                    _ = resp_asset.read()
                    self.assertEqual(resp_asset.status, 200)
                    conn_gui_asset.close()

                    conn_gui_ctrl = http.client.HTTPConnection("127.0.0.1", srv_port, timeout=5)
                    conn_gui_ctrl.connect()
                    cli_ip, cli_port = conn_gui_ctrl.sock.getsockname()[:2]
                    with open(proc_tcp, "w", encoding="utf-8") as f:
                        f.write(header)
                        f.write(
                            f"   0: {ipv4_hex(cli_ip, cli_port)} {ipv4_hex('127.0.0.1', srv_port)} "
                            f"01 00000000:00000000 00:00000000 00000000  1000        0 55561 1 0000000000000000\n"
                        )
                    conn_gui_ctrl.request("GET", "/clipboard")
                    resp_ctrl = conn_gui_ctrl.getresponse()
                    _ = resp_ctrl.read()
                    self.assertEqual(resp_ctrl.status, 403)
                    conn_gui_ctrl.close()

                # 5. P0-4b: Fail closed on loopback when HI0_LAUNCHER_TOKEN is unset and peer_uid is None or 0 (TCP_TIME_WAIT)
                with open(proc_tcp, "w", encoding="utf-8") as f:
                    f.write(header)
                with mock.patch.dict(os.environ, {"HI0_LAUNCHER_TOKEN": ""}):
                    # peer_uid == None on loopback -> 403
                    with self.assertRaises(urllib.error.HTTPError) as ctx_none_uid:
                        urllib.request.urlopen(f"http://127.0.0.1:{srv_port}/health", timeout=5)
                    self.assertEqual(ctx_none_uid.exception.code, 403)

                    # peer_uid == 0 (e.g. TCP_TIME_WAIT state 06) on loopback -> 403
                    conn_tw = http.client.HTTPConnection("127.0.0.1", srv_port, timeout=5)
                    conn_tw.connect()
                    cli_ip, cli_port = conn_tw.sock.getsockname()[:2]
                    with open(proc_tcp, "w", encoding="utf-8") as f:
                        f.write(header)
                        f.write(
                            f"   0: {ipv4_hex(cli_ip, cli_port)} {ipv4_hex('127.0.0.1', srv_port)} "
                            f"06 00000000:00000000 00:00000000 00000000  0           0 55562 1 0000000000000000\n"
                        )
                    conn_tw.request("GET", "/health")
                    resp_tw = conn_tw.getresponse()
                    _ = resp_tw.read()
                    self.assertEqual(resp_tw.status, 403, "TCP_TIME_WAIT / uid=0 on loopback without token MUST fail closed")
                    conn_tw.close()
        finally:
            server.shutdown()
            server.server_close()

    def test_p0_4a_foot_forbids_command_exec_args_and_direct_launch_forbids_workspace_scripts(self) -> None:
        # 1. foot accepts no args or a validated /workspace cwd, and rejects command-exec trailing args
        self.assertEqual(guest_launcher.build_app_cmd("foot"), ["foot", f"--working-directory={self.workspace}"])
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
            with self.assertRaises(ValueError, msg=f"Expected foot args {bad_args!r} to be rejected"):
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
            self.assertFalse(res["ok"], f"Direct launch of workspace script {p} MUST be blocked")
            self.assertIn("forbidden", res["error"].lower())

        # Group-writable file even inside USER_APPS_DIR/bin MUST also be rejected
        user_bin = os.path.join(self.tmp.name, "user-apps", "bin")
        os.makedirs(user_bin, exist_ok=True)
        gw_script = os.path.join(user_bin, "gw-tool.sh")
        with open(gw_script, "w", encoding="utf-8") as f:
            f.write("#!/bin/sh\necho hi\n")
        os.chmod(gw_script, 0o775)
        with mock.patch.object(guest_launcher, "ALLOWED_DIRECT_LAUNCH_ROOTS", (user_bin,)):
            gw_res = guest_launcher._launch_direct_target(gw_script, [])
            self.assertIsNotNone(gw_res)
            self.assertFalse(gw_res["ok"], "Group-writable script MUST be refused")

        # Static HTML under /workspace still opens safely in Chromium (not executed as script)
        html_file = os.path.join(self.workspace, "demo.html")
        with open(html_file, "w", encoding="utf-8") as f:
            f.write("<h1>ok</h1>")
        with mock.patch.object(guest_launcher, "open_url_in_chromium", return_value={"ok": True, "app": "chromium"}) as open_mock:
            html_res = guest_launcher._launch_direct_target(html_file, [])
            self.assertTrue(html_res["ok"])
            open_mock.assert_called_once()

        # 3. _gui_env() MUST strip HI0_LAUNCHER_TOKEN so GUI apps never inherit it
        with mock.patch.dict(os.environ, {"HI0_LAUNCHER_TOKEN": "top-secret-boot-token"}):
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
                        f"CONNECT {target} HTTP/1.1\r\nHost: 127.0.0.1\r\nX-Hi0-Launcher-Token: {test_token}\r\n\r\n".encode("ascii")
                    )
                    buf = bytearray()
                    while b"\r\n\r\n" not in buf:
                        chunk = s.recv(4096)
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
                    self.assertIn(b" 403 ", head.splitlines()[0], f"Expected 403 for {forbidden}: {head!r}")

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

                def duplex_upstream() -> None:
                    conn, _ = duplex_srv.accept()
                    with conn:
                        t_send = threading.Thread(target=lambda: (conn.sendall(payload_u2c), conn.shutdown(socket.SHUT_WR)), daemon=True)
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
                            target=lambda: (tun.sendall(payload_c2u), tun.shutdown(socket.SHUT_WR)),
                            daemon=True,
                        )
                        t_cli_send.start()
                        tun.settimeout(5.0)
                        cli_received = bytearray()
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
                    with mock.patch.object(guest_launcher, "DEV_TUNNEL_IDLE_TIMEOUT_SEC", 0.18, create=True):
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

    def test_browser_newtab_route_guards_theme_tokens_locale_and_dead_routes_removed(self) -> None:
        # 1. Dead functions & endpoints removed (P2-2) and hi0_guest modules extracted (P1-5)
        self.assertFalse(hasattr(guest_launcher, "is_installed"))
        import hi0_guest
        from hi0_guest import atspi_bridge, browser_tabs, cdp_bridge, dev_ports, theme_sync
        self.assertIs(guest_launcher.CdpPipeClient, cdp_bridge.CdpPipeClient)
        self.assertIs(guest_launcher.AtspiBridge, atspi_bridge.AtspiBridge)
        self.assertIs(guest_launcher.apply_theme, theme_sync.apply_theme)
        self.assertIs(guest_launcher.list_browser_tabs, browser_tabs.list_browser_tabs)
        self.assertIs(guest_launcher.discover_dev_ports, dev_ports.discover_dev_ports)
        self.assertIsNotNone(hi0_guest)

        # 2. Bilingual New Tab + Cloud/Abyss CSS variables (no baked static hex, 36px height, aria-label)
        hi0_dir = os.path.join(self.workspace, ".hi0")
        os.makedirs(hi0_dir, exist_ok=True)
        locale_file = os.path.join(hi0_dir, "locale.json")

        with open(locale_file, "w", encoding="utf-8") as f:
            json.dump({"language": "en-US"}, f)
        self.assertEqual(guest_launcher._friendly_tab_title(""), "New Tab")
        en_html = guest_launcher._render_browser_newtab_html("t1")
        self.assertIn('<html lang="en">', en_html)
        self.assertIn("<title>New Tab</title>", en_html)
        self.assertIn('/sdk/hi0-app.css', en_html)
        self.assertIn("@media (prefers-color-scheme: dark)", en_html)
        self.assertIn("#F9F9FA", en_html)
        self.assertIn("#05070A", en_html)
        self.assertIn("height: 36px", en_html)
        self.assertNotIn("height: 44px", en_html)
        self.assertIn('aria-label="', en_html)

        with open(locale_file, "w", encoding="utf-8") as f:
            json.dump({"language": "zh-CN"}, f)
        self.assertEqual(guest_launcher._friendly_tab_title(""), "新标签页")
        zh_html = guest_launcher._render_browser_newtab_html("t2")
        self.assertIn('<html lang="zh-Hans">', zh_html)
        self.assertIn("<title>新标签页</title>", zh_html)

        # 3. HTTP route verification: /vault/events -> 404, /browser/t/<id>?to=... scheme & CRLF guard
        class NoRedirect(urllib.request.HTTPRedirectHandler):
            def redirect_request(self, req, fp, code, msg, headers, newurl):
                return None

        opener = urllib.request.build_opener(NoRedirect)
        server = ThreadingHTTPServer(("127.0.0.1", 0), guest_launcher.Handler)
        port = server.server_address[1]
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        test_token = "test-launcher-token-newtab"
        auth_headers = {"X-Hi0-Launcher-Token": test_token}
        try:
            with mock.patch.dict(os.environ, {"HI0_LAUNCHER_TOKEN": test_token}):
                vault_req = urllib.request.Request(f"http://127.0.0.1:{port}/vault/events", headers=auth_headers)
                with self.assertRaises(urllib.error.HTTPError) as vault_ctx:
                    urllib.request.urlopen(vault_req, timeout=5)
                self.assertEqual(vault_ctx.exception.code, 404)

                # Safe https redirect -> 302
                redir_req = urllib.request.Request(
                    f"http://127.0.0.1:{port}/browser/t/t1?to=https%3A%2F%2Fexample.com%2Fdocs",
                    headers=auth_headers,
                )
                with self.assertRaises(urllib.error.HTTPError) as redir_ctx:
                    opener.open(redir_req, timeout=5)
                self.assertEqual(redir_ctx.exception.code, 302)
                self.assertEqual(redir_ctx.exception.headers.get("Location"), "https://example.com/docs")

                # Unsafe scheme or CRLF in ?to= -> NEVER 302, renders 200 New Tab HTML safely
                for unsafe_to in (
                    "javascript:alert(1)",
                    "data:text/html,<script>alert(1)</script>",
                    "file:///etc/passwd",
                    "https://example.com/a\r\nSet-Cookie:evil=1",
                ):
                    q = urllib.parse.quote(unsafe_to, safe="")
                    safe_req = urllib.request.Request(
                        f"http://127.0.0.1:{port}/browser/t/t1?to={q}",
                        headers=auth_headers,
                    )
                    with opener.open(safe_req, timeout=5) as safe_resp:
                        self.assertEqual(safe_resp.status, 200)
                        self.assertIsNone(safe_resp.headers.get("Location"))
        finally:
            server.shutdown()
            server.server_close()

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
                self._states = states if states is not None else ["showing", "visible", "enabled", "sensitive"]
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
                return None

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

    def test_atspi_observe_modal_dialogs_first_blocks_background_window_and_keeps_single_dialog(self) -> None:
        FakeAcc, make_atspi = self._make_atspi_stubs()

        bg_btn = FakeAcc("push button", "Background Write", bounds=(40, 40, 120, 32), actions=["click"])
        main_win = FakeAcc("frame", "LibreOffice Writer", bounds=(0, 0, 1000, 700), children=[bg_btn])
        save_btn = FakeAcc("push button", "Save", bounds=(200, 180, 90, 32), actions=["click"])
        cancel_btn = FakeAcc("push button", "Cancel", bounds=(100, 180, 90, 32), actions=["click"])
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
        obs_with_title = bridge.observe(app_filter="libreoffice", window_title="LibreOffice Writer")
        title_names = [n["name"] for n in obs_with_title["nodes"]]
        self.assertTrue(obs_with_title["modalBlocking"])
        self.assertEqual(obs_with_title.get("modalTitle"), "Confirm Save")
        self.assertIn("Save", title_names)
        self.assertNotIn("Background Write", title_names)

        # 1c. Top-level file chooser (even without explicit "modal" state) blocks background window
        open_btn = FakeAcc("push button", "Open File", bounds=(200, 180, 90, 32), actions=["click"])
        file_chooser = FakeAcc(
            "file chooser",
            "Open Document",
            states=["showing", "visible", "active"],
            bounds=(0, 0, 640, 420),
            children=[open_btn],
        )
        app._children = [main_win, file_chooser]
        obs_fc = bridge.observe(app_filter="libreoffice", window_title="LibreOffice Writer")
        self.assertTrue(obs_fc["modalBlocking"])
        self.assertEqual(obs_fc.get("modalTitle"), "Open Document")
        self.assertIn("Open File", [n["name"] for n in obs_fc["nodes"]])
        self.assertNotIn("Background Write", [n["name"] for n in obs_fc["nodes"]])

        # 1d. Non-modal floating tool dialog (no "modal" state) must NOT hide the main window!
        palette_btn = FakeAcc("push button", "New Layer", bounds=(20, 40, 80, 28), actions=["click"])
        floating_palette = FakeAcc(
            "dialog",
            "Layers Palette",
            states=["showing", "visible", "enabled"],
            bounds=(0, 0, 220, 400),
            children=[palette_btn],
        )
        app._children = [main_win, floating_palette]
        obs_float = bridge.observe(app_filter="libreoffice", window_title="LibreOffice Writer")
        self.assertFalse(obs_float["modalBlocking"])
        self.assertIn("Background Write", [n["name"] for n in obs_float["nodes"]])

        # 2. Nested modal dialog inside a single frame window isolates dialog controls
        nested_main = FakeAcc("frame", "GIMP", bounds=(0, 0, 1000, 700), children=[bg_btn, modal_dlg])
        app._children = [nested_main]
        obs_nested = bridge.observe(app_filter="soffice")
        nested_names = [n["name"] for n in obs_nested["nodes"]]
        self.assertTrue(obs_nested["modalBlocking"])
        self.assertIn("Save", nested_names)
        self.assertNotIn("Background Write", nested_names)

        # 2b. Non-modal in-window alert banner (e.g. GtkInfoBar without "modal" state) must NOT hide main UI!
        dismiss_btn = FakeAcc("push button", "Dismiss Banner", bounds=(800, 10, 100, 24), actions=["click"])
        info_bar = FakeAcc(
            "alert",
            "Read-only document",
            states=["showing", "visible", "enabled"],
            bounds=(0, 0, 1000, 36),
            children=[dismiss_btn],
        )
        banner_main = FakeAcc("frame", "LibreOffice Writer", bounds=(0, 0, 1000, 700), children=[info_bar, bg_btn])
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

    def test_atspi_observe_prunes_offscreen_rows_and_reports_offscreen_skipped(self) -> None:
        FakeAcc, make_atspi = self._make_atspi_stubs()
        text_reads: list[str] = []

        rows = [
            FakeAcc("list item", "Visible Row 1", bounds=(10, 40, 300, 28), on_text_read=text_reads.append),
            FakeAcc("list item", "Visible Row 2", bounds=(10, 80, 300, 28), on_text_read=text_reads.append),
            FakeAcc("list item", "Scrolled Above", bounds=(10, -120, 300, 28), on_text_read=text_reads.append),
            FakeAcc("list item", "Scrolled Below 1", bounds=(10, 850, 300, 28), on_text_read=text_reads.append),
            FakeAcc("list item", "Scrolled Below 2", bounds=(10, 920, 300, 28), on_text_read=text_reads.append),
            FakeAcc("list item", "Scrolled Below 3", bounds=(10, 1020, 300, 28), on_text_read=text_reads.append),
        ]
        # Popup menu extending below main window bounds must NOT be pruned as offscreen
        popup_item = FakeAcc("menu item", "Export as PDF", bounds=(120, 780, 180, 28), actions=["click"])
        popup_menu = FakeAcc("popup menu", "Context Menu", bounds=(110, 560, 200, 260), children=[popup_item])
        table = FakeAcc("list box", "Files", bounds=(0, 0, 800, 600), children=rows)
        win = FakeAcc("frame", "Files", bounds=(0, 0, 800, 600), children=[table, popup_menu])
        app = FakeAcc("application", "org.gnome.Nautilus", bounds=(0, 0, 800, 600), children=[win])
        desktop = FakeAcc("desktop frame", "main", bounds=(0, 0, 1280, 800), children=[app])

        bridge = guest_launcher.AtspiBridge()
        bridge._atspi = make_atspi(desktop)

        obs = bridge.observe(app_filter="nautilus")
        names = [n["name"] for n in obs["nodes"]]
        self.assertIn("Visible Row 1", names)
        self.assertIn("Visible Row 2", names)
        self.assertIn("Export as PDF", names)
        self.assertNotIn("Scrolled Above", names)
        self.assertNotIn("Scrolled Below 1", names)
        self.assertEqual(obs["offscreenSkipped"], 4)
        # Offscreen rows were skipped before calling expensive get_text_iface()
        self.assertNotIn("Scrolled Below 1", text_reads)

        obs_all = bridge.observe(app_filter="nautilus", include_offscreen=True)
        all_names = [n["name"] for n in obs_all["nodes"]]
        self.assertIn("Scrolled Below 1", all_names)
        self.assertEqual(obs_all["offscreenSkipped"], 0)

        # Offscreen container with >120 children must NOT inflate offscreenSkipped for itself
        # and MUST report "child_cap" in truncatedReasons!
        many_rows = [FakeAcc("list item", f"OffRow {i}", bounds=(10, 900 + i * 30, 200, 24)) for i in range(125)]
        offscreen_panel = FakeAcc("panel", "Offscreen Holder", bounds=(0, 900, 800, 4000), children=many_rows)
        win_cap = FakeAcc("frame", "Files", bounds=(0, 0, 800, 600), children=[offscreen_panel])
        app._children = [win_cap]
        obs_cap = bridge.observe(app_filter="nautilus", max_nodes=200)
        self.assertEqual(obs_cap["offscreenSkipped"], 120)
        self.assertIn("child_cap", obs_cap["truncatedReasons"])

    def test_atspi_act_pre_action_identity_recheck_refuses_mutated_role_or_name(self) -> None:
        FakeAcc, make_atspi = self._make_atspi_stubs()
        invoked: list[str] = []

        btn = FakeAcc("push button", "Delete All", bounds=(20, 20, 100, 30), actions=["click"])
        child_lbl = FakeAcc("label", "Save Copy", bounds=(20, 60, 100, 24))
        lbl_btn = FakeAcc("push button", "", bounds=(20, 60, 120, 30), actions=["click"], children=[child_lbl])
        win = FakeAcc("frame", "Confirm", bounds=(0, 0, 400, 300), children=[btn, lbl_btn])
        app = FakeAcc("application", "nautilus", children=[win])
        desktop = FakeAcc("desktop frame", "main", children=[app])

        bridge = guest_launcher.AtspiBridge()
        bridge._atspi = make_atspi(desktop, invoked=invoked)

        # Label swapped from Cancel -> Delete All: must refuse without clicking!
        res_name = bridge.act([0, 0, 0], "click", expected_role="push button", expected_name="Cancel")
        self.assertFalse(res_name["ok"])
        self.assertTrue(res_name.get("stale"))
        self.assertEqual(res_name.get("errorCode"), "ELEMENT_MISMATCH")
        self.assertEqual(invoked, [])

        # Role changed: must refuse without clicking!
        res_role = bridge.act([0, 0, 0], "click", expected_role="check box", expected_name="Delete All")
        self.assertFalse(res_role["ok"])
        self.assertTrue(res_role.get("stale"))
        self.assertEqual(res_role.get("errorCode"), "ELEMENT_MISMATCH")
        self.assertEqual(invoked, [])

        # Expired path: must return stale=True + explicit errorCode="NODE_PATH_EXPIRED"
        res_expired = bridge.act([0, 99], "click", expected_role="push button", expected_name="Delete All")
        self.assertFalse(res_expired["ok"])
        self.assertTrue(res_expired.get("stale"))
        self.assertEqual(res_expired.get("errorCode"), "NODE_PATH_EXPIRED")
        self.assertEqual(invoked, [])

        # Child-label-only button shares exact name resolution between observe() and act()
        res_lbl_bad = bridge.act([0, 0, 1], "click", expected_role="push button", expected_name="Cancel")
        self.assertFalse(res_lbl_bad["ok"])
        self.assertEqual(res_lbl_bad.get("errorCode"), "ELEMENT_MISMATCH")
        self.assertEqual(invoked, [])

        res_lbl_ok = bridge.act([0, 0, 1], "click", expected_role="push button", expected_name="Save Copy")
        self.assertTrue(res_lbl_ok["ok"])
        self.assertEqual(invoked, ["click"])

        # Matching role and name: succeeds normally!
        res_ok = bridge.act([0, 0, 0], "click", expected_role="push button", expected_name="Delete All")
        self.assertTrue(res_ok["ok"])
        self.assertEqual(invoked, ["click", "click"])


if __name__ == "__main__":
    unittest.main()
