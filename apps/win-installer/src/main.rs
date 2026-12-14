#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod i18n;
mod payload;
mod system_ops;
mod ui;

use std::env;
use std::path::{Path, PathBuf};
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
use wry::{WebContext, WebViewBuilder};

#[cfg(windows)]
use tao::platform::windows::WindowExtWindows;

use crate::i18n::InstallerStrings;
use crate::payload::{
    copy_stub_uninstaller, ensure_no_reparse_ancestors, extract_payload, read_payload_meta,
    safe_remove_dir_all_no_reparse,
};
use crate::system_ops::{
    cleanup_legacy_per_user_install, default_install_dir, detect_system_locale,
    launch_hi0_de_elevated, perform_uninstall_in_place, reboot_windows_now, run_sandbox_setup,
    show_yes_no_dialog, spawn_uninstall_worker, stop_running_hi0, webview_temp_dir,
    write_install_metadata_and_shortcuts,
};
use crate::ui::{build_installer_html, to_safe_inline_json};

const APP_VERSION: &str = env!("CARGO_PKG_VERSION");

#[derive(Debug, Deserialize)]
#[serde(tag = "type", rename_all = "camelCase")]
enum IpcMsg {
    Drag,
    Minimize,
    Close,
    Resize {
        height: f64,
    },
    PickFolder,
    Install {
        path: String,
        #[serde(rename = "desktopShortcut")]
        desktop_shortcut: bool,
    },
    Launch,
    RebootNow,
    Uninstall {
        #[serde(rename = "purgeCache")]
        purge_cache: bool,
    },
}

#[derive(Debug)]
enum UserEvent {
    Ipc(IpcMsg),
    Progress { percent: Option<u8>, stage: String },
    Mode { mode: String, message: Option<String> },
    PickedFolder(String),
}

fn is_silent_arg(args: &[String]) -> bool {
    args.iter()
        .any(|a| a.eq_ignore_ascii_case("/S") || a.eq_ignore_ascii_case("--silent"))
}

fn parse_custom_dir_arg(args: &[String]) -> Option<PathBuf> {
    for arg in args {
        if let Some(rest) = arg.strip_prefix("/D=").or_else(|| arg.strip_prefix("/d=")) {
            let trimmed = rest.trim().trim_matches('"');
            if !trimmed.is_empty() {
                return Some(PathBuf::from(trimmed));
            }
        }
    }
    None
}

fn is_uninstall_invocation(args: &[String]) -> bool {
    if args.iter().any(|a| a.eq_ignore_ascii_case("--uninstall")) {
        return true;
    }
    if let Ok(exe) = env::current_exe() {
        if let Some(name) = exe.file_name().and_then(|n| n.to_str()) {
            let lower = name.to_ascii_lowercase();
            if lower.starts_with("uninstall") {
                return true;
            }
        }
    }
    false
}

/// Strictly permit ONLY the local inline HTML document (`about:blank` or `data:text/html`)
/// as an IPC sender inside the elevated installer WebView2 instance.
fn is_trusted_installer_uri(uri: &str) -> bool {
    let trimmed = uri.trim();
    if trimmed.eq_ignore_ascii_case("about:blank") {
        return true;
    }
    let lower = trimmed.to_ascii_lowercase();
    lower.starts_with("data:text/html")
}

/// Permit ONLY the initial inline HTML document load; block all subsequent navigations
/// (including `data:text/html` drops or external/file URLs) inside the elevated WebView2.
fn is_allowed_installer_navigation(uri: &str, is_initial_load: bool) -> bool {
    is_initial_load && is_trusted_installer_uri(uri)
}

fn run_install_pipeline<F>(
    install_dir: &Path,
    desktop_shortcut: bool,
    skip_sandbox: bool,
    strings: &InstallerStrings,
    mut report: F,
) -> Result<bool, String>
where
    F: FnMut(Option<u8>, &str),
{
    ensure_no_reparse_ancestors(install_dir)
        .map_err(|e| format!("Install location is not safe: {e}"))?;

    let exe_path = env::current_exe().map_err(|e| e.to_string())?;
    let meta = read_payload_meta(&exe_path).map_err(|e| e.to_string())?;

    report(None, strings.stage_stopping);
    stop_running_hi0();
    cleanup_legacy_per_user_install();

    // Clear previous runtime dir safely (rejecting NTFS junctions/reparse points) before extracting
    let runtime_dir = install_dir.join("runtime");
    if runtime_dir.exists() {
        safe_remove_dir_all_no_reparse(&runtime_dir)
            .map_err(|e| format!("Failed to clean previous runtime: {e}"))?;
    }

    extract_payload(&exe_path, meta, install_dir, 5, 85, |pct| {
        report(Some(pct), strings.stage_files);
    })
    .map_err(|e| format!("Failed to extract files: {e}"))?;

    report(Some(90), strings.stage_shortcuts);
    let uninst_path = install_dir.join("Uninstall.exe");
    copy_stub_uninstaller(&exe_path, &uninst_path, meta.offset)
        .map_err(|e| format!("Failed to write uninstaller: {e}"))?;
    write_install_metadata_and_shortcuts(install_dir, APP_VERSION, desktop_shortcut)?;

    let mut needs_reboot = false;
    if !skip_sandbox {
        // Honest indeterminate stage while DISM/WSL runs in-process (never runs <install_dir>\Hi0.exe elevated)
        report(None, strings.stage_sandbox);
        let code = run_sandbox_setup();
        if code == 3010 {
            needs_reboot = true;
        }
    }
    report(Some(100), strings.stage_shortcuts);
    Ok(needs_reboot)
}

fn main() {
    let args: Vec<String> = env::args().collect();
    let locale = detect_system_locale();
    let strings = InstallerStrings::for_locale(&locale);

    // 1. Background self-deleting uninstall worker mode (staged in Administrators-only %SystemRoot%\Temp dir)
    if let Some(pos) = args.iter().position(|a| a == "--uninstall-worker") {
        let target_dir = args
            .get(pos + 1)
            .map(PathBuf::from)
            .unwrap_or_else(default_install_dir);
        let purge = args.iter().any(|a| a == "--purge");
        thread::sleep(Duration::from_millis(450));
        if let Err(err) = perform_uninstall_in_place(&target_dir, purge, true) {
            eprintln!("{err}");
            std::process::exit(1);
        }
        return;
    }

    let silent = is_silent_arg(&args);
    let uninstall_mode = is_uninstall_invocation(&args);
    let initial_dir = parse_custom_dir_arg(&args).unwrap_or_else(default_install_dir);

    // 2. Headless silent modes (/S) for CI E2E & enterprise scripted deployment
    if silent {
        if uninstall_mode {
            let purge = args.iter().any(|a| a == "--purge");
            let target_dir = env::current_exe()
                .ok()
                .and_then(|p| p.parent().map(|d| d.to_path_buf()))
                .filter(|d| d.join("Hi0.exe").is_file() || d.join("runtime").is_dir())
                .unwrap_or(initial_dir);
            if let Err(err) = spawn_uninstall_worker(&target_dir, purge, true) {
                eprintln!("{err}");
                std::process::exit(1);
            }
            return;
        }
        let relaunch = args.iter().any(|a| a.eq_ignore_ascii_case("--relaunch"));
        match run_install_pipeline(&initial_dir, true, true, &strings, |_, _| {}) {
            Ok(_) => {
                if relaunch {
                    launch_hi0_de_elevated(&initial_dir);
                }
                return;
            }
            Err(err) => {
                eprintln!("{err}");
                std::process::exit(1);
            }
        }
    }

    // 3. Frameless Cloud/Abyss GUI Installer / Uninstaller (Edge WebView2)
    let event_loop = EventLoopBuilder::<UserEvent>::with_user_event().build();
    let proxy: EventLoopProxy<UserEvent> = event_loop.create_proxy();

    let window_title = if uninstall_mode {
        strings.corner_uninstall
    } else {
        strings.corner_install
    };

    let window = WindowBuilder::new()
        .with_title(window_title)
        .with_inner_size(LogicalSize::new(440.0, 340.0))
        .with_decorations(false)
        .with_resizable(false)
        .build(&event_loop)
        .expect("failed to create installer window");

    if let Some(monitor) = window.primary_monitor() {
        let m_size = monitor.size();
        let w_size = window.outer_size();
        let x = ((m_size.width as i32) - (w_size.width as i32)).max(0) / 2;
        let y = ((m_size.height as i32) - (w_size.height as i32)).max(0) / 2;
        window.set_outer_position(PhysicalPosition::new(x, y));
    }

    #[cfg(windows)]
    {
        system_ops::apply_frameless_chrome(window.hwnd());
    }

    let initial_dir_str = initial_dir.to_string_lossy().to_string();
    let html = build_installer_html(
        &strings,
        APP_VERSION,
        &initial_dir_str,
        if uninstall_mode { "uninstall" } else { "ready" },
    );

    let wv_data_dir = match webview_temp_dir() {
        Ok(dir) => dir,
        Err(err) => {
            eprintln!("{err}");
            std::process::exit(1);
        }
    };

    let ipc_proxy = proxy.clone();
    let initial_nav_done = Arc::new(AtomicBool::new(false));
    let nav_flag = Arc::clone(&initial_nav_done);
    let mut web_context = WebContext::new(Some(wv_data_dir.clone()));
    let webview = match WebViewBuilder::with_web_context(&mut web_context)
        .with_html(html)
        .with_devtools(false)
        .with_new_window_req_handler(|_| false)
        .with_navigation_handler(move |uri| {
            let first = !nav_flag.swap(true, Ordering::SeqCst);
            is_allowed_installer_navigation(&uri, first)
        })
        .with_ipc_handler(move |req| {
            let sender_uri = req.uri().to_string();
            if !is_trusted_installer_uri(&sender_uri) {
                return;
            }
            if let Ok(msg) = serde_json::from_str::<IpcMsg>(req.body()) {
                let _ = ipc_proxy.send_event(UserEvent::Ipc(msg));
            }
        })
        .build(&window)
    {
        Ok(wv) => wv,
        Err(_) => {
            let _ = safe_remove_dir_all_no_reparse(&wv_data_dir);
            // Graceful fallback if WebView2 Runtime is missing on an older Windows 10 PC
            let prompt = if strings.locale.starts_with("zh") {
                format!(
                    "是否立即将 Hi0 Computer 安装到以下目录？\n{}",
                    initial_dir_str
                )
            } else {
                format!(
                    "Install Hi0 Computer to the following folder now?\n{}",
                    initial_dir_str
                )
            };
            if !uninstall_mode && show_yes_no_dialog(strings.corner_install, &prompt) {
                let _ = run_install_pipeline(&initial_dir, true, false, &strings, |_, _| {});
            }
            return;
        }
    };

    let active_install_dir = Arc::new(Mutex::new(initial_dir));
    let pending_uninstall_cleanup: Arc<Mutex<Option<(PathBuf, bool)>>> = Arc::new(Mutex::new(None));

    event_loop.run(move |event, _, control_flow| {
        *control_flow = ControlFlow::Wait;
        match event {
            Event::WindowEvent {
                event: WindowEvent::CloseRequested,
                ..
            } => {
                if let Some((dir, purge)) = pending_uninstall_cleanup.lock().unwrap().take() {
                    let _ = spawn_uninstall_worker(&dir, purge, true);
                }
                *control_flow = ControlFlow::Exit;
            }
            Event::LoopDestroyed => {
                let _ = safe_remove_dir_all_no_reparse(&wv_data_dir);
            }
            Event::UserEvent(UserEvent::Progress { percent, stage }) => {
                let pct_js = match percent {
                    Some(p) => p.to_string(),
                    None => "null".to_string(),
                };
                let stage_json = to_safe_inline_json(&stage, "\"\"");
                let _ = webview.evaluate_script(&format!(
                    "window.__hi0Installer && window.__hi0Installer.setProgress({pct_js}, {stage_json});"
                ));
            }
            Event::UserEvent(UserEvent::Mode { mode, message }) => {
                let mode_json = to_safe_inline_json(&mode, "\"ready\"");
                let msg_json = match message.as_deref() {
                    Some(m) => to_safe_inline_json(&m, "null"),
                    None => "null".to_string(),
                };
                let _ = webview.evaluate_script(&format!(
                    "window.__hi0Installer && window.__hi0Installer.setMode({mode_json}, {msg_json});"
                ));
            }
            Event::UserEvent(UserEvent::PickedFolder(dir)) => {
                let dir_json = to_safe_inline_json(&dir, "\"\"");
                let _ = webview.evaluate_script(&format!(
                    "window.__hi0Installer && window.__hi0Installer.setInstallPath({dir_json});"
                ));
            }
            Event::UserEvent(UserEvent::Ipc(msg)) => match msg {
                IpcMsg::Drag => {
                    let _ = window.drag_window();
                }
                IpcMsg::Minimize => {
                    window.set_minimized(true);
                }
                IpcMsg::Close => {
                    if let Some((dir, purge)) = pending_uninstall_cleanup.lock().unwrap().take() {
                        let _ = spawn_uninstall_worker(&dir, purge, true);
                    }
                    *control_flow = ControlFlow::Exit;
                }
                IpcMsg::Resize { height } => {
                    let clamped = height.clamp(320.0, 480.0);
                    window.set_inner_size(LogicalSize::new(440.0, clamped));
                }
                IpcMsg::PickFolder => {
                    let p = proxy.clone();
                    thread::spawn(move || {
                        if let Some(folder) = rfd::FileDialog::new().pick_folder() {
                            let target = if folder
                                .file_name()
                                .and_then(|n| n.to_str())
                                .map(|n| n.eq_ignore_ascii_case("Hi0"))
                                .unwrap_or(false)
                            {
                                folder
                            } else {
                                folder.join("Hi0")
                            };
                            let _ = p.send_event(UserEvent::PickedFolder(
                                target.to_string_lossy().to_string(),
                            ));
                        }
                    });
                }
                IpcMsg::Install {
                    path,
                    desktop_shortcut,
                } => {
                    let target = PathBuf::from(path);
                    *active_install_dir.lock().unwrap() = target.clone();
                    window.set_inner_size(LogicalSize::new(440.0, 340.0));
                    let p = proxy.clone();
                    let s = strings;
                    thread::spawn(move || {
                        match run_install_pipeline(&target, desktop_shortcut, false, &s, |percent, stage| {
                            let _ = p.send_event(UserEvent::Progress {
                                percent,
                                stage: stage.to_string(),
                            });
                        }) {
                            Ok(needs_reboot) => {
                                let _ = p.send_event(UserEvent::Mode {
                                    mode: if needs_reboot {
                                        "reboot".to_string()
                                    } else {
                                        "done".to_string()
                                    },
                                    message: None,
                                });
                            }
                            Err(err) => {
                                let _ = p.send_event(UserEvent::Mode {
                                    mode: "error".to_string(),
                                    message: Some(err),
                                });
                            }
                        }
                    });
                }
                IpcMsg::Launch => {
                    let dir = active_install_dir.lock().unwrap().clone();
                    launch_hi0_de_elevated(&dir);
                    *control_flow = ControlFlow::Exit;
                }
                IpcMsg::RebootNow => {
                    reboot_windows_now();
                    *control_flow = ControlFlow::Exit;
                }
                IpcMsg::Uninstall { purge_cache } => {
                    let target_dir = env::current_exe()
                        .ok()
                        .and_then(|p| p.parent().map(|d| d.to_path_buf()))
                        .filter(|d| d.join("Hi0.exe").is_file() || d.join("runtime").is_dir())
                        .unwrap_or_else(|| active_install_dir.lock().unwrap().clone());
                    let pending_ref = Arc::clone(&pending_uninstall_cleanup);
                    let p = proxy.clone();
                    thread::spawn(move || {
                        match perform_uninstall_in_place(&target_dir, purge_cache, false) {
                            Ok(()) => {
                                *pending_ref.lock().unwrap() = Some((target_dir, purge_cache));
                                let _ = p.send_event(UserEvent::Mode {
                                    mode: "uninstall_done".to_string(),
                                    message: None,
                                });
                            }
                            Err(err) => {
                                *pending_ref.lock().unwrap() = None;
                                let _ = p.send_event(UserEvent::Mode {
                                    mode: "uninstall_error".to_string(),
                                    message: Some(err),
                                });
                            }
                        }
                    });
                }
            },
            _ => {}
        }
    });
}

#[cfg(test)]
mod tests {
    use super::{is_allowed_installer_navigation, is_trusted_installer_uri};

    #[test]
    fn validates_elevated_installer_webview_origin_strictly() {
        assert!(is_trusted_installer_uri("about:blank"));
        assert!(is_trusted_installer_uri("ABOUT:BLANK"));
        assert!(is_trusted_installer_uri("data:text/html;charset=utf-8,<html>"));
        assert!(!is_trusted_installer_uri("http://127.0.0.1:17700/"));
        assert!(!is_trusted_installer_uri("https://evil.example/"));
        assert!(!is_trusted_installer_uri("file:///C:/Windows/win.ini"));
        assert!(!is_trusted_installer_uri("javascript:alert(1)"));
        assert!(!is_trusted_installer_uri("blob:null/1234"));

        assert!(is_allowed_installer_navigation("about:blank", true));
        assert!(is_allowed_installer_navigation("data:text/html,<html>", true));
        assert!(!is_allowed_installer_navigation("about:blank", false));
        assert!(!is_allowed_installer_navigation("data:text/html,<script>alert(1)</script>", false));
        assert!(!is_allowed_installer_navigation("https://evil.example/", true));
    }
}
