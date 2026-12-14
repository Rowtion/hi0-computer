#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod i18n;
mod installer_ops;
mod runtime;
mod win32;

use std::env;
use std::process::Child;
use std::sync::{
    atomic::{AtomicBool, AtomicU64, Ordering},
    Arc, Mutex,
};
use std::thread;
use std::time::Duration;

use serde::Deserialize;
use tao::dpi::{LogicalSize, PhysicalPosition};
use tao::event::{Event, WindowEvent};
use tao::event_loop::{ControlFlow, EventLoopBuilder, EventLoopProxy};
use tao::window::WindowBuilder;
use tray_icon::menu::{Menu, MenuEvent, MenuItem, PredefinedMenuItem};
use tray_icon::{Icon as TrayIconImage, MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use wry::{WebContext, WebViewBuilder};

#[cfg(windows)]
use tao::platform::windows::WindowExtWindows;

use crate::i18n::ShellStrings;
use crate::runtime::{
    build_hub_auth_url, clear_pending_update_handoff, consume_pending_update_script,
    consume_show_window_once_marker, is_local_port_available, log_shell, open_logs_folder,
    open_url_in_browser, pick_free_local_port, probe_hub_status, probe_hub_status_detailed,
    resolve_hub_session_token, resolve_runtime_paths, spawn_detached_update_script,
    spawn_hub_process, terminate_stale_hub_on_port, webview_data_dir, HubProbeResult,
};
#[cfg(windows)]
use crate::win32::{apply_window_chrome, request_window_attention, set_window_dark_mode};
use crate::win32::{
    detect_system_locale, show_error_yes_no_dialog, JobObjectGuard, SingleInstanceGuard,
};

const WINDOW_TITLE: &str = "Hi0 Computer";
const SINGLE_INSTANCE_MUTEX: &str = "Local\\Hi0ComputerSingleInstanceMutex";
const WEBVIEW2_DOWNLOAD_URL: &str = "https://go.microsoft.com/fwlink/p/?LinkId=2124703";
const TRAY_ICON_PNG: &[u8] = include_bytes!("../resources/tray-icon.png");
const HIDE_UNLOAD_GRACE: Duration = Duration::from_secs(60);

#[derive(Debug)]
enum UserEvent {
    HubReady { url: String, needs_onboarding: bool },
    ShowStartupError { title: String, detail: String },
    ResolvePickFolder { id: String, path: Option<String> },
    UnloadHiddenWebView { generation: u64 },
    Ipc(IpcMessage),
    TrayMenu(String),
    TrayClick,
}

/// Generation-based grace scheduler for D13: delays unloading the hidden WebView to `about:blank`
/// for 60 seconds so rapid tray hide/show cycles never flash or lose UI state, while still
/// freeing idle RAM/GPU once hidden past the grace window.
#[derive(Clone)]
struct HideUnloadScheduler {
    generation: Arc<AtomicU64>,
}

impl HideUnloadScheduler {
    fn new() -> Self {
        Self {
            generation: Arc::new(AtomicU64::new(0)),
        }
    }

    fn current(&self) -> u64 {
        self.generation.load(Ordering::SeqCst)
    }

    fn cancel(&self) -> u64 {
        self.generation.fetch_add(1, Ordering::SeqCst).wrapping_add(1)
    }

    fn should_execute(&self, expected_gen: u64, is_window_visible: bool, user_hid: bool, webview_loaded: bool) -> bool {
        self.current() == expected_gen && !is_window_visible && user_hid && webview_loaded
    }

    fn schedule(
        &self,
        proxy: EventLoopProxy<UserEvent>,
        terminating: Arc<AtomicBool>,
        grace: Duration,
    ) -> u64 {
        let target_gen = self.cancel();
        let gen_ref = Arc::clone(&self.generation);
        thread::spawn(move || {
            let step = Duration::from_millis(250);
            let mut elapsed = Duration::ZERO;
            while elapsed < grace {
                if terminating.load(Ordering::SeqCst) || gen_ref.load(Ordering::SeqCst) != target_gen {
                    return;
                }
                let wait = (grace - elapsed).min(step);
                thread::sleep(wait);
                elapsed += wait;
            }
            if !terminating.load(Ordering::SeqCst) && gen_ref.load(Ordering::SeqCst) == target_gen {
                let _ = proxy.send_event(UserEvent::UnloadHiddenWebView {
                    generation: target_gen,
                });
            }
        });
        target_gen
    }
}

fn should_label_hide(is_window_visible: bool, is_minimized: bool) -> bool {
    is_window_visible && !is_minimized
}

fn should_reclaim_existing_hub(
    auth_required: bool,
    has_external_token: bool,
    shell_owns_hub: bool,
) -> bool {
    auth_required && !has_external_token && !shell_owns_hub
}

fn should_show_window_on_launch(
    cli_args: &[String],
    env_show: Option<&str>,
    env_start_hidden: Option<&str>,
) -> bool {
    if cli_args.iter().any(|a| a == "--show-window") {
        return true;
    }
    if cli_args.iter().any(|a| a == "--background" || a == "--hidden") {
        return false;
    }
    if let Some(raw) = env_show.map(|v| v.trim().to_ascii_lowercase()) {
        if raw == "0" || raw == "false" {
            return false;
        }
        if raw == "1" || raw == "true" {
            return true;
        }
    }
    if matches!(
        env_start_hidden.map(|v| v.trim().to_ascii_lowercase()).as_deref(),
        Some("1" | "true")
    ) {
        return false;
    }
    true
}

#[derive(Debug, Deserialize)]
#[serde(tag = "type")]
enum IpcMessage {
    #[serde(rename = "drag")]
    Drag,
    #[serde(rename = "zoom")]
    Zoom,
    #[serde(rename = "minimize")]
    Minimize,
    #[serde(rename = "close")]
    Close,
    #[serde(rename = "pickFolder")]
    PickFolder { id: String },
    #[serde(rename = "setLocale")]
    SetLocale { locale: String },
    #[serde(rename = "setTheme")]
    SetTheme { theme: String },
    #[serde(rename = "retry")]
    Retry,
    #[serde(rename = "quitForUpdate")]
    QuitForUpdate,
    #[serde(rename = "requestAttention")]
    RequestAttention,
    #[serde(rename = "log")]
    Log { message: String },
}

const NATIVE_BRIDGE_INIT_SCRIPT: &str = r#"
(function() {
  if (window !== window.top) return;
  var nextId = 1;
  var pending = Object.create(null);
  function post(payload) {
    try {
      if (window.ipc && typeof window.ipc.postMessage === 'function') {
        window.ipc.postMessage(JSON.stringify(payload));
      }
    } catch (_) {}
  }
  window.__hi0ResolvePickFolder = function(id, path) {
    var entry = pending[id];
    if (!entry) return;
    delete pending[id];
    entry.resolve(typeof path === 'string' ? path : null);
  };
  window.__hi0RejectPickFolder = function(id, reason) {
    var entry = pending[id];
    if (!entry) return;
    delete pending[id];
    entry.reject(new Error(reason || 'pickFolder failed'));
  };
  window.hi0Native = {
    isDesktopShell: true,
    platform: 'windows',
    startWindowDrag: function() { post({ type: 'drag' }); },
    toggleWindowZoom: function() { post({ type: 'zoom' }); },
    minimizeWindow: function() { post({ type: 'minimize' }); },
    closeWindow: function() { post({ type: 'close' }); },
    pickFolder: function() {
      return new Promise(function(resolve, reject) {
        var id = String(nextId++);
        pending[id] = { resolve: resolve, reject: reject };
        try {
          post({ type: 'pickFolder', id: id });
        } catch (err) {
          delete pending[id];
          reject(err);
        }
      });
    },
    setLocale: function(locale) {
      if (typeof locale === 'string' && locale) {
        post({ type: 'setLocale', locale: locale });
      }
    },
    setTheme: function(theme) {
      if (typeof theme === 'string' && theme) {
        post({ type: 'setTheme', theme: theme });
      }
    },
    quitForUpdate: function() { post({ type: 'quitForUpdate' }); },
    requestAttention: function() { post({ type: 'requestAttention' }); }
  };
  try {
    var sysDark = window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches;
    post({ type: 'setTheme', theme: sysDark ? 'dark' : 'light' });
  } catch (_) {}
  var origErr = console.error;
  console.error = function() {
    post({ type: 'log', message: 'console.error: ' + Array.prototype.slice.call(arguments).map(String).join(' ') });
    return origErr.apply(console, arguments);
  };
  window.addEventListener('error', function(e) {
    post({ type: 'log', message: 'window.error: ' + ((e && e.message) || e) });
  });
  window.addEventListener('unhandledrejection', function(e) {
    post({ type: 'log', message: 'unhandledrejection: ' + ((e && e.reason && (e.reason.stack || e.reason.message)) || e.reason) });
  });
  var markShell = function() {
    if (document.documentElement) {
      document.documentElement.dataset.hi0Shell = 'windows';
    }
  };
  markShell();
  document.addEventListener('DOMContentLoaded', markShell, { once: true });
})();
"#;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum MainFrameNavPolicy {
    Allow,
    OpenExternal,
    Block,
}

fn match_local_hub_path<'a>(uri: &'a str, hub_port: u16) -> Option<&'a str> {
    let trimmed = uri.trim();
    for host in ["127.0.0.1", "localhost", "hi0.localhost"] {
        let prefix = format!("http://{host}:{hub_port}");
        if trimmed.len() >= prefix.len() && trimmed[..prefix.len()].eq_ignore_ascii_case(&prefix) {
            let rest = &trimmed[prefix.len()..];
            if rest.is_empty() {
                return Some("/");
            }
            if rest.starts_with('/') || rest.starts_with('?') || rest.starts_with('#') {
                let end = rest.find(['?', '#']).unwrap_or(rest.len());
                let path = &rest[..end];
                return Some(if path.is_empty() { "/" } else { path });
            }
        }
    }
    None
}

fn percent_decode_path(raw: &str) -> Option<String> {
    let bytes = raw.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            if i + 2 >= bytes.len() {
                return None;
            }
            let hi = (bytes[i + 1] as char).to_digit(16)?;
            let lo = (bytes[i + 2] as char).to_digit(16)?;
            let decoded = ((hi << 4) | lo) as u8;
            if decoded == 0 {
                return None;
            }
            out.push(decoded);
            i += 3;
        } else {
            if bytes[i] == 0 {
                return None;
            }
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).ok()
}

fn is_untrusted_subframe_hub_path(path: &str) -> bool {
    let Some(decoded_once) = percent_decode_path(path) else {
        return true;
    };
    // Reject double-encoded paths (`%25...`) outright so multi-pass proxy normalization cannot diverge.
    if decoded_once.contains('%') {
        return true;
    }
    let mut segments = Vec::new();
    for seg in decoded_once.split(['/', '\\']) {
        if seg.is_empty() || seg == "." {
            continue;
        }
        if seg == ".." {
            return true;
        }
        segments.push(seg.to_ascii_lowercase());
    }
    matches!(segments.first().map(String::as_str), Some("api"))
}

fn is_trusted_ipc_sender_uri(uri: &str, hub_port: u16, hub_loaded: bool) -> bool {
    let trimmed = uri.trim();
    if let Some(path) = match_local_hub_path(trimmed, hub_port) {
        return !is_untrusted_subframe_hub_path(path);
    }
    if !hub_loaded {
        let lower = trimmed.to_ascii_lowercase();
        if lower == "about:blank" || lower.starts_with("data:text/html") {
            return true;
        }
    }
    false
}

fn classify_main_frame_navigation(uri: &str, hub_port: u16, hub_loaded: bool) -> MainFrameNavPolicy {
    let trimmed = uri.trim();
    if let Some(path) = match_local_hub_path(trimmed, hub_port) {
        if !is_untrusted_subframe_hub_path(path) {
            return MainFrameNavPolicy::Allow;
        }
        return MainFrameNavPolicy::OpenExternal;
    }
    let lower = trimmed.to_ascii_lowercase();
    if lower == "about:blank" {
        return MainFrameNavPolicy::Allow;
    }
    if !hub_loaded && lower.starts_with("data:text/html") {
        return MainFrameNavPolicy::Allow;
    }
    if lower.starts_with("https://") || lower.starts_with("http://") {
        return MainFrameNavPolicy::OpenExternal;
    }
    MainFrameNavPolicy::Block
}

const HI0_MARK_SVG: &str = r#"<svg xmlns="http://www.w3.org/2000/svg" width="38" height="38" viewBox="132 132 760 760" fill="none" aria-hidden="true"><path fill="currentColor" fill-rule="evenodd" d="M 452.5 184.1 A 27.0 27.0 0 0 1 472.4 181.9 L 753.9 259.7 A 26.0 26.0 0 0 1 773.0 284.8 L 773.0 304.6 A 6.0 6.0 0 0 0 777.2 310.3 L 800.0 317.6 A 20.0 20.0 0 0 1 814.0 336.6 L 814.0 524.6 A 22.0 22.0 0 0 1 804.7 542.6 L 772.1 565.5 A 5.0 5.0 0 0 0 770.0 569.6 L 770.0 573.3 A 5.0 5.0 0 0 0 773.6 578.1 L 799.7 585.8 A 20.0 20.0 0 0 1 814.0 604.9 L 814.0 664.4 A 22.0 22.0 0 0 1 804.4 682.5 L 576.2 838.0 A 26.0 26.0 0 0 1 554.1 841.4 L 227.1 743.1 A 24.0 24.0 0 0 1 210.0 720.2 L 210.0 695.0 A 22.0 22.0 0 0 1 216.3 679.6 L 296.7 597.4 A 22.0 22.0 0 0 1 316.6 591.2 L 351.1 597.9 A 5.0 5.0 0 0 0 357.0 592.9 L 357.0 584.7 A 5.0 5.0 0 0 0 353.5 579.9 L 320.5 569.5 A 25.0 25.0 0 0 1 303.0 545.7 L 303.0 278.4 A 24.0 24.0 0 0 1 315.7 257.2 Z M 374.5 322.8 C 420.2 328.0 526.8 360.0 572.5 382.2 C 589.9 387.4 600.5 401.2 600.5 418.6 C 606.0 453.7 606.0 542.8 600.5 574.6 C 600.5 592.0 589.9 599.4 572.5 594.2 C 526.8 589.0 420.2 557.0 374.5 534.8 C 357.1 529.6 346.5 515.8 346.5 498.4 C 341.0 463.3 341.0 374.2 346.5 342.4 C 346.5 325.0 357.1 317.6 374.5 322.8 Z M 318.3 689.3 A 7.5 7.5 0 0 1 325.9 687.3 L 465.1 729.1 A 6.6 6.6 0 0 1 467.9 740.0 L 462.2 745.9 A 7.5 7.5 0 0 1 454.6 747.9 L 315.4 706.1 A 6.6 6.6 0 0 1 312.6 695.2 Z M 559.2 694.9 A 5.5 5.5 0 0 1 564.7 693.5 L 586.8 700.1 A 5.5 5.5 0 0 1 589.2 709.2 L 576.8 721.9 A 5.5 5.5 0 0 1 571.3 723.3 L 549.2 716.7 A 5.5 5.5 0 0 1 546.8 707.6 Z M 432.0 425.8 L 432.0 464.8 C 432.0 475.2 423.5 481.2 413.0 478.1 C 402.5 474.9 394.0 463.8 394.0 453.3 L 394.0 414.3 C 394.0 403.9 402.5 397.9 413.0 401.1 C 423.5 404.2 432.0 415.3 432.0 425.8 Z M 544.5 459.5 L 544.5 498.5 C 544.5 509.0 536.0 514.9 525.5 511.8 C 515.0 508.7 506.5 497.6 506.5 487.1 L 506.5 448.1 C 506.5 437.6 515.0 431.7 525.5 434.8 C 536.0 437.9 544.5 449.0 544.5 459.5 Z" /></svg>"#;

const FRAMELESS_TOPBAR_CSS: &str = r#"
  .topbar {
    position: fixed; top: 0; left: 0; right: 0; height: 36px;
    padding: 0 8px 0 14px;
    display: flex; align-items: center; justify-content: flex-end;
    user-select: none; z-index: 10;
  }
  .win-ctrls { display: flex; align-items: center; gap: 2px; }
  .ctrl-btn {
    width: 32px; height: 26px; border: 0; border-radius: 6px;
    background: transparent; color: var(--muted);
    display: inline-flex; align-items: center; justify-content: center;
    cursor: pointer; transition: background 140ms ease, color 140ms ease;
  }
  .ctrl-btn:hover { background: var(--ctrl-hover); color: var(--ink-strong); }
  .ctrl-btn.close:hover { background: #C93838; color: #FFFFFF; }
  .ctrl-btn:focus-visible { outline: 2px solid var(--accent-focus); outline-offset: 2px; }
"#;

const FRAMELESS_TOPBAR_SCRIPT: &str = r#"
<script>
  (function() {
    function send(type) {
      try {
        if (window.ipc && typeof window.ipc.postMessage === 'function') {
          window.ipc.postMessage(JSON.stringify({ type: type }));
        }
      } catch (_) {}
    }
    var bar = document.getElementById('hi0-shell-topbar');
    if (bar) {
      bar.addEventListener('mousedown', function(e) {
        if (e.button === 0 && !e.target.closest('button')) send('drag');
      });
      bar.addEventListener('dblclick', function(e) {
        if (!e.target.closest('button')) send('zoom');
      });
    }
    var minBtn = document.getElementById('hi0-win-min');
    if (minBtn) minBtn.addEventListener('click', function() { send('minimize'); });
    var closeBtn = document.getElementById('hi0-win-close');
    if (closeBtn) closeBtn.addEventListener('click', function() { send('close'); });
  })();
</script>
"#;

fn frameless_topbar_html(s: &ShellStrings) -> String {
    let min_aria = escape_html(s.minimize_aria);
    let close_aria = escape_html(s.close_aria);
    format!(
        r#"<div class="topbar" id="hi0-shell-topbar">
    <div class="win-ctrls">
      <button type="button" class="ctrl-btn" id="hi0-win-min" aria-label="{min_aria}">
        <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true"><path d="M1.5 5h7" stroke="currentColor" stroke-width="1.2" stroke-linecap="round"/></svg>
      </button>
      <button type="button" class="ctrl-btn close" id="hi0-win-close" aria-label="{close_aria}">
        <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true"><path d="M2 2l6 6M8 2L2 8" stroke="currentColor" stroke-width="1.2" stroke-linecap="round"/></svg>
      </button>
    </div>
  </div>"#
    )
}

fn boot_html(locale: &str) -> String {
    let s = ShellStrings::for_locale(locale);
    let starting = escape_html(s.boot_starting);
    let topbar = frameless_topbar_html(&s);
    format!(
        r#"<!doctype html>
<html lang="{locale}">
<head>
<meta charset="utf-8" />
<style>
  *, *::before, *::after {{ box-sizing: border-box; }}
  :root {{
    color-scheme: light dark;
    --bg: #F9F9FA;
    --card: #FFFFFF;
    --ink-strong: #111318;
    --ink: #1C1F26;
    --sub: #525866;
    --muted: #616775;
    --border: rgba(17, 19, 24, 0.085);
    --rim: rgba(255, 255, 255, 0.92);
    --ctrl-hover: #EAEAEF;
    --accent: #1868C4;
    --accent-focus: #1868C4;
    --spinner-track: #D8D8DF;
  }}
  @media (prefers-color-scheme: dark) {{
    :root {{
      --bg: #05070A;
      --card: #0B0E13;
      --ink-strong: #FFFFFF;
      --ink: #EAF0F7;
      --sub: #92A2B4;
      --muted: #77879A;
      --border: rgba(196, 226, 248, 0.08);
      --rim: rgba(196, 226, 248, 0.14);
      --ctrl-hover: #181F2B;
      --accent: #3888F0;
      --accent-focus: #58A0F8;
      --spinner-track: #222936;
    }}
  }}
  html, body {{
    height: 100%; margin: 0; display: grid; place-items: center;
    font-family: "Segoe UI Variable Text", "Segoe UI", "Microsoft YaHei UI", system-ui, sans-serif;
    background: var(--bg); color: var(--ink);
    user-select: none;
  }}
  {FRAMELESS_TOPBAR_CSS}
  .boot {{
    display: flex; flex-direction: column; align-items: center; gap: 14px;
    text-align: center;
  }}
  .mark {{
    width: 60px; height: 60px; border-radius: 16px;
    background: var(--card); border: 1px solid var(--border);
    box-shadow: inset 0 1px 0 var(--rim), 0 1px 3px rgba(17, 19, 24, 0.04);
    display: flex; align-items: center; justify-content: center;
    color: var(--ink-strong);
  }}
  .title {{
    margin: 0; font-size: 18px; font-weight: 600;
    letter-spacing: -0.01em; color: var(--ink-strong);
  }}
  .status {{
    display: inline-flex; align-items: center; gap: 8px;
    font-size: 13px; color: var(--sub);
  }}
  .spinner {{
    width: 14px; height: 14px; border-radius: 9999px;
    border: 2px solid var(--spinner-track);
    border-top-color: var(--accent);
    animation: hi0Spin 0.85s linear infinite;
  }}
  @keyframes hi0Spin {{ to {{ transform: rotate(360deg); }} }}
  @media (prefers-reduced-motion: reduce) {{
    .spinner {{ animation: none; border-color: var(--accent); opacity: 0.65; }}
  }}
</style>
</head>
<body>
  {topbar}
  <main class="boot" role="status" aria-live="polite">
    <div class="mark">{HI0_MARK_SVG}</div>
    <h1 class="title">Hi0 Computer</h1>
    <div class="status">
      <span class="spinner" aria-hidden="true"></span>
      <span>{starting}</span>
    </div>
  </main>
  {FRAMELESS_TOPBAR_SCRIPT}
</body>
</html>"#
    )
}

fn escape_html(raw: &str) -> String {
    raw.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
}

fn startup_error_html(locale: &str, title: &str, detail: &str) -> String {
    let s = ShellStrings::for_locale(locale);
    let safe_title = escape_html(title);
    let safe_detail = escape_html(detail);
    let topbar = frameless_topbar_html(&s);
    format!(
        r#"<!doctype html>
<html lang="{locale}">
<head>
<meta charset="utf-8" />
<style>
  *, *::before, *::after {{ box-sizing: border-box; }}
  :root {{
    color-scheme: light dark;
    --bg: #F9F9FA;
    --card: #FFFFFF;
    --ink-strong: #111318;
    --ink: #1C1F26;
    --sub: #525866;
    --muted: #616775;
    --border: rgba(17, 19, 24, 0.085);
    --rim: rgba(255, 255, 255, 0.92);
    --ctrl-hover: #EAEAEF;
    --accent: #1868C4;
    --accent-hover: #1459AC;
    --accent-focus: #1868C4;
  }}
  @media (prefers-color-scheme: dark) {{
    :root {{
      --bg: #05070A;
      --card: #0B0E13;
      --ink-strong: #FFFFFF;
      --ink: #EAF0F7;
      --sub: #92A2B4;
      --muted: #77879A;
      --border: rgba(196, 226, 248, 0.08);
      --rim: rgba(196, 226, 248, 0.14);
      --ctrl-hover: #181F2B;
      --accent: #2474DB;
      --accent-hover: #3888F0;
      --accent-focus: #58A0F8;
    }}
  }}
  html, body {{
    height: 100%; margin: 0; display: grid; place-items: center;
    font-family: "Segoe UI Variable Text", "Segoe UI", "Microsoft YaHei UI", system-ui, sans-serif;
    background: var(--bg); color: var(--ink);
  }}
  {FRAMELESS_TOPBAR_CSS}
  .card {{
    max-width: 440px; padding: 24px 28px; border-radius: 16px;
    background: var(--card); border: 1px solid var(--border);
    text-align: center;
    box-shadow: inset 0 1px 0 var(--rim), 0 3px 8px rgba(17, 19, 24, 0.04), 0 22px 56px rgba(17, 19, 24, 0.068);
  }}
  @media (prefers-color-scheme: dark) {{
    .card {{
      box-shadow: inset 0 1px 0 var(--rim), 0 12px 34px rgba(0, 0, 0, 0.84);
    }}
  }}
  h1 {{ margin: 0 0 8px; font-size: 18px; font-weight: 600; color: var(--ink-strong); }}
  .detail {{ margin: 0 0 20px; font-size: 13px; line-height: 1.55; color: var(--sub); word-break: break-word; }}
  .retry-btn {{
    appearance: none; border: 0; border-radius: 8px;
    background: var(--accent); color: #FFFFFF; font-size: 13px; font-weight: 560;
    height: 36px; padding: 0 20px; cursor: pointer;
  }}
  .retry-btn:hover {{ background: var(--accent-hover); }}
  .retry-btn:focus-visible {{ outline: 2px solid var(--accent-focus); outline-offset: 2px; }}
</style>
</head>
<body>
  {topbar}
  <div class="card">
    <h1>{safe_title}</h1>
    <p class="detail">{safe_detail}</p>
    <button type="button" class="retry-btn" onclick="window.ipc && window.ipc.postMessage(JSON.stringify({{type:'retry'}}))">{}</button>
  </div>
  {FRAMELESS_TOPBAR_SCRIPT}
</body>
</html>"#,
        escape_html(s.retry)
    )
}

fn load_tray_icon() -> TrayIconImage {
    if let Ok(img) = image::load_from_memory(TRAY_ICON_PNG) {
        let rgba = img.to_rgba8();
        let (w, h) = rgba.dimensions();
        if let Ok(icon) = TrayIconImage::from_rgba(rgba.into_raw(), w, h) {
            return icon;
        }
    }
    let fallback = vec![24u8, 104, 196, 255].repeat(16 * 16);
    TrayIconImage::from_rgba(fallback, 16, 16).expect("fallback tray icon")
}

struct HubState {
    port: u16,
    child: Option<Child>,
    loaded: bool,
    job: Option<JobObjectGuard>,
    session_token: String,
    has_external_token: bool,
    shell_owns_hub: bool,
}

fn kick_hub_bootstrap(
    proxy: EventLoopProxy<UserEvent>,
    hub_state: Arc<Mutex<HubState>>,
    locale_ref: Arc<Mutex<&'static str>>,
    terminating: Arc<AtomicBool>,
) {
    thread::spawn(move || {
        if terminating.load(Ordering::SeqCst) {
            return;
        }

        let (mut port, session_token, has_external_token, shell_owns_hub) = {
            let guard = hub_state.lock().unwrap();
            (
                guard.port,
                guard.session_token.clone(),
                guard.has_external_token,
                guard.shell_owns_hub,
            )
        };

        match probe_hub_status_detailed(port) {
            HubProbeResult::Ready(probe) => {
                if should_reclaim_existing_hub(
                    probe.auth_required,
                    has_external_token,
                    shell_owns_hub,
                ) {
                    log_shell(&format!(
                        "pre-existing Hi0 Hub on port {port} requires session auth not owned by this shell; reclaiming port"
                    ));
                    terminate_stale_hub_on_port(port);
                } else {
                    {
                        let mut guard = hub_state.lock().unwrap();
                        guard.loaded = true;
                    }
                    let url = build_hub_auth_url("127.0.0.1", port, &session_token);
                    log_shell(&format!(
                        "hub ready port={port} needs_onboarding={}",
                        probe.needs_onboarding
                    ));
                    let _ = proxy.send_event(UserEvent::HubReady {
                        url,
                        needs_onboarding: probe.needs_onboarding,
                    });
                    return;
                }
            }
            HubProbeResult::StaleVersion { found_version } => {
                log_shell(&format!(
                    "stale Hi0 Hub (version={}, expected={}) holds port {port}; terminating stale Hub to reclaim port",
                    found_version.as_deref().unwrap_or("unknown"),
                    env!("CARGO_PKG_VERSION")
                ));
                terminate_stale_hub_on_port(port);
            }
            HubProbeResult::NotHi0 => {}
        }

        if !is_local_port_available(port) {
            if let Some(free) = pick_free_local_port() {
                log_shell(&format!(
                    "port {port} occupied; switching to free local port {free}"
                ));
                port = free;
                let mut guard = hub_state.lock().unwrap();
                guard.port = port;
            }
        }

        let mut needs_spawn = true;
        {
            let mut guard = hub_state.lock().unwrap();
            if let Some(ref mut ch) = guard.child {
                if let Ok(None) = ch.try_wait() {
                    needs_spawn = false;
                }
            }
        }

        if needs_spawn {
            let Some(rt) = resolve_runtime_paths() else {
                log_shell("runtime or node.exe missing");
                let loc = *locale_ref.lock().unwrap();
                let (title, detail) = if loc.starts_with("en") {
                    (
                        "Hi0 Runtime Missing".to_string(),
                        "The bundled Hi0 runtime or Node.js (>=22.12) executable could not be found. Reinstall Hi0 and click Retry.".to_string(),
                    )
                } else {
                    (
                        "未找到 Hi0 本地运行组件".to_string(),
                        "未检测到内置运行组件或 Node.js（>=22.12）。请重新安装完整版 Hi0 后点击重试。".to_string(),
                    )
                };
                let _ = proxy.send_event(UserEvent::ShowStartupError { title, detail });
                return;
            };

            let mut guard = hub_state.lock().unwrap();
            match spawn_hub_process(&rt, port, &guard.session_token, &guard.job) {
                Ok(child) => {
                    guard.child = Some(child);
                    guard.shell_owns_hub = true;
                }
                Err(err) => {
                    log_shell(&format!("failed to start hi0-hub: {err}"));
                    let loc = *locale_ref.lock().unwrap();
                    let title = if loc.starts_with("en") {
                        "Failed to Launch Hi0".to_string()
                    } else {
                        "无法启动 Hi0 服务".to_string()
                    };
                    let _ = proxy.send_event(UserEvent::ShowStartupError {
                        title,
                        detail: err.to_string(),
                    });
                    return;
                }
            }
        }

        for _ in 0..90 {
            if terminating.load(Ordering::SeqCst) {
                return;
            }
            if let Some(probe) = probe_hub_status(port) {
                {
                    let mut guard = hub_state.lock().unwrap();
                    guard.loaded = true;
                }
                let url = build_hub_auth_url("127.0.0.1", port, &session_token);
                log_shell(&format!(
                    "hub ready port={port} needs_onboarding={}",
                    probe.needs_onboarding
                ));
                let _ = proxy.send_event(UserEvent::HubReady {
                    url,
                    needs_onboarding: probe.needs_onboarding,
                });
                return;
            }
            thread::sleep(Duration::from_millis(150));
        }

        log_shell("hub readiness timed out");
        let loc = *locale_ref.lock().unwrap();
        let (title, detail) = if loc.starts_with("en") {
            (
                "Hi0 Startup Timed Out".to_string(),
                format!("Could not connect to local service at 127.0.0.1:{port}. Check %LOCALAPPDATA%\\Hi0\\logs\\hi0-hub.log and click Retry."),
            )
        } else {
            (
                "Hi0 服务启动超时".to_string(),
                format!("无法连接到本地服务 127.0.0.1:{port}。请检查 %LOCALAPPDATA%\\Hi0\\logs\\hi0-hub.log 后点击重试。"),
            )
        };
        let _ = proxy.send_event(UserEvent::ShowStartupError { title, detail });
    });
}

fn shutdown_hub(hub_state: &Arc<Mutex<HubState>>) {
    let mut guard = hub_state.lock().unwrap();
    if let Some(mut child) = guard.child.take() {
        // Close stdin first to trigger graceful shutdown via HI0_PARENT_STDIN_WATCH=1
        drop(child.stdin.take());
        for _ in 0..20 {
            if let Ok(Some(_)) = child.try_wait() {
                break;
            }
            thread::sleep(Duration::from_millis(50));
        }
        let _ = child.kill();
        let _ = child.wait();
    }
    guard.shell_owns_hub = false;
    // Dropping JobObjectGuard guarantees no descendant node processes survive
    guard.job = None;
}

fn main() {
    let cli_args: Vec<String> = env::args().collect();
    if cli_args.iter().any(|a| a == "--stop-running") {
        std::process::exit(installer_ops::run_stop_running());
    }
    if cli_args.iter().any(|a| a == "--setup-sandbox") {
        std::process::exit(installer_ops::run_setup_sandbox());
    }

    let _single_instance = match SingleInstanceGuard::acquire(SINGLE_INSTANCE_MUTEX, WINDOW_TITLE) {
        Some(guard) => guard,
        None => return,
    };

    log_shell("hi0-win-shell starting");
    clear_pending_update_handoff();

    let initial_locale = ShellStrings::normalize_locale(Some(&detect_system_locale()));
    let locale_ref = Arc::new(Mutex::new(initial_locale));
    let terminating = Arc::new(AtomicBool::new(false));
    let hide_unload = HideUnloadScheduler::new();

    let preferred_port: u16 = env::var("HI0_HUB_PORT")
        .ok()
        .and_then(|v| v.trim().parse::<u16>().ok())
        .unwrap_or(17700);

    let (session_token, has_external_token) =
        resolve_hub_session_token(env::var("HI0_HUB_SESSION_TOKEN").ok().as_deref());

    let hub_state = Arc::new(Mutex::new(HubState {
        port: preferred_port,
        child: None,
        loaded: false,
        job: JobObjectGuard::new(),
        session_token,
        has_external_token,
        shell_owns_hub: false,
    }));

    let event_loop = EventLoopBuilder::<UserEvent>::with_user_event().build();
    let proxy = event_loop.create_proxy();

    // Forward tray menu & click events into tao's main event loop
    let menu_proxy = proxy.clone();
    MenuEvent::set_event_handler(Some(move |event: MenuEvent| {
        let _ = menu_proxy.send_event(UserEvent::TrayMenu(event.id.0));
    }));
    let show_window_on_launch = should_show_window_on_launch(
        &cli_args,
        env::var("HI0_SHOW_WINDOW").ok().as_deref(),
        env::var("HI0_START_HIDDEN").ok().as_deref(),
    ) || consume_show_window_once_marker();

    let tray_proxy = proxy.clone();
    TrayIconEvent::set_event_handler(Some(move |event: TrayIconEvent| match event {
        TrayIconEvent::Click {
            button: MouseButton::Left,
            button_state: MouseButtonState::Up,
            ..
        }
        | TrayIconEvent::DoubleClick { .. } => {
            let _ = tray_proxy.send_event(UserEvent::TrayClick);
        }
        _ => {}
    }));

    let window = WindowBuilder::new()
        .with_title(WINDOW_TITLE)
        .with_inner_size(LogicalSize::new(1360.0, 880.0))
        .with_min_inner_size(LogicalSize::new(960.0, 640.0))
        .with_decorations(false)
        .with_resizable(true)
        .with_visible(show_window_on_launch)
        .build(&event_loop)
        .expect("failed to create Hi0 main window");

    // Center window on primary monitor
    if let Some(monitor) = window.primary_monitor() {
        let m_size = monitor.size();
        let w_size = window.outer_size();
        let x = ((m_size.width as i32) - (w_size.width as i32)).max(0) / 2;
        let y = ((m_size.height as i32) - (w_size.height as i32)).max(0) / 2;
        window.set_outer_position(PhysicalPosition::new(x, y));
    }

    #[cfg(windows)]
    {
        apply_window_chrome(window.hwnd(), false);
    }

    let ipc_proxy = proxy.clone();
    let ipc_hub_state = Arc::clone(&hub_state);
    let nav_hub_state = Arc::clone(&hub_state);
    let mut web_context = WebContext::new(Some(webview_data_dir()));
    let webview = match WebViewBuilder::with_web_context(&mut web_context)
        .with_html(boot_html(initial_locale))
        .with_initialization_script_for_main_only(NATIVE_BRIDGE_INIT_SCRIPT, true)
        .with_devtools(cfg!(debug_assertions))
        .with_navigation_handler(move |uri| {
            let (port, loaded) = {
                let g = nav_hub_state.lock().unwrap();
                (g.port, g.loaded)
            };
            match classify_main_frame_navigation(&uri, port, loaded) {
                MainFrameNavPolicy::Allow => true,
                MainFrameNavPolicy::OpenExternal => {
                    open_url_in_browser(&uri);
                    false
                }
                MainFrameNavPolicy::Block => {
                    log_shell(&format!("blocked untrusted main-frame navigation: {uri}"));
                    false
                }
            }
        })
        .with_ipc_handler(move |req| {
            let (port, loaded) = {
                let g = ipc_hub_state.lock().unwrap();
                (g.port, g.loaded)
            };
            let sender_uri = req.uri().to_string();
            if !is_trusted_ipc_sender_uri(&sender_uri, port, loaded) {
                log_shell(&format!("blocked untrusted IPC sender: {sender_uri}"));
                return;
            }
            let body = req.body();
            if let Ok(msg) = serde_json::from_str::<IpcMessage>(body) {
                let _ = ipc_proxy.send_event(UserEvent::Ipc(msg));
            }
        })
        .build(&window)
    {
        Ok(wv) => wv,
        Err(err) => {
            log_shell(&format!("failed to initialize WebView2: {err}"));
            let (title, msg) = if initial_locale.starts_with("zh") {
                (
                    "Hi0 Computer 需要 Microsoft Edge WebView2",
                    format!(
                        "未能初始化 Microsoft Edge WebView2 运行时：\n{err}\n\n是否立即打开微软官方页面下载安装 WebView2？"
                    ),
                )
            } else {
                (
                    "Hi0 Computer Requires Microsoft Edge WebView2",
                    format!(
                        "Failed to initialize Microsoft Edge WebView2 Runtime:\n{err}\n\nOpen Microsoft's official WebView2 download page now?"
                    ),
                )
            };
            if show_error_yes_no_dialog(title, &msg) {
                open_url_in_browser(WEBVIEW2_DOWNLOAD_URL);
            }
            return;
        }
    };

    // Build native Windows system tray menu
    let s = ShellStrings::for_locale(initial_locale);
    let tray_menu = Menu::new();
    let item_toggle = MenuItem::with_id(
        "toggle",
        if show_window_on_launch {
            s.hide_window
        } else {
            s.open_space
        },
        true,
        None,
    );
    let item_runtime = MenuItem::with_id("runtime", s.runtime_starting, false, None);
    let item_browser = MenuItem::with_id("browser", s.open_in_browser, true, None);
    let item_logs = MenuItem::with_id("logs", s.open_logs, true, None);
    let item_reload = MenuItem::with_id("reload", s.reload, true, None);
    let item_quit = MenuItem::with_id("quit", s.quit_hi0, true, None);
    let _ = tray_menu.append_items(&[
        &item_toggle,
        &item_runtime,
        &PredefinedMenuItem::separator(),
        &item_browser,
        &item_logs,
        &item_reload,
        &PredefinedMenuItem::separator(),
        &item_quit,
    ]);

    let _tray = TrayIconBuilder::new()
        .with_tooltip(WINDOW_TITLE)
        .with_icon(load_tray_icon())
        .with_menu(Box::new(tray_menu))
        .build()
        .ok();

    kick_hub_bootstrap(
        proxy.clone(),
        Arc::clone(&hub_state),
        Arc::clone(&locale_ref),
        Arc::clone(&terminating),
    );

    let mut is_window_visible = show_window_on_launch;
    let mut user_hid_window = false;
    let mut webview_loaded_hub = false;
    let mut hub_url: Option<String> = None;

    event_loop.run(move |event, _, control_flow| {
        *control_flow = ControlFlow::Wait;

        match event {
            Event::WindowEvent {
                event: WindowEvent::CloseRequested,
                ..
            } => {
                // Hide to system tray with 60s grace window before unloading hidden WebView (D13)
                user_hid_window = true;
                window.set_visible(false);
                is_window_visible = false;
                if webview_loaded_hub {
                    hide_unload.schedule(
                        proxy.clone(),
                        Arc::clone(&terminating),
                        HIDE_UNLOAD_GRACE,
                    );
                }
                let loc = *locale_ref.lock().unwrap();
                item_toggle.set_text(ShellStrings::for_locale(loc).open_space);
            }
            Event::WindowEvent {
                event: WindowEvent::Resized(_),
                ..
            } => {
                let loc = *locale_ref.lock().unwrap();
                let s = ShellStrings::for_locale(loc);
                item_toggle.set_text(if should_label_hide(is_window_visible, window.is_minimized()) {
                    s.hide_window
                } else {
                    s.open_space
                });
            }
            Event::WindowEvent {
                event: WindowEvent::Focused(true),
                ..
            } => {
                // Cancel any pending hide-unload timer and restore if awakened from tray/minimize
                hide_unload.cancel();
                user_hid_window = false;
                is_window_visible = true;
                let loc = *locale_ref.lock().unwrap();
                let s = ShellStrings::for_locale(loc);
                item_toggle.set_text(if should_label_hide(is_window_visible, window.is_minimized()) {
                    s.hide_window
                } else {
                    s.open_space
                });
                if !webview_loaded_hub {
                    if let Some(ref url) = hub_url {
                        webview_loaded_hub = true;
                        let _ = webview.load_url(url);
                    }
                }
            }
            Event::UserEvent(user_event) => match user_event {
                UserEvent::UnloadHiddenWebView { generation } => {
                    if !terminating.load(Ordering::SeqCst)
                        && hide_unload.should_execute(
                            generation,
                            is_window_visible,
                            user_hid_window,
                            webview_loaded_hub,
                        )
                    {
                        webview_loaded_hub = false;
                        let _ = webview.load_url("about:blank");
                        log_shell("unloaded hidden WebView after 60s grace window");
                    }
                }
                UserEvent::HubReady {
                    url,
                    needs_onboarding,
                } => {
                    hub_url = Some(url.clone());
                    let loc = *locale_ref.lock().unwrap();
                    let s = ShellStrings::for_locale(loc);
                    let port = hub_state.lock().unwrap().port;
                    item_runtime.set_text(format!("{} · :{port}", s.runtime_running));
                    if is_window_visible || (!user_hid_window && (needs_onboarding || show_window_on_launch)) {
                        hide_unload.cancel();
                        webview_loaded_hub = true;
                        let _ = webview.load_url(&url);
                        if !is_window_visible || window.is_minimized() {
                            window.set_minimized(false);
                            window.set_visible(true);
                            window.set_focus();
                            is_window_visible = true;
                            item_toggle.set_text(s.hide_window);
                        }
                    }
                }
                UserEvent::ShowStartupError { title, detail } => {
                    hide_unload.cancel();
                    hub_state.lock().unwrap().loaded = false;
                    webview_loaded_hub = false;
                    hub_url = None;
                    let loc = *locale_ref.lock().unwrap();
                    let _ = webview.load_html(&startup_error_html(loc, &title, &detail));
                    window.set_minimized(false);
                    window.set_visible(true);
                    window.set_focus();
                    is_window_visible = true;
                    item_toggle.set_text(ShellStrings::for_locale(loc).hide_window);
                }
                UserEvent::ResolvePickFolder { id, path } => {
                    let id_json = serde_json::to_string(&id).unwrap_or_else(|_| "\"\"".to_string());
                    let path_json = match path {
                        Some(p) => serde_json::to_string(&p).unwrap_or_else(|_| "null".to_string()),
                        None => "null".to_string(),
                    };
                    let script = format!(
                        "window.__hi0ResolvePickFolder && window.__hi0ResolvePickFolder({id_json}, {path_json});"
                    );
                    let _ = webview.evaluate_script(&script);
                }
                UserEvent::Ipc(msg) => match msg {
                    IpcMessage::Drag => {
                        let _ = window.drag_window();
                    }
                    IpcMessage::Zoom => {
                        window.set_maximized(!window.is_maximized());
                    }
                    IpcMessage::Minimize => {
                        window.set_minimized(true);
                        let loc = *locale_ref.lock().unwrap();
                        item_toggle.set_text(ShellStrings::for_locale(loc).open_space);
                    }
                    IpcMessage::Close => {
                        user_hid_window = true;
                        window.set_visible(false);
                        is_window_visible = false;
                        if webview_loaded_hub {
                            hide_unload.schedule(
                                proxy.clone(),
                                Arc::clone(&terminating),
                                HIDE_UNLOAD_GRACE,
                            );
                        }
                        let loc = *locale_ref.lock().unwrap();
                        item_toggle.set_text(ShellStrings::for_locale(loc).open_space);
                    }
                    IpcMessage::PickFolder { id } => {
                        let pick_proxy = proxy.clone();
                        thread::spawn(move || {
                            let picked = rfd::FileDialog::new()
                                .pick_folder()
                                .map(|p| p.to_string_lossy().into_owned());
                            let _ = pick_proxy.send_event(UserEvent::ResolvePickFolder {
                                id,
                                path: picked,
                            });
                        });
                    }
                    IpcMessage::SetLocale { locale } => {
                        let next = ShellStrings::normalize_locale(Some(&locale));
                        let mut loc_guard = locale_ref.lock().unwrap();
                        if *loc_guard != next {
                            *loc_guard = next;
                            let s = ShellStrings::for_locale(next);
                            let (loaded, port) = {
                                let g = hub_state.lock().unwrap();
                                (g.loaded, g.port)
                            };
                            item_toggle.set_text(
                                if should_label_hide(is_window_visible, window.is_minimized()) {
                                    s.hide_window
                                } else {
                                    s.open_space
                                },
                            );
                            item_runtime.set_text(if loaded {
                                format!("{} · :{port}", s.runtime_running)
                            } else {
                                s.runtime_starting.to_string()
                            });
                            item_browser.set_text(s.open_in_browser);
                            item_logs.set_text(s.open_logs);
                            item_reload.set_text(s.reload);
                            item_quit.set_text(s.quit_hi0);
                        }
                    }
                    IpcMessage::SetTheme { theme } => {
                        let is_dark = theme.trim().eq_ignore_ascii_case("dark");
                        #[cfg(windows)]
                        {
                            set_window_dark_mode(window.hwnd(), is_dark);
                        }
                        #[cfg(not(windows))]
                        {
                            let _ = is_dark;
                        }
                    }
                    IpcMessage::RequestAttention => {
                        #[cfg(windows)]
                        {
                            request_window_attention(window.hwnd());
                        }
                    }
                    IpcMessage::Retry => {
                        hide_unload.cancel();
                        hub_state.lock().unwrap().loaded = false;
                        webview_loaded_hub = false;
                        hub_url = None;
                        let loc = *locale_ref.lock().unwrap();
                        let _ = webview.load_html(&boot_html(loc));
                        kick_hub_bootstrap(
                            proxy.clone(),
                            Arc::clone(&hub_state),
                            Arc::clone(&locale_ref),
                            Arc::clone(&terminating),
                        );
                    }
                    IpcMessage::QuitForUpdate => {
                        log_shell("quitting for in-app update");
                        terminating.store(true, Ordering::SeqCst);
                        hide_unload.cancel();
                        let pending_script = consume_pending_update_script();
                        shutdown_hub(&hub_state);
                        if let Some(script_path) = pending_script {
                            match spawn_detached_update_script(&script_path) {
                                Ok(()) => log_shell(&format!(
                                    "spawned detached update script {}",
                                    script_path.display()
                                )),
                                Err(err) => log_shell(&format!(
                                    "failed to spawn detached update script {}: {err}",
                                    script_path.display()
                                )),
                            }
                        }
                        *control_flow = ControlFlow::Exit;
                    }
                    IpcMessage::Log { message } => {
                        log_shell(&format!("js {message}"));
                    }
                },
                UserEvent::TrayClick => {
                    hide_unload.cancel();
                    user_hid_window = false;
                    let loc = *locale_ref.lock().unwrap();
                    if !webview_loaded_hub {
                        if let Some(ref url) = hub_url {
                            webview_loaded_hub = true;
                            let _ = webview.load_url(url);
                        } else {
                            let _ = webview.load_html(&boot_html(loc));
                        }
                    }
                    window.set_minimized(false);
                    window.set_visible(true);
                    window.set_focus();
                    is_window_visible = true;
                    item_toggle.set_text(ShellStrings::for_locale(loc).hide_window);
                }
                UserEvent::TrayMenu(id) => match id.as_str() {
                    "toggle" => {
                        let loc = *locale_ref.lock().unwrap();
                        let s = ShellStrings::for_locale(loc);
                        if should_label_hide(is_window_visible, window.is_minimized()) {
                            user_hid_window = true;
                            window.set_visible(false);
                            is_window_visible = false;
                            if webview_loaded_hub {
                                hide_unload.schedule(
                                    proxy.clone(),
                                    Arc::clone(&terminating),
                                    HIDE_UNLOAD_GRACE,
                                );
                            }
                            item_toggle.set_text(s.open_space);
                        } else {
                            hide_unload.cancel();
                            user_hid_window = false;
                            if !webview_loaded_hub {
                                if let Some(ref url) = hub_url {
                                    webview_loaded_hub = true;
                                    let _ = webview.load_url(url);
                                } else {
                                    let _ = webview.load_html(&boot_html(loc));
                                }
                            }
                            window.set_minimized(false);
                            window.set_visible(true);
                            window.set_focus();
                            is_window_visible = true;
                            item_toggle.set_text(s.hide_window);
                        }
                    }
                    "browser" => {
                        let (port, token) = {
                            let g = hub_state.lock().unwrap();
                            (g.port, g.session_token.clone())
                        };
                        open_url_in_browser(&build_hub_auth_url("127.0.0.1", port, &token));
                    }
                    "logs" => {
                        open_logs_folder();
                    }
                    "reload" => {
                        hide_unload.cancel();
                        user_hid_window = false;
                        let loc = *locale_ref.lock().unwrap();
                        let s = ShellStrings::for_locale(loc);
                        let (loaded, port, token) = {
                            let g = hub_state.lock().unwrap();
                            (g.loaded, g.port, g.session_token.clone())
                        };
                        // Mirror macOS reloadPage(): reveal window if hidden/minimized instead of loading invisibly
                        window.set_minimized(false);
                        window.set_visible(true);
                        window.set_focus();
                        is_window_visible = true;
                        item_toggle.set_text(s.hide_window);
                        if loaded {
                            let target = build_hub_auth_url("127.0.0.1", port, &token);
                            hub_url = Some(target.clone());
                            webview_loaded_hub = true;
                            let _ = webview.load_url(&target);
                        } else {
                            let _ = webview.load_html(&boot_html(loc));
                            kick_hub_bootstrap(
                                proxy.clone(),
                                Arc::clone(&hub_state),
                                Arc::clone(&locale_ref),
                                Arc::clone(&terminating),
                            );
                        }
                    }
                    "quit" => {
                        log_shell("quitting Hi0 via tray");
                        terminating.store(true, Ordering::SeqCst);
                        hide_unload.cancel();
                        shutdown_hub(&hub_state);
                        *control_flow = ControlFlow::Exit;
                    }
                    _ => {}
                },
            },
            Event::LoopDestroyed => {
                terminating.store(true, Ordering::SeqCst);
                hide_unload.cancel();
                shutdown_hub(&hub_state);
            }
            _ => {}
        }
    });
}

#[cfg(test)]
mod tests {
    use super::{
        boot_html, classify_main_frame_navigation, is_trusted_ipc_sender_uri, should_label_hide,
        should_reclaim_existing_hub, should_show_window_on_launch, startup_error_html,
        HideUnloadScheduler, MainFrameNavPolicy, HIDE_UNLOAD_GRACE, NATIVE_BRIDGE_INIT_SCRIPT,
    };
    use crate::runtime::{
        build_hub_auth_url, build_terminate_stale_hub_ps_script, classify_hub_status_probe,
        generate_hub_session_token, parse_hub_status_probe, resolve_hub_session_token,
        validate_pending_update_handoff, HubProbeResult, HubStatusProbe,
    };

    #[test]
    fn default_launch_shows_window_and_supports_explicit_background_flags() {
        // Default launch opens the main window so users get immediate visual feedback
        assert!(should_show_window_on_launch(&["Hi0.exe".into()], None, None));
        assert!(should_show_window_on_launch(
            &["Hi0.exe".into(), "--show-window".into()],
            Some("0"),
            Some("1")
        ));
        assert!(should_show_window_on_launch(
            &["Hi0.exe".into()],
            Some("1"),
            Some("1")
        ));
        assert!(should_show_window_on_launch(
            &["Hi0.exe".into()],
            Some("TRUE"),
            None
        ));
        // Explicit silent/background flags opt back into tray-only startup
        assert!(!should_show_window_on_launch(
            &["Hi0.exe".into(), "--background".into()],
            None,
            None
        ));
        assert!(!should_show_window_on_launch(
            &["Hi0.exe".into(), "--hidden".into()],
            None,
            None
        ));
        assert!(!should_show_window_on_launch(
            &["Hi0.exe".into()],
            Some("0"),
            None
        ));
        assert!(!should_show_window_on_launch(
            &["Hi0.exe".into()],
            Some("false"),
            None
        ));
        assert!(!should_show_window_on_launch(
            &["Hi0.exe".into()],
            None,
            Some("1")
        ));

        // Ready + initialized -> stay quiet in tray
        let steady = r#"{"ok":true,"appVersion":"0.3.0","authRequired":true,"control":{"state":"AGENT_CONTROL"},"bootstrap":{"ready":true,"phase":"ready"}}"#;
        assert_eq!(
            parse_hub_status_probe(steady, "0.3.0", false),
            Some(HubStatusProbe {
                needs_onboarding: false,
                auth_required: true,
            })
        );
        // Transient checking phase after initialized -> stay quiet in tray
        let checking = r#"{"ok":true,"appVersion":"0.3.0","control":{"state":"AGENT_CONTROL"},"bootstrap":{"ready":false,"phase":"starting_vm"}}"#;
        assert_eq!(
            parse_hub_status_probe(checking, "0.3.0", false),
            Some(HubStatusProbe {
                needs_onboarding: false,
                auth_required: false,
            })
        );
        // First-run uninitialized (no space.json yet) -> auto-show onboarding window
        assert_eq!(
            parse_hub_status_probe(checking, "0.3.0", true),
            Some(HubStatusProbe {
                needs_onboarding: true,
                auth_required: false,
            })
        );
        // Missing WSL 2 / downloading / error -> auto-show onboarding window
        let need_wsl = r#"{"ok":true,"appVersion":"0.3.0","control":{"state":"AGENT_CONTROL"},"bootstrap":{"ready":false,"phase":"need_container_cli"}}"#;
        assert_eq!(
            parse_hub_status_probe(need_wsl, "0.3.0", false),
            Some(HubStatusProbe {
                needs_onboarding: true,
                auth_required: false,
            })
        );
        // Version mismatch -> reject stale Hub from previous version
        assert_eq!(parse_hub_status_probe(steady, "0.3.1", false), None);
        assert_eq!(
            classify_hub_status_probe(steady, "0.3.1", false),
            HubProbeResult::StaleVersion {
                found_version: Some("0.3.0".to_string())
            }
        );
        // Non-Hi0 JSON/HTML on port -> NotHi0 (distinct from StaleVersion)
        assert_eq!(
            classify_hub_status_probe(r#"{"status":"ok"}"#, "0.3.0", false),
            HubProbeResult::NotHi0
        );
        // Explicit spaceInitialized=false or idle+!ready triggers onboarding
        let uninit = r#"{"ok":true,"appVersion":"0.3.0","spaceInitialized":false,"control":{"state":"HUMAN_TAKEOVER"},"bootstrap":{"ready":false,"phase":"idle"}}"#;
        assert_eq!(
            classify_hub_status_probe(uninit, "0.3.0", false),
            HubProbeResult::Ready(HubStatusProbe {
                needs_onboarding: true,
                auth_required: false,
            })
        );
        let stale_script = build_terminate_stale_hub_ps_script(17700);
        assert!(stale_script.contains("17700"));
        assert!(stale_script.contains("wland-hub"));
    }

    #[test]
    fn enforces_hub_session_auth_token_generation_and_handoff() {
        let tok1 = generate_hub_session_token();
        let tok2 = generate_hub_session_token();
        assert_eq!(tok1.len(), 64);
        assert_eq!(tok2.len(), 64);
        assert_ne!(tok1, tok2);
        assert!(tok1.chars().all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase()));

        let (ext, from_env) = resolve_hub_session_token(Some("  deadbeef  "));
        assert_eq!(ext, "deadbeef");
        assert!(from_env);

        let (gen, from_env) = resolve_hub_session_token(Some("   "));
        assert_eq!(gen.len(), 64);
        assert!(!from_env);

        let url = build_hub_auth_url("127.0.0.1", 17700, &tok1);
        assert_eq!(url, format!("http://127.0.0.1:17700/?sessionToken={tok1}"));
        assert_eq!(
            classify_main_frame_navigation(&url, 17700, true),
            MainFrameNavPolicy::Allow
        );

        // Must reclaim an already-running Hub when it requires auth and we do not own the token
        assert!(should_reclaim_existing_hub(true, false, false));
        assert!(!should_reclaim_existing_hub(true, true, false));
        assert!(!should_reclaim_existing_hub(true, false, true));
        assert!(!should_reclaim_existing_hub(false, false, false));
    }

    #[test]
    fn implements_60s_hide_unload_grace_cancellation_and_minimized_toggle() {
        assert_eq!(HIDE_UNLOAD_GRACE.as_secs(), 60);
        let sched = HideUnloadScheduler::new();
        let g1 = sched.cancel();
        assert!(sched.should_execute(g1, false, true, true));
        // Reopening within grace cancels generation g1
        let g2 = sched.cancel();
        assert_ne!(g1, g2);
        assert!(!sched.should_execute(g1, false, true, true));
        assert!(!sched.should_execute(g2, true, false, true));
        assert!(sched.should_execute(g2, false, true, true));

        // Minimized window must show "Open" label rather than "Hide"
        assert!(should_label_hide(true, false));
        assert!(!should_label_hide(true, true));
        assert!(!should_label_hide(false, false));
    }

    #[test]
    fn allows_about_blank_unload_when_hub_loaded_while_keeping_ipc_blocked() {
        assert_eq!(
            classify_main_frame_navigation("about:blank", 18123, true),
            MainFrameNavPolicy::Allow
        );
        assert_eq!(
            classify_main_frame_navigation("ABOUT:BLANK", 18123, true),
            MainFrameNavPolicy::Allow
        );
        assert_eq!(
            classify_main_frame_navigation("data:text/html,<h1>x</h1>", 18123, true),
            MainFrameNavPolicy::Block
        );
        assert!(!is_trusted_ipc_sender_uri("about:blank", 18123, true));
    }

    #[test]
    fn validates_pending_windows_update_handoff_strictly() {
        let base = std::env::temp_dir().join(format!(
            "hi0-handoff-test-{}",
            std::process::id()
        ));
        let apply_dir = base.join("hi0-apply-abc123");
        let _ = std::fs::remove_dir_all(&base);
        std::fs::create_dir_all(&apply_dir).unwrap();
        let script_path = apply_dir.join("apply-update.ps1");
        std::fs::write(&script_path, "Write-Output 'ok'").unwrap();
        let other_path = apply_dir.join("evil.ps1");
        std::fs::write(&other_path, "Write-Output 'bad'").unwrap();

        let now_ms = 1_700_000_000_000u64;
        let valid_json = serde_json::json!({
            "scriptPath": script_path.to_string_lossy(),
            "shellPid": 4242u32,
            "createdAt": now_ms - 5_000
        })
        .to_string();
        assert!(validate_pending_update_handoff(&valid_json, 4242, &base, now_ms).is_some());
        // Wrong PID rejected
        assert!(validate_pending_update_handoff(&valid_json, 9999, &base, now_ms).is_none());
        // Stale timestamp rejected
        let stale_json = serde_json::json!({
            "scriptPath": script_path.to_string_lossy(),
            "shellPid": 4242u32,
            "createdAt": now_ms - 600_000
        })
        .to_string();
        assert!(validate_pending_update_handoff(&stale_json, 4242, &base, now_ms).is_none());
        // Unexpected filename rejected
        let bad_name_json = serde_json::json!({
            "scriptPath": other_path.to_string_lossy(),
            "shellPid": 4242u32,
            "createdAt": now_ms - 1_000
        })
        .to_string();
        assert!(validate_pending_update_handoff(&bad_name_json, 4242, &base, now_ms).is_none());

        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn enforces_webview2_ipc_origin_and_subframe_path_isolation() {
        assert!(is_trusted_ipc_sender_uri("about:blank", 17700, false));
        assert!(is_trusted_ipc_sender_uri("data:text/html;charset=utf-8,<html>", 17700, false));
        assert!(!is_trusted_ipc_sender_uri("about:blank", 17700, true));

        assert!(is_trusted_ipc_sender_uri("http://127.0.0.1:17700/", 17700, true));
        assert!(is_trusted_ipc_sender_uri("http://localhost:17700/design-system?x=1", 17700, true));
        assert!(is_trusted_ipc_sender_uri("http://hi0.localhost:17700/", 17700, true));
        assert!(!is_trusted_ipc_sender_uri("http://hi0.localhost:17700/api/status", 17700, true));
        assert!(!is_trusted_ipc_sender_uri("http://127.0.0.1:19999/", 17700, true));
        assert!(!is_trusted_ipc_sender_uri("https://evil.example/", 17700, true));
        assert!(!is_trusted_ipc_sender_uri(
            "http://127.0.0.1:17700/api/mcp-app-proxy/frame/tok/index.html",
            17700,
            true
        ));
        assert!(!is_trusted_ipc_sender_uri(
            "http://127.0.0.1:17700/api/space/preview/report.html",
            17700,
            true
        ));
        assert!(!is_trusted_ipc_sender_uri(
            "http://127.0.0.1:17700//api/mcp-app-proxy/frame/tok/index.html",
            17700,
            true
        ));
        assert!(!is_trusted_ipc_sender_uri(
            "http://127.0.0.1:17700/%61pi/mcp-app-proxy/frame/tok/index.html",
            17700,
            true
        ));
        assert!(!is_trusted_ipc_sender_uri(
            "http://127.0.0.1:17700/%2f%41PI/status",
            17700,
            true
        ));
        assert!(!is_trusted_ipc_sender_uri(
            "http://127.0.0.1:17700/api",
            17700,
            true
        ));
    }

    #[test]
    fn pins_main_frame_navigation_to_hub_origin() {
        assert_eq!(
            classify_main_frame_navigation("about:blank", 18123, false),
            MainFrameNavPolicy::Allow
        );
        assert_eq!(
            classify_main_frame_navigation("http://127.0.0.1:18123/", 18123, true),
            MainFrameNavPolicy::Allow
        );
        assert_eq!(
            classify_main_frame_navigation("http://hi0.localhost:18123/", 18123, true),
            MainFrameNavPolicy::Allow
        );
        assert_eq!(
            classify_main_frame_navigation(
                "http://hi0.localhost:18123/api/status",
                18123,
                true
            ),
            MainFrameNavPolicy::OpenExternal
        );
        assert_eq!(
            classify_main_frame_navigation(
                "http://127.0.0.1:18123/api/mcp-app-proxy/frame/tok/index.html",
                18123,
                true
            ),
            MainFrameNavPolicy::OpenExternal
        );
        assert_eq!(
            classify_main_frame_navigation(
                "http://127.0.0.1:18123//api/mcp-app-proxy/frame/tok/index.html",
                18123,
                true
            ),
            MainFrameNavPolicy::OpenExternal
        );
        assert_eq!(
            classify_main_frame_navigation(
                "http://127.0.0.1:18123/%61pi/status",
                18123,
                true
            ),
            MainFrameNavPolicy::OpenExternal
        );
        assert_eq!(
            classify_main_frame_navigation("https://example.com/docs", 18123, true),
            MainFrameNavPolicy::OpenExternal
        );
        assert_eq!(
            classify_main_frame_navigation("file:///C:/Windows/win.ini", 18123, true),
            MainFrameNavPolicy::Block
        );
    }

    #[test]
    fn boot_and_error_surfaces_use_cloud_abyss_tokens_and_frameless_controls() {
        let boot = boot_html("zh-Hans");
        assert!(boot.contains("#F9F9FA") && boot.contains("#05070A"));
        assert!(!boot.contains("#000000"));
        assert!(!boot.contains("backdrop-filter"));
        assert!(boot.contains("Hi0 Computer"));
        assert!(boot.contains("hi0-shell-topbar"));
        assert!(boot.contains("hi0-win-min"));
        assert!(boot.contains("hi0-win-close"));
        assert!(boot.contains("正在启动本地服务"));

        let err = startup_error_html("en", "Err", "Detail");
        assert!(err.contains("#F9F9FA") && err.contains("#0B0E13"));
        assert!(!err.contains("#F2F5F9") && !err.contains("#0F1A26"));
        assert!(err.contains("hi0-shell-topbar"));
        assert!(err.contains("hi0-win-min"));
        assert!(err.contains("hi0-win-close"));

        // Bridge parity assertions
        assert!(NATIVE_BRIDGE_INIT_SCRIPT.contains("platform: 'windows'"));
        assert!(NATIVE_BRIDGE_INIT_SCRIPT.contains("requestAttention:"));
        assert!(NATIVE_BRIDGE_INIT_SCRIPT.contains("minimizeWindow:"));
        assert!(NATIVE_BRIDGE_INIT_SCRIPT.contains("closeWindow:"));
    }
}
