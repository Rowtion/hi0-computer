"""Cross-toolkit Light (Cloud) / Dark (Abyss) live theme synchronization inside the Hi0 container."""

from __future__ import annotations

import json
import os
import re
import shutil
import subprocess
import time

from . import launcher_attr, set_launcher_attr

DEFAULT_THEMES_DIR = "/usr/local/lib/hi0/themes"
LOCAL_THEMES_DIR = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "configs")


def _update_gtk_ini_dark(path: str, prefer_dark: bool) -> None:
    os.makedirs(os.path.dirname(path), exist_ok=True)
    lines: list[str] = []
    if os.path.isfile(path):
        try:
            with open(path, "r", encoding="utf-8", errors="ignore") as f:
                lines = f.read().splitlines()
        except OSError:
            lines = []
    has_section = any(line.strip().lower() == "[settings]" for line in lines)
    if not has_section:
        lines.insert(0, "[Settings]")
    val = "1" if prefer_dark else "0"
    replaced = False
    out_lines: list[str] = []
    for line in lines:
        if line.strip().startswith("gtk-application-prefer-dark-theme"):
            out_lines.append(f"gtk-application-prefer-dark-theme={val}")
            replaced = True
        else:
            out_lines.append(line)
    if not replaced:
        out_lines.append(f"gtk-application-prefer-dark-theme={val}")
    with open(path, "w", encoding="utf-8") as f:
        f.write("\n".join(out_lines) + "\n")


def _resolve_theme_asset(filename: str) -> str | None:
    default_dir = str(launcher_attr("DEFAULT_THEMES_DIR", DEFAULT_THEMES_DIR))
    local_dir = str(launcher_attr("LOCAL_THEMES_DIR", LOCAL_THEMES_DIR))
    for base in (default_dir, local_dir):
        candidate = os.path.join(base, filename)
        if os.path.isfile(candidate):
            return candidate
    return None


def _copy_theme_asset(src_name: str, targets: list[str], updated: list[str]) -> None:
    src = _resolve_theme_asset(src_name)
    if not src:
        return
    try:
        with open(src, "rb") as f:
            raw = f.read()
    except OSError:
        return
    for target in targets:
        try:
            os.makedirs(os.path.dirname(target), exist_ok=True)
            with open(target, "wb") as f:
                f.write(raw)
            updated.append(target)
        except OSError:
            pass


def _parse_foot_osc_palette(mode: str, home_dir: str) -> bytes:
    """Build XTerm OSC 4/10/11/12/17/19 escape sequences from SSOT foot-{mode}.ini for live PTY switching."""
    src = _resolve_theme_asset(f"foot-{mode}.ini")
    if not src:
        fallback = os.path.join(home_dir, ".config", "foot", "foot.ini")
        src = fallback if os.path.isfile(fallback) else None
    if not src:
        return b""
    try:
        with open(src, "r", encoding="utf-8", errors="ignore") as f:
            raw_lines = f.read().splitlines()
    except OSError:
        return b""

    section = ""
    colors: dict[str, str] = {}
    cursor_bg = ""
    hex6 = re.compile(r"^[0-9a-fA-F]{6}$")
    for line in raw_lines:
        stripped = line.strip()
        if not stripped or stripped.startswith("#"):
            continue
        if stripped.startswith("[") and stripped.endswith("]"):
            section = stripped[1:-1].strip().lower()
            continue
        if "=" not in stripped:
            continue
        key, val = stripped.split("=", 1)
        key = key.strip().lower()
        val = val.strip()
        if section == "colors" and hex6.match(val):
            colors[key] = val.lower()
        elif section == "cursor" and key == "color":
            parts = val.split()
            if len(parts) >= 2 and hex6.match(parts[1]):
                cursor_bg = parts[1].lower()

    seqs: list[str] = []
    if "foreground" in colors:
        seqs.append(f"\x1b]10;#{colors['foreground']}\x1b\\")
    if "background" in colors:
        seqs.append(f"\x1b]11;#{colors['background']}\x1b\\")
    if cursor_bg:
        seqs.append(f"\x1b]12;#{cursor_bg}\x1b\\")
    if "selection-background" in colors:
        seqs.append(f"\x1b]17;#{colors['selection-background']}\x1b\\")
    if "selection-foreground" in colors:
        seqs.append(f"\x1b]19;#{colors['selection-foreground']}\x1b\\")
    for i in range(8):
        rk = f"regular{i}"
        if rk in colors:
            seqs.append(f"\x1b]4;{i};#{colors[rk]}\x1b\\")
        bk = f"bright{i}"
        if bk in colors:
            seqs.append(f"\x1b]4;{i + 8};#{colors[bk]}\x1b\\")
    return "".join(seqs).encode("ascii", errors="ignore")


def _discover_foot_ptys() -> list[str]:
    """Return unique /dev/pts/* slave paths attached to child processes of running foot terminals."""
    proc_root = str(launcher_attr("PROC_ROOT", "/proc"))
    if not os.path.isdir(proc_root):
        return []
    foot_pids: set[int] = set()
    try:
        entries = os.listdir(proc_root)
    except OSError:
        return []
    for name in entries:
        if not name.isdigit():
            continue
        try:
            with open(os.path.join(proc_root, name, "comm"), "r", encoding="utf-8", errors="ignore") as f:
                if f.read().strip() == "foot":
                    foot_pids.add(int(name))
        except OSError:
            continue
    if not foot_pids:
        return []

    ptys: set[str] = set()
    for name in entries:
        if not name.isdigit():
            continue
        pid = int(name)
        if pid in foot_pids:
            continue
        try:
            with open(os.path.join(proc_root, name, "stat"), "r", encoding="utf-8", errors="ignore") as f:
                stat_text = f.read()
            rparen = stat_text.rfind(")")
            if rparen == -1:
                continue
            fields = stat_text[rparen + 2 :].split()
            if len(fields) < 2:
                continue
            ppid = int(fields[1])
            if ppid not in foot_pids:
                continue
            for fd in ("0", "1", "2"):
                try:
                    target = os.readlink(os.path.join(proc_root, name, "fd", fd))
                    if target.startswith("/dev/pts/"):
                        ptys.add(target)
                        break
                except OSError:
                    continue
        except (OSError, ValueError):
            continue
    return sorted(ptys)


def _sync_foot_ptys_osc(mode: str, home_dir: str) -> int:
    """Live-switch running Foot PTY instances via standard XTerm OSC 4/10/11/12/17/19 (Foot 1.21+ safe)."""
    payload = _parse_foot_osc_palette(mode, home_dir)
    if not payload:
        return 0
    synced = 0
    for pty_path in _discover_foot_ptys():
        fd: int | None = None
        try:
            fd = os.open(pty_path, os.O_WRONLY | os.O_NOCTTY | os.O_NONBLOCK)
            os.write(fd, payload)
            synced += 1
        except OSError:
            pass
        finally:
            if fd is not None:
                try:
                    os.close(fd)
                except OSError:
                    pass
    return synced


def _foot_supports_sigusr_theme_switch(foot_ini_path: str) -> bool:
    """Return True only when installed foot >= 1.23.1 AND config declares a secondary palette section."""
    if not shutil.which("foot"):
        return False
    try:
        proc = subprocess.run(["foot", "--version"], capture_output=True, text=True, timeout=1.5)
        if proc.returncode != 0:
            return False
        m = re.search(r"(\d+)\.(\d+)\.(\d+)", proc.stdout or proc.stderr or "")
        if not m:
            return False
        ver = (int(m.group(1)), int(m.group(2)), int(m.group(3)))
        if ver < (1, 23, 1):
            return False
    except Exception:
        return False
    try:
        with open(foot_ini_path, "r", encoding="utf-8", errors="ignore") as f:
            ini = f.read()
        return bool(re.search(r"^\[(colors2|colors-light)\]\s*$", ini, re.MULTILINE))
    except OSError:
        return False


def _sync_obsidian_config(
    is_dark: bool,
    *,
    home_dir: str = "/home/guiuser",
    updated_files: list[str] | None = None,
) -> None:
    workspace_dir = str(launcher_attr("WORKSPACE_DIR", "/workspace"))
    obs_dir = os.path.join(home_dir, ".config", "obsidian")
    obs_cfg = os.path.join(obs_dir, "obsidian.json")
    default_vault = os.path.join(workspace_dir, "notes")
    try:
        os.makedirs(obs_dir, exist_ok=True)
        cfg: dict = {}
        if os.path.isfile(obs_cfg):
            try:
                with open(obs_cfg, "r", encoding="utf-8") as f:
                    loaded = json.load(f)
                if isinstance(loaded, dict):
                    cfg = loaded
            except Exception:
                cfg = {}
        cfg["frame"] = "native"
        vaults = cfg.get("vaults")
        if not isinstance(vaults, dict) or len(vaults) == 0:
            os.makedirs(default_vault, exist_ok=True)
            cfg["vaults"] = {
                "hi0notes": {
                    "path": default_vault,
                    "ts": int(time.time() * 1000),
                    "open": True,
                }
            }
            vaults = cfg["vaults"]
        with open(obs_cfg, "w", encoding="utf-8") as f:
            json.dump(cfg, f, indent=2, ensure_ascii=False)
            f.write("\n")
        if updated_files is not None:
            updated_files.append(obs_cfg)

        vault_paths: set[str] = {default_vault}
        for v in vaults.values():
            if isinstance(v, dict) and isinstance(v.get("path"), str) and v["path"].strip():
                vault_paths.add(v["path"].strip())
        for vp in vault_paths:
            if not os.path.isdir(vp):
                continue
            app_json_dir = os.path.join(vp, ".obsidian")
            app_json = os.path.join(app_json_dir, "appearance.json")
            try:
                os.makedirs(app_json_dir, exist_ok=True)
                app_cfg: dict = {}
                if os.path.isfile(app_json):
                    try:
                        with open(app_json, "r", encoding="utf-8") as f:
                            loaded = json.load(f)
                        if isinstance(loaded, dict):
                            app_cfg = loaded
                    except Exception:
                        app_cfg = {}
                app_cfg["theme"] = "obsidian" if is_dark else "moonstone"
                app_cfg["nativeMenus"] = True
                with open(app_json, "w", encoding="utf-8") as f:
                    json.dump(app_cfg, f, indent=2, ensure_ascii=False)
                    f.write("\n")
                if updated_files is not None:
                    updated_files.append(app_json)
            except OSError:
                pass
    except OSError:
        pass


def _patch_siyuan_native_frame() -> None:
    """Best-effort native frame patch when files are writable (root install handles privileged patching without sudo)."""
    main_js = "/opt/SiYuan/resources/app/electron-dist/main.js"
    if os.path.isfile(main_js) and not os.path.islink(main_js):
        try:
            with open(main_js, "r", encoding="utf-8", errors="replace") as f:
                content = f.read()
            updated = content
            updated = updated.replace('frame: "darwin" === process.platform,', "frame: true, autoHideMenuBar: true,")
            updated = updated.replace('frame: process.platform === "darwin",', "frame: true, autoHideMenuBar: true,")
            updated = re.sub(r"frame: true,\n(?!\s*autoHideMenuBar)", "frame: true, autoHideMenuBar: true,\n", updated)
            updated = updated.replace('titleBarStyle: "hidden",', 'titleBarStyle: "default",')
            if updated != content:
                with open(main_js, "w", encoding="utf-8") as f:
                    f.write(updated)
        except OSError:
            pass

    marker = "/* hi0-hide-window-controls */"
    preload_js = "/opt/SiYuan/resources/app/electron-dist/preload.js"
    preload_hook = (
        f"\n{marker}\n"
        "try{window.addEventListener('DOMContentLoaded',()=>{const s=document.createElement('style');"
        "s.textContent='#windowControls,.toolbar__window,#minWindow,#maxWindow,#restoreWindow,#closeWindow,#min,#close,.toolbar__window-drag{display:none!important;}';"
        "(document.head||document.documentElement).appendChild(s);});}catch(e){}\n"
    )
    if os.path.isfile(preload_js) and not os.path.islink(preload_js):
        try:
            with open(preload_js, "r", encoding="utf-8", errors="replace") as f:
                pjs = f.read()
            if marker not in pjs:
                with open(preload_js, "w", encoding="utf-8") as f:
                    f.write(pjs + preload_hook)
        except OSError:
            pass

    static_window_css = "/opt/SiYuan/resources/app/electron-dist/static/window.css"
    static_rule = f"\n{marker}\n#min,#close{{display:none!important;}}\n"
    if os.path.isfile(static_window_css) and not os.path.islink(static_window_css):
        try:
            with open(static_window_css, "r", encoding="utf-8", errors="replace") as f:
                css = f.read()
            if marker not in css:
                with open(static_window_css, "w", encoding="utf-8") as f:
                    f.write(css + static_rule)
        except OSError:
            pass

    rule = (
        f"\n{marker}\n"
        "#windowControls,#toolbar #windowControls,.toolbar__window,#minWindow,#maxWindow,#restoreWindow,#closeWindow,.toolbar__window-drag{display:none!important;}\n"
    )
    style_tag = (
        '<style id="hi0-hide-window-controls">'
        "#windowControls,#toolbar #windowControls,.toolbar__window,#minWindow,#maxWindow,#restoreWindow,#closeWindow,.toolbar__window-drag{display:none!important;}"
        "</style></head>"
    )
    for stage_dir in (
        "/opt/SiYuan/resources/stage/build/app",
        "/opt/SiYuan/resources/stage/build/desktop",
    ):
        if not os.path.isdir(stage_dir) or os.path.islink(stage_dir):
            continue
        try:
            for html_name in ("index.html", "window.html", "settings.html"):
                html_path = os.path.join(stage_dir, html_name)
                if not os.path.isfile(html_path) or os.path.islink(html_path):
                    continue
                with open(html_path, "r", encoding="utf-8", errors="replace") as f:
                    html = f.read()
                if "hi0-hide-window-controls" not in html and "</head>" in html:
                    with open(html_path, "w", encoding="utf-8") as f:
                        f.write(html.replace("</head>", style_tag, 1))
            for fname in os.listdir(stage_dir):
                if fname.startswith("base.") and fname.endswith(".css"):
                    css_path = os.path.join(stage_dir, fname)
                    if os.path.islink(css_path):
                        continue
                    with open(css_path, "r", encoding="utf-8", errors="replace") as f:
                        css = f.read()
                    if "#windowControls" not in css or marker not in css:
                        with open(css_path, "w", encoding="utf-8") as f:
                            f.write(css + rule)
        except OSError:
            pass


def _sync_siyuan_config(
    is_dark: bool,
    *,
    home_dir: str = "/home/guiuser",
    updated_files: list[str] | None = None,
) -> None:
    workspace_dir = str(launcher_attr("WORKSPACE_DIR", "/workspace"))
    ws_dir = os.path.join(workspace_dir, "siyuan")
    try:
        os.makedirs(os.path.join(ws_dir, "conf"), exist_ok=True)
        os.makedirs(os.path.join(ws_dir, "data", "snippets"), exist_ok=True)
        sy_cfg_dir = os.path.join(home_dir, ".config", "siyuan")
        os.makedirs(sy_cfg_dir, exist_ok=True)
        ws_json = os.path.join(sy_cfg_dir, "workspace.json")
        existing_ws: list[str] = []
        if os.path.isfile(ws_json):
            try:
                with open(ws_json, "r", encoding="utf-8") as f:
                    loaded = json.load(f)
                if isinstance(loaded, list):
                    existing_ws = [str(x) for x in loaded if isinstance(x, str) and x.strip()]
            except Exception:
                existing_ws = []
        if not existing_ws:
            with open(ws_json, "w", encoding="utf-8") as f:
                json.dump([ws_dir], f, indent=2, ensure_ascii=False)
                f.write("\n")
            if updated_files is not None:
                updated_files.append(ws_json)
        conf_path = os.path.join(ws_dir, "conf", "conf.json")
        if os.path.isfile(conf_path):
            try:
                with open(conf_path, "r", encoding="utf-8") as f:
                    conf = json.load(f)
                if isinstance(conf, dict):
                    appearance = conf.get("appearance")
                    if not isinstance(appearance, dict):
                        appearance = {}
                        conf["appearance"] = appearance
                    appearance["mode"] = 1 if is_dark else 0
                    with open(conf_path, "w", encoding="utf-8") as f:
                        json.dump(conf, f, indent=2, ensure_ascii=False)
                        f.write("\n")
                    if updated_files is not None:
                        updated_files.append(conf_path)
            except Exception:
                pass
        snippets_path = os.path.join(ws_dir, "data", "snippets", "snippets.json")
        snippets: list[dict] = []
        if os.path.isfile(snippets_path):
            try:
                with open(snippets_path, "r", encoding="utf-8") as f:
                    loaded = json.load(f)
                if isinstance(loaded, list):
                    snippets = [s for s in loaded if isinstance(s, dict)]
            except Exception:
                snippets = []
        hi0_snippet = {
            "id": "hi0-native-chrome",
            "name": "Hi0 Native Window Chrome",
            "type": "css",
            "enabled": True,
            "content": ".toolbar__window, #minWindow, #maxWindow, #restoreWindow, #closeWindow, .toolbar__window-drag { display: none !important; }",
        }
        snippets = [s for s in snippets if s.get("id") != "hi0-native-chrome"]
        snippets.append(hi0_snippet)
        with open(snippets_path, "w", encoding="utf-8") as f:
            json.dump(snippets, f, indent=2, ensure_ascii=False)
            f.write("\n")
        if updated_files is not None:
            updated_files.append(snippets_path)
    except OSError:
        pass


def _sync_app_themes_and_profiles(mode: str, home_dir: str, updated_files: list[str]) -> None:
    """Adapt Qt5/Qt6, GIMP, VS Code, Obsidian, Audacity, LibreOffice, and Inkscape to Hi0 Light/Dark chrome."""
    is_dark = mode == "dark"
    workspace_dir = str(launcher_attr("WORKSPACE_DIR", "/workspace"))
    is_bin_avail = launcher_attr("_is_binary_available", lambda b: bool(shutil.which(b)))

    qt_qss_target = os.path.join(home_dir, ".config", "hi0", "qt.qss")
    _copy_theme_asset(f"qt-{mode}.qss", [qt_qss_target], updated_files)
    qt_style = "adwaita-dark" if is_dark else "adwaita"
    qt_icon_theme = "breeze" if os.path.isdir("/usr/share/icons/breeze") else "Adwaita"
    qtct_body = (
        "[Appearance]\n"
        f"style={qt_style}\n"
        f"icon_theme={qt_icon_theme}\n"
        "standard_dialogs=gtk3\n"
        "\n"
        "[Fonts]\n"
        'fixed="JetBrains Mono,10,-1,5,50,0,0,0,0,0"\n'
        'general="Inter,10,-1,5,50,0,0,0,0,0"\n'
        "\n"
        "[Interface]\n"
        f"stylesheets={qt_qss_target}\n"
    )
    for qtct_name in ("qt5ct", "qt6ct"):
        conf_path = os.path.join(home_dir, ".config", qtct_name, f"{qtct_name}.conf")
        try:
            os.makedirs(os.path.dirname(conf_path), exist_ok=True)
            with open(conf_path, "w", encoding="utf-8") as f:
                f.write(qtct_body)
            updated_files.append(conf_path)
        except OSError:
            pass

    gimp_rc = os.path.join(home_dir, ".config", "GIMP", "3.0", "gimprc")
    try:
        os.makedirs(os.path.dirname(gimp_rc), exist_ok=True)
        existing_rc = ""
        if os.path.isfile(gimp_rc):
            with open(gimp_rc, "r", encoding="utf-8", errors="ignore") as f:
                existing_rc = f.read()
        managed_keys = {
            "theme": '(theme "Default")',
            "theme-color-scheme": f"(theme-color-scheme {'dark' if is_dark else 'light'})",
            "show-welcome-dialog": "(show-welcome-dialog no)",
        }
        lines = [
            ln
            for ln in existing_rc.splitlines()
            if not any(ln.strip().startswith(f"({k} ") for k in managed_keys)
        ]
        lines = [ln for ln in lines if ln.strip() != "# end of gimprc"]
        lines.extend(managed_keys.values())
        lines.append("# end of gimprc")
        with open(gimp_rc, "w", encoding="utf-8") as f:
            f.write("\n".join(lines) + "\n")
        updated_files.append(gimp_rc)
    except OSError:
        pass

    vscode_settings = os.path.join(home_dir, ".config", "Code", "User", "settings.json")
    try:
        os.makedirs(os.path.dirname(vscode_settings), exist_ok=True)
        data: dict = {}
        if os.path.isfile(vscode_settings):
            try:
                with open(vscode_settings, "r", encoding="utf-8") as f:
                    loaded = json.load(f)
                if isinstance(loaded, dict):
                    data = loaded
            except Exception:
                data = {}
        data.setdefault("window.titleBarStyle", "native")
        if data.get("window.titleBarStyle") == "native" and data.get("window.menuBarVisibility") in (None, "compact"):
            data["window.menuBarVisibility"] = "toggle"
        else:
            data.setdefault("window.menuBarVisibility", "toggle")
        data.setdefault("workbench.startupEditor", "none")
        data.setdefault("workbench.secondarySideBar.defaultVisibility", "hidden")
        data["workbench.colorTheme"] = "Default Dark Modern" if is_dark else "Default Light Modern"
        with open(vscode_settings, "w", encoding="utf-8") as f:
            json.dump(data, f, indent=2)
            f.write("\n")
        updated_files.append(vscode_settings)
    except OSError:
        pass

    if (
        is_bin_avail("obsidian")
        or os.path.isdir("/opt/Obsidian")
        or os.path.isdir(os.path.join(workspace_dir, "notes", ".obsidian"))
    ):
        _sync_obsidian_config(is_dark, home_dir=home_dir, updated_files=updated_files)

    if os.path.isfile("/opt/SiYuan/siyuan") or os.path.isdir(os.path.join(workspace_dir, "siyuan")):
        _sync_siyuan_config(is_dark, updated_files=updated_files)

    audacity_cfg = os.path.join(home_dir, ".config", "audacity", "audacity.cfg")
    try:
        os.makedirs(os.path.dirname(audacity_cfg), exist_ok=True)
        if not os.path.isfile(audacity_cfg):
            with open(audacity_cfg, "w", encoding="utf-8") as f:
                f.write(
                    "NewPrefsInitialized=1\n"
                    "[GUI]\n"
                    "ShowSplashScreen=0\n"
                    f"Theme={'dark' if is_dark else 'light'}\n"
                )
        else:
            with open(audacity_cfg, "r", encoding="utf-8", errors="ignore") as f:
                raw = f.read()
            raw = re.sub(r"(?m)^Theme=.*$", f"Theme={'dark' if is_dark else 'light'}", raw)
            if "ShowSplashScreen=" not in raw:
                raw += "\n[GUI]\nShowSplashScreen=0\n"
            with open(audacity_cfg, "w", encoding="utf-8") as f:
                f.write(raw)
        updated_files.append(audacity_cfg)
    except OSError:
        pass

    lo_xcu = os.path.join(home_dir, ".config", "libreoffice", "4", "user", "registrymodifications.xcu")
    try:
        if not os.path.isfile(lo_xcu):
            os.makedirs(os.path.dirname(lo_xcu), exist_ok=True)
            with open(lo_xcu, "w", encoding="utf-8") as f:
                f.write(
                    '<?xml version="1.0" encoding="UTF-8"?>\n'
                    '<oor:items xmlns:oor="http://openoffice.org/2001/registry" xmlns:xs="http://www.w3.org/2001/XMLSchema">\n'
                    '<item oor:path="/org.openoffice.Office.Common/Misc"><prop oor:name="ShowTipOfTheDay" oor:op="fuse"><value>false</value></prop></item>\n'
                    '<item oor:path="/org.openoffice.Office.Common/Save/Document"><prop oor:name="WarnAlienFormat" oor:op="fuse"><value>false</value></prop></item>\n'
                    '<item oor:path="/org.openoffice.Office.Impress/Misc/Start"><prop oor:name="ShowTemplateDialog" oor:op="fuse"><value>false</value></prop></item>\n'
                    "</oor:items>\n"
                )
            updated_files.append(lo_xcu)
    except OSError:
        pass

    inkscape_prefs = os.path.join(home_dir, ".config", "inkscape", "preferences.xml")
    try:
        os.makedirs(os.path.dirname(inkscape_prefs), exist_ok=True)
        dark_val = "1" if is_dark else "0"
        if not os.path.isfile(inkscape_prefs):
            with open(inkscape_prefs, "w", encoding="utf-8") as f:
                f.write(
                    '<?xml version="1.0" encoding="UTF-8" standalone="no"?>\n'
                    '<inkscape version="1">\n'
                    '  <group id="options">\n'
                    '    <group id="boot" enabled="0" shownVer="1.4" />\n'
                    "  </group>\n"
                    '  <group id="theme"\n'
                    '    defaultGtkTheme="Adwaita"\n'
                    '    defaultIconTheme="Adwaita"\n'
                    f'    preferDarkTheme="{dark_val}"\n'
                    f'    darkTheme="{dark_val}"\n'
                    f'    defaultPreferDarkTheme="{dark_val}" />\n'
                    "</inkscape>\n"
                )
            updated_files.append(inkscape_prefs)
        else:
            with open(inkscape_prefs, "r", encoding="utf-8", errors="ignore") as f:
                raw_xml = f.read()
            raw_xml = re.sub(r'preferDarkTheme="[01]"', f'preferDarkTheme="{dark_val}"', raw_xml)
            raw_xml = re.sub(r'darkTheme="[01]"', f'darkTheme="{dark_val}"', raw_xml)
            raw_xml = re.sub(r'defaultPreferDarkTheme="[01]"', f'defaultPreferDarkTheme="{dark_val}"', raw_xml)
            if 'id="boot"' not in raw_xml and '<group id="options"' in raw_xml:
                raw_xml = raw_xml.replace(
                    '<group id="options">',
                    '<group id="options">\n    <group id="boot" enabled="0" shownVer="1.4" />',
                    1,
                )
            elif 'id="boot"' in raw_xml:
                raw_xml = re.sub(r'<group[^>]*id="boot"[^>]*/>', '<group id="boot" enabled="0" shownVer="1.4" />', raw_xml)
            with open(inkscape_prefs, "w", encoding="utf-8") as f:
                f.write(raw_xml)
            updated_files.append(inkscape_prefs)
    except OSError:
        pass


def apply_theme(mode: str) -> dict:
    """Sync host Light/Dark mode into GTK3, GTK4, Qt5/Qt6, Foot PTY terminal, gsettings, and adapted apps."""
    normalized = "light" if str(mode).strip().lower() == "light" else "dark"
    prefer_dark = normalized == "dark"
    set_launcher_attr("CURRENT_THEME", normalized)
    home_dir = "/home/guiuser" if os.path.isdir("/home/guiuser") else os.path.expanduser("~")
    updated_files: list[str] = []
    ini_targets = [
        os.path.join(home_dir, ".config", "gtk-3.0", "settings.ini"),
        os.path.join(home_dir, ".config", "gtk-4.0", "settings.ini"),
    ]
    gtk4_css_targets = [os.path.join(home_dir, ".config", "gtk-4.0", "gtk.css")]
    gtk3_css_targets = [os.path.join(home_dir, ".config", "gtk-3.0", "gtk.css")]
    foot_ini_targets = [os.path.join(home_dir, ".config", "foot", "foot.ini")]
    if os.path.isdir("/home/guiuser"):
        ini_targets.extend(
            [
                "/etc/gtk-3.0/settings.ini",
                "/etc/gtk-4.0/settings.ini",
                "/root/.config/gtk-3.0/settings.ini",
                "/root/.config/gtk-4.0/settings.ini",
            ]
        )
        gtk4_css_targets.extend(["/etc/gtk-4.0/gtk.css", "/root/.config/gtk-4.0/gtk.css"])
        gtk3_css_targets.extend(["/etc/gtk-3.0/gtk.css", "/root/.config/gtk-3.0/gtk.css"])
        foot_ini_targets.append("/etc/xdg/foot/foot.ini")
    for target in ini_targets:
        try:
            _update_gtk_ini_dark(target, prefer_dark)
            updated_files.append(target)
        except OSError:
            pass
    _copy_theme_asset(f"gtk-4.0-{normalized}.css", gtk4_css_targets, updated_files)
    _copy_theme_asset(f"gtk-{normalized}.css", gtk3_css_targets, updated_files)
    _copy_theme_asset(f"foot-{normalized}.ini", foot_ini_targets, updated_files)
    _sync_app_themes_and_profiles(normalized, home_dir, updated_files)

    foot_ptys_synced = _sync_foot_ptys_osc(normalized, home_dir)
    foot_sigusr_ok = False
    if shutil.which("pkill") and _foot_supports_sigusr_theme_switch(foot_ini_targets[0]):
        try:
            sig = "-USR1" if prefer_dark else "-USR2"
            proc = subprocess.run(["pkill", sig, "-x", "foot"], capture_output=True, timeout=2.0)
            foot_sigusr_ok = proc.returncode == 0
        except Exception:
            foot_sigusr_ok = False
    foot_signaled = foot_ptys_synced > 0 or foot_sigusr_ok
    marker_path = os.path.join(home_dir, ".config", "hi0", "theme")
    try:
        os.makedirs(os.path.dirname(marker_path), exist_ok=True)
        with open(marker_path, "w", encoding="utf-8") as f:
            f.write(normalized + "\n")
        updated_files.append(marker_path)
    except OSError:
        pass
    gsettings_ok = False
    if shutil.which("gsettings"):
        gui_env_fn = launcher_attr("_gui_env", lambda: os.environ.copy())
        scheme = "prefer-dark" if prefer_dark else "default"
        gtk_theme = "Adwaita-dark" if prefer_dark else "Adwaita"
        try:
            proc = subprocess.run(
                ["gsettings", "set", "org.gnome.desktop.interface", "color-scheme", scheme],
                env=gui_env_fn(),
                capture_output=True,
                text=True,
                timeout=3.0,
            )
            subprocess.run(
                ["gsettings", "set", "org.gnome.desktop.interface", "gtk-theme", gtk_theme],
                env=gui_env_fn(),
                capture_output=True,
                text=True,
                timeout=3.0,
            )
            gsettings_ok = proc.returncode == 0
        except Exception:
            gsettings_ok = False
    return {
        "ok": True,
        "theme": normalized,
        "gsettingsSynced": gsettings_ok,
        "footSignaled": foot_signaled,
        "footPtysSynced": foot_ptys_synced,
        "cdpPagesSynced": 0,
        "updatedFiles": updated_files,
    }
