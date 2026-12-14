#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod i18n;
mod installer_ops;
mod runtime;
mod win32;

use std::env;
use std::process::Child;
use std::sync::{
    atomic::{AtomicBool, Ordering},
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
    clear_pending_update_handoff, consume_pending_update_script, consume_show_window_once_marker,
    is_local_port_available, log_shell, open_logs_folder, open_url_in_browser,
    pick_free_local_port, probe_hub_status, probe_hub_status_detailed, resolve_runtime_paths,
    spawn_detached_update_script, spawn_hub_process, terminate_stale_hub_on_port,
    webview_data_dir, HubProbeResult,
};
#[cfg(windows)]
use crate::win32::{apply_window_chrome, set_window_dark_mode};
use crate::win32::{
    detect_system_locale, show_error_yes_no_dialog, JobObjectGuard, SingleInstanceGuard,
};

const WINDOW_TITLE: &str = "Hi0 Computer";
const SINGLE_INSTANCE_MUTEX: &str = "Local\\Hi0ComputerSingleInstanceMutex";
const WEBVIEW2_DOWNLOAD_URL: &str = "https://go.microsoft.com/fwlink/p/?LinkId=2124703";
const TRAY_ICON_PNG: &[u8] = include_bytes!("../resources/tray-icon.png");

#[derive(Debug)]
enum UserEvent {
    HubReady { url: String, needs_onboarding: bool },
    ShowStartupError { title: String, detail: String },
    ResolvePickFolder { id: String, path: Option<String> },
    Ipc(IpcMessage),
    TrayMenu(String),
    TrayClick,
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
    quitForUpdate: function() { post({ type: 'quitForUpdate' }); }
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
    for host in ["127.0.0.1", "localhost"] {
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

fn boot_html(locale: &str) -> String {
    format!(
        r#"<!doctype html>
<html lang="{locale}">
<head>
<meta charset="utf-8" />
<style>
  html, body {{ height: 100%; margin: 0; background: #F9F9FA; }}
  @media (prefers-color-scheme: dark) {{
    html, body {{ background: #05070A; }}
  }}
</style>
</head>
<body></body>
</html>"#
    )
}

fn escape_html(raw: &str) -> String {
    raw.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
}

fn startup_error_html(locale: &str, title: &str, detail: &str) -> String {
    let s = ShellStrings::for_locale(locale);
    let safe_title = escape_html(title);
    let safe_detail = escape_html(detail);
    format!(
        r#"<!doctype html>
<html lang="{locale}">
<head>
<meta charset="utf-8" />
<style>
  :root {{ color-scheme: light dark; }}
  html, body {{
    height: 100%; margin: 0; display: grid; place-items: center;
    font-family: "Segoe UI Variable", "Segoe UI", "Microsoft YaHei UI", sans-serif;
    background: #F9F9FA; color: #1C1F26;
  }}
  .card {{
    max-width: 440px; padding: 24px 28px; border-radius: 16px;
    background: #FFFFFF; border: 1px solid rgba(17,19,24,0.085);
    text-align: center; box-shadow: 0 3px 8px rgba(17,19,24,0.04), 0 22px 56px rgba(17,19,24,0.068);
  }}
  h1 {{ margin: 0 0 8px; font-size: 18px; font-weight: 600; color: #111318; }}
  .detail {{ margin: 0 0 20px; font-size: 13px; line-height: 1.55; color: #525866; word-break: break-word; }}
  button {{
    appearance: none; border: 0; border-radius: 8px;
    background: #1868C4; color: #FFFFFF; font-size: 13px; font-weight: 560;
    height: 36px; padding: 0 20px; cursor: pointer;
  }}
  button:hover {{ background: #1459AC; }}
  button:focus-visible {{ outline: 2px solid #1868C4; outline-offset: 2px; }}
  @media (prefers-color-scheme: dark) {{
    html, body {{ background: #05070A; color: #EAF0F7; }}
    .card {{ background: #0B0E13; border-color: rgba(196,226,248,0.08); box-shadow: inset 0 1px 0 rgba(196,226,248,0.14), 0 12px 34px rgba(0,0,0,0.84); }}
    h1 {{ color: #FFFFFF; }}
    .detail {{ color: #92A2B4; }}
    button {{ background: #2474DB; }}
    button:hover {{ background: #3888F0; }}
  }}
</style>
</head>
<body>
  <div class="card">
    <h1>{safe_title}</h1>
    <p class="detail">{safe_detail}</p>
    <button type="button" onclick="window.ipc && window.ipc.postMessage(JSON.stringify({{type:'retry'}}))">{}</button>
  </div>
</body>
</html>"#,
        s.retry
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

        let mut port = {
            let guard = hub_state.lock().unwrap();
            guard.port
        };

        match probe_hub_status_detailed(port) {
            HubProbeResult::Ready(probe) => {
                {
                    let mut guard = hub_state.lock().unwrap();
                    guard.loaded = true;
                }
                let url = format!("http://127.0.0.1:{port}");
                log_shell(&format!(
                    "hub ready url={url} needs_onboarding={}",
                    probe.needs_onboarding
                ));
                let _ = proxy.send_event(UserEvent::HubReady {
                    url,
                    needs_onboarding: probe.needs_onboarding,
                });
                return;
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

        if true {
            if !is_local_port_available(port) {
                if let Some(free) = pick_free_local_port() {
                    log_shell(&format!(
                        "port {port} occupied by non-Hi0 service; switching to {free}"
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
                match spawn_hub_process(&rt, port, &guard.job) {
                    Ok(child) => {
                        guard.child = Some(child);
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
                let url = format!("http://127.0.0.1:{port}");
                log_shell(&format!(
                    "hub ready url={url} needs_onboarding={}",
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

    let preferred_port: u16 = env::var("HI0_HUB_PORT")
        .ok()
        .and_then(|v| v.trim().parse::<u16>().ok())
        .unwrap_or(17700);

    let hub_state = Arc::new(Mutex::new(HubState {
        port: preferred_port,
        child: None,
        loaded: false,
        job: JobObjectGuard::new(),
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
                // Hide to system tray and release hidden WebView2 display stream (mirrors macOS app behavior)
                user_hid_window = true;
                window.set_visible(false);
                is_window_visible = false;
                if webview_loaded_hub {
                    webview_loaded_hub = false;
                    let _ = webview.load_url("about:blank");
                }
                let loc = *locale_ref.lock().unwrap();
                item_toggle.set_text(ShellStrings::for_locale(loc).open_space);
            }
            Event::WindowEvent {
                event: WindowEvent::Focused(true),
                ..
            } => {
                // Handles second-instance Win32 ShowWindow wake-ups when hidden in the tray
                if !is_window_visible {
                    user_hid_window = false;
                    is_window_visible = true;
                    let loc = *locale_ref.lock().unwrap();
                    item_toggle.set_text(ShellStrings::for_locale(loc).hide_window);
                }
                if !webview_loaded_hub {
                    if let Some(ref url) = hub_url {
                        webview_loaded_hub = true;
                        let _ = webview.load_url(url);
                    }
                }
            }
            Event::UserEvent(user_event) => match user_event {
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
                        webview_loaded_hub = true;
                        let _ = webview.load_url(&url);
                        if !is_window_visible {
                            window.set_minimized(false);
                            window.set_visible(true);
                            window.set_focus();
                            is_window_visible = true;
                            item_toggle.set_text(s.hide_window);
                        }
                    }
                }
                UserEvent::ShowStartupError { title, detail } => {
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
                    }
                    IpcMessage::Close => {
                        user_hid_window = true;
                        window.set_visible(false);
                        is_window_visible = false;
                        if webview_loaded_hub {
                            webview_loaded_hub = false;
                            let _ = webview.load_url("about:blank");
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
                            item_toggle.set_text(if is_window_visible {
                                s.hide_window
                            } else {
                                s.open_space
                            });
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
                    IpcMessage::Retry => {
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
                        if is_window_visible {
                            user_hid_window = true;
                            window.set_visible(false);
                            is_window_visible = false;
                            if webview_loaded_hub {
                                webview_loaded_hub = false;
                                let _ = webview.load_url("about:blank");
                            }
                        } else {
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
                        }
                        let s = ShellStrings::for_locale(loc);
                        item_toggle.set_text(if is_window_visible {
                            s.hide_window
                        } else {
                            s.open_space
                        });
                    }
                    "browser" => {
                        let port = hub_state.lock().unwrap().port;
                        open_url_in_browser(&format!("http://127.0.0.1:{port}"));
                    }
                    "logs" => {
                        open_logs_folder();
                    }
                    "reload" => {
                        let (loaded, port) = {
                            let g = hub_state.lock().unwrap();
                            (g.loaded, g.port)
                        };
                        if loaded {
                            let target = format!("http://127.0.0.1:{port}");
                            hub_url = Some(target.clone());
                            webview_loaded_hub = true;
                            let _ = webview.load_url(&target);
                        } else {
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
                        shutdown_hub(&hub_state);
                        *control_flow = ControlFlow::Exit;
                    }
                    _ => {}
                },
            },
            Event::LoopDestroyed => {
                terminating.store(true, Ordering::SeqCst);
                shutdown_hub(&hub_state);
            }
            _ => {}
        }
    });
}

#[cfg(test)]
mod tests {
    use super::{
        boot_html, classify_main_frame_navigation, is_trusted_ipc_sender_uri,
        should_show_window_on_launch, startup_error_html, MainFrameNavPolicy,
    };
    use crate::runtime::{
        build_terminate_stale_hub_ps_script, classify_hub_status_probe, parse_hub_status_probe,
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
        let steady = r#"{"ok":true,"appVersion":"0.3.0","control":{"state":"AGENT_CONTROL"},"bootstrap":{"ready":true,"phase":"ready"}}"#;
        assert_eq!(
            parse_hub_status_probe(steady, "0.3.0", false),
            Some(HubStatusProbe {
                needs_onboarding: false
            })
        );
        // Transient checking phase after initialized -> stay quiet in tray
        let checking = r#"{"ok":true,"appVersion":"0.3.0","control":{"state":"AGENT_CONTROL"},"bootstrap":{"ready":false,"phase":"starting_vm"}}"#;
        assert_eq!(
            parse_hub_status_probe(checking, "0.3.0", false),
            Some(HubStatusProbe {
                needs_onboarding: false
            })
        );
        // First-run uninitialized (no space.json yet) -> auto-show onboarding window
        assert_eq!(
            parse_hub_status_probe(checking, "0.3.0", true),
            Some(HubStatusProbe {
                needs_onboarding: true
            })
        );
        // Missing WSL 2 / downloading / error -> auto-show onboarding window
        let need_wsl = r#"{"ok":true,"appVersion":"0.3.0","control":{"state":"AGENT_CONTROL"},"bootstrap":{"ready":false,"phase":"need_container_cli"}}"#;
        assert_eq!(
            parse_hub_status_probe(need_wsl, "0.3.0", false),
            Some(HubStatusProbe {
                needs_onboarding: true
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
                needs_onboarding: true
            })
        );
        let stale_script = build_terminate_stale_hub_ps_script(17700);
        assert!(stale_script.contains("17700"));
        assert!(stale_script.contains("wland-hub"));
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
    fn boot_and_error_surfaces_use_cloud_and_abyss_tokens() {
        let boot = boot_html("zh-Hans");
        assert!(boot.contains("#F9F9FA") && boot.contains("#05070A"));
        assert!(!boot.contains("#000000"));

        let err = startup_error_html("en", "Err", "Detail");
        assert!(err.contains("#F9F9FA") && err.contains("#0B0E13"));
        assert!(!err.contains("#F2F5F9") && !err.contains("#0F1A26"));
    }
}
