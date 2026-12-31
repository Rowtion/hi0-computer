#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod i18n;
mod runtime;
mod visibility;
mod win32;

use std::env;
use std::fs;
use std::path::PathBuf;
use std::process::Child;
use std::sync::{
    atomic::{AtomicBool, AtomicU64, Ordering},
    Arc, Mutex,
};
use std::thread;
use std::time::{Duration, Instant};

use serde::Deserialize;
use tao::dpi::{LogicalSize, PhysicalPosition, PhysicalSize};
use tao::event::{Event, WindowEvent};
use tao::event_loop::{ControlFlow, EventLoopBuilder, EventLoopProxy};
use tao::window::{Theme as WindowTheme, Window, WindowBuilder};
use tray_icon::menu::{Menu, MenuEvent, MenuItem, PredefinedMenuItem};
use tray_icon::{
    Icon as TrayIconImage, MouseButton, MouseButtonState, TrayIcon, TrayIconBuilder, TrayIconEvent,
};
use wry::{NewWindowResponse, WebContext, WebViewBuilder};

#[cfg(windows)]
use tao::platform::windows::WindowExtWindows;

use crate::i18n::ShellStrings;
use crate::runtime::{
    attach_hub_stdout_bridge, build_hub_auth_url, clear_pending_update_handoff,
    consume_pending_update_handoff, consume_show_window_once_marker, flush_shell_logs,
    is_local_port_available, load_persisted_theme_preference, log_shell, open_logs_folder,
    open_url_in_browser, pick_free_local_port, prepare_staged_updater_runner, probe_hub_status,
    probe_hub_status_detailed, probe_hub_status_with_timeout, resolve_hub_session_token,
    resolve_runtime_paths, save_theme_preference, spawn_detached_updater_runner, spawn_hub_process,
    terminate_stale_hub_on_port, webview_data_dir, HubListeningSignal, HubProbeResult,
    HubStatusProbe, ShellWakeCommand, ThemePreference, SHELL_LOG_FLUSH_TIMEOUT,
};
use crate::visibility::WebViewVisibilityTracker;
#[cfg(windows)]
use crate::win32::{
    apply_window_chrome, get_monitor_work_area, install_end_session_handler,
    request_window_attention, set_window_dark_mode, show_window_no_activate,
};
use crate::win32::{
    assign_child_to_job, detect_system_dark_mode, detect_system_locale, show_error_yes_no_dialog,
    EndSessionReason, JobObjectGuard, MonitorWorkArea, SingleInstanceGuard,
};

const WINDOW_TITLE: &str = "Hi0 Computer";
const DEFAULT_WINDOW_LOGICAL_WIDTH: f64 = 1360.0;
const DEFAULT_WINDOW_LOGICAL_HEIGHT: f64 = 880.0;
const MIN_WINDOW_LOGICAL_WIDTH: f64 = 960.0;
const MIN_WINDOW_LOGICAL_HEIGHT: f64 = 640.0;
const SINGLE_INSTANCE_MUTEX: &str = "Local\\Hi0ComputerSingleInstanceMutex";
const WEBVIEW2_DOWNLOAD_URL: &str = "https://go.microsoft.com/fwlink/p/?LinkId=2124703";
const TRAY_ICON_PNG: &[u8] = include_bytes!("../resources/tray-icon.png");
const HIDE_UNLOAD_GRACE: Duration = Duration::from_secs(60);
const BOOT_SPLASH_DELAY: Duration = Duration::from_millis(200);
const MAX_HUB_RESTART_ATTEMPTS: u32 = 3;
const HUB_MONITOR_POLL_INTERVAL: Duration = Duration::from_millis(250);
const HUB_LIVENESS_PROBE_INTERVAL: Duration = Duration::from_secs(10);
const HUB_LIVENESS_PROBE_TIMEOUT: Duration = Duration::from_secs(2);
const HUB_LIVENESS_FAILURE_THRESHOLD: u32 = 3;
const HUB_HEALTHY_UPTIME_RESET_THRESHOLD: Duration = Duration::from_secs(60);
const WEBVIEW_CRASH_WINDOW: Duration = Duration::from_secs(30);
const MAX_WEBVIEW_CRASH_RELOADS: usize = 3;

#[derive(Debug)]
enum UserEvent {
    HubReady {
        url: String,
        needs_onboarding: bool,
    },
    HubRestarting {
        attempt: u32,
    },
    #[cfg_attr(not(windows), allow(dead_code))]
    WebViewProcessFailed {
        kind_code: i32,
        is_fatal_browser: bool,
    },
    ShowStartupError {
        title: String,
        detail: String,
    },
    ResolvePickFolder {
        id: String,
        path: Option<String>,
    },
    UnloadHiddenWebView {
        generation: u64,
    },
    BootSplashTimeout,
    SingleInstanceWake,
    WakeWindow(ShellWakeCommand),
    Ipc(IpcMessage),
    TrayMenu(String),
    TrayClick,
    #[cfg_attr(not(windows), allow(dead_code))]
    EndSession(EndSessionReason),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct InitialWindowBounds {
    inner_size: PhysicalSize<u32>,
    min_inner_size: PhysicalSize<u32>,
    outer_position: PhysicalPosition<i32>,
}

/// Computes initial physical window size, minimum size, and centered outer position clamped
/// strictly inside the target monitor's usable work area (preserving negative or offset origins
/// on multi-monitor setups).
fn compute_initial_window_bounds(
    work_area: MonitorWorkArea,
    scale_factor: f64,
) -> InitialWindowBounds {
    let scale = if scale_factor.is_finite() && scale_factor > 0.0 {
        scale_factor
    } else {
        1.0
    };
    let max_width = work_area.width.max(1);
    let max_height = work_area.height.max(1);

    let desired_width = (DEFAULT_WINDOW_LOGICAL_WIDTH * scale).round().max(1.0) as u32;
    let desired_height = (DEFAULT_WINDOW_LOGICAL_HEIGHT * scale).round().max(1.0) as u32;
    let desired_min_width = (MIN_WINDOW_LOGICAL_WIDTH * scale).round().max(1.0) as u32;
    let desired_min_height = (MIN_WINDOW_LOGICAL_HEIGHT * scale).round().max(1.0) as u32;

    let width = desired_width.min(max_width);
    let height = desired_height.min(max_height);
    let min_width = desired_min_width.min(width);
    let min_height = desired_min_height.min(height);

    let x = work_area.x.saturating_add(((max_width - width) / 2) as i32);
    let y = work_area
        .y
        .saturating_add(((max_height - height) / 2) as i32);

    InitialWindowBounds {
        inner_size: PhysicalSize::new(width, height),
        min_inner_size: PhysicalSize::new(min_width, min_height),
        outer_position: PhysicalPosition::new(x, y),
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum HubCrashAction {
    Restart { attempt: u32, delay: Duration },
    ShowError,
}

/// Mirror `mac-shell` crash recovery: up to 3 automatic restarts with 0.8s / 1.6s / 2.4s backoff,
/// then surface the branded error screen if the Hub keeps failing.
fn plan_hub_crash_recovery(current_attempts: u32) -> HubCrashAction {
    if current_attempts < MAX_HUB_RESTART_ATTEMPTS {
        let next_attempt = current_attempts + 1;
        HubCrashAction::Restart {
            attempt: next_attempt,
            delay: Duration::from_millis((next_attempt as u64) * 800),
        }
    } else {
        HubCrashAction::ShowError
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum HubLivenessDecision {
    Healthy { should_reset_restart_attempts: bool },
    ProbeFailed { consecutive_failures: u32 },
    Hung,
}

/// Tracks post-startup `/api/health` liveness probes for a single Hub generation.
/// Resets the restart counter only after 60 seconds of sustained healthy probes, and marks the
/// Hub as hung after 3 consecutive probe failures.
#[derive(Debug)]
struct HubLivenessTracker {
    healthy_since: Option<Instant>,
    restart_attempts_reset: bool,
    consecutive_failures: u32,
    failure_threshold: u32,
    healthy_reset_duration: Duration,
}

impl HubLivenessTracker {
    fn new() -> Self {
        Self::with_thresholds(
            HUB_LIVENESS_FAILURE_THRESHOLD,
            HUB_HEALTHY_UPTIME_RESET_THRESHOLD,
        )
    }

    fn with_thresholds(failure_threshold: u32, healthy_reset_duration: Duration) -> Self {
        Self {
            healthy_since: None,
            restart_attempts_reset: false,
            consecutive_failures: 0,
            failure_threshold,
            healthy_reset_duration,
        }
    }

    fn mark_ready(&mut self, now: Instant) {
        if self.healthy_since.is_none() {
            self.healthy_since = Some(now);
        }
    }

    fn record_probe(&mut self, healthy: bool, now: Instant) -> HubLivenessDecision {
        if healthy {
            self.consecutive_failures = 0;
            let start = *self.healthy_since.get_or_insert(now);
            let should_reset = !self.restart_attempts_reset
                && now.saturating_duration_since(start) >= self.healthy_reset_duration;
            if should_reset {
                self.restart_attempts_reset = true;
            }
            return HubLivenessDecision::Healthy {
                should_reset_restart_attempts: should_reset,
            };
        }

        self.healthy_since = None;
        self.consecutive_failures = self.consecutive_failures.saturating_add(1);
        if self.consecutive_failures >= self.failure_threshold {
            HubLivenessDecision::Hung
        } else {
            HubLivenessDecision::ProbeFailed {
                consecutive_failures: self.consecutive_failures,
            }
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum WebViewFailureAction {
    InvalidateHidden,
    MarkUnloadedHidden,
    RebuildInProcess,
    ReloadInPlace,
    ShowErrorPage,
    ShowNativeErrorDialog,
}

fn plan_webview_failure_action(
    is_window_visible: bool,
    is_fatal_browser: bool,
    within_crash_budget: bool,
) -> WebViewFailureAction {
    if !is_window_visible {
        return if is_fatal_browser {
            WebViewFailureAction::InvalidateHidden
        } else {
            WebViewFailureAction::MarkUnloadedHidden
        };
    }
    if is_fatal_browser {
        if within_crash_budget {
            WebViewFailureAction::RebuildInProcess
        } else {
            WebViewFailureAction::ShowNativeErrorDialog
        }
    } else if within_crash_budget {
        WebViewFailureAction::ReloadInPlace
    } else {
        WebViewFailureAction::ShowErrorPage
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct ActiveErrorPage {
    title: String,
    detail: String,
    loaded: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum EnsureWebViewAction {
    NoOp,
    RebuildWithHubUrl(String),
    RebuildWithErrorPage { title: String, detail: String },
    RebuildWithBootHtml,
    LoadErrorPage { title: String, detail: String },
    LoadHubUrl(String),
    LoadBootHtml,
}

fn plan_ensure_webview_loaded(
    needs_rebuild: bool,
    webview_loaded_hub: bool,
    hub_url: Option<&str>,
    active_error_page: Option<&ActiveErrorPage>,
) -> EnsureWebViewAction {
    if needs_rebuild {
        if let Some(err) = active_error_page {
            EnsureWebViewAction::RebuildWithErrorPage {
                title: err.title.clone(),
                detail: err.detail.clone(),
            }
        } else if let Some(url) = hub_url {
            EnsureWebViewAction::RebuildWithHubUrl(url.to_string())
        } else {
            EnsureWebViewAction::RebuildWithBootHtml
        }
    } else if let Some(err) = active_error_page {
        if err.loaded {
            EnsureWebViewAction::NoOp
        } else {
            EnsureWebViewAction::LoadErrorPage {
                title: err.title.clone(),
                detail: err.detail.clone(),
            }
        }
    } else if webview_loaded_hub {
        EnsureWebViewAction::NoOp
    } else if let Some(url) = hub_url {
        EnsureWebViewAction::LoadHubUrl(url.to_string())
    } else {
        EnsureWebViewAction::LoadBootHtml
    }
}

fn should_handle_window_focus(is_window_visible: bool, webview_recovery_blocked: bool) -> bool {
    is_window_visible && !webview_recovery_blocked
}

fn should_auto_recover_webview_on_focus(
    is_window_visible: bool,
    webview_recovery_blocked: bool,
    boot_splash_pending: bool,
    webview_loaded_hub: bool,
    webview_present: bool,
    webview_invalidated: bool,
) -> bool {
    should_handle_window_focus(is_window_visible, webview_recovery_blocked)
        && !boot_splash_pending
        && (!webview_loaded_hub || !webview_present || webview_invalidated)
}

fn should_build_boot_splash_on_timeout(
    boot_splash_pending: bool,
    is_window_visible: bool,
    webview_present: bool,
    hub_url_present: bool,
    active_error_page_present: bool,
) -> bool {
    boot_splash_pending
        && is_window_visible
        && !webview_present
        && !hub_url_present
        && !active_error_page_present
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum HubReadyWebViewAction {
    BuildDirect,
    LoadUrl,
}

fn plan_hub_ready_webview_action(
    webview_present: bool,
    webview_invalidated: bool,
) -> HubReadyWebViewAction {
    if !webview_present || webview_invalidated {
        HubReadyWebViewAction::BuildDirect
    } else {
        HubReadyWebViewAction::LoadUrl
    }
}

fn should_reveal_window(webview_present: bool, webview_invalidated: bool) -> bool {
    webview_present && !webview_invalidated
}

fn reset_webview_recovery_for_explicit_retry(
    webview_recovery_blocked: &mut bool,
    crash_tracker: &mut WebViewCrashTracker,
    always_reset_crash_tracker: bool,
) {
    if always_reset_crash_tracker || *webview_recovery_blocked {
        crash_tracker.reset();
    }
    *webview_recovery_blocked = false;
}

/// Sliding-window crash loop guard for WebView2 `ProcessFailed` events: allows up to 3 automatic
/// reloads within 30 seconds before surfacing the branded error screen so crashes recover cleanly
/// without entering an infinite reload loop.
#[derive(Debug, Default)]
struct WebViewCrashTracker {
    recent_crashes: Vec<Instant>,
}

impl WebViewCrashTracker {
    fn new() -> Self {
        Self {
            recent_crashes: Vec::new(),
        }
    }

    fn reset(&mut self) {
        self.recent_crashes.clear();
    }

    fn record_and_should_reload(&mut self, now: Instant) -> bool {
        self.recent_crashes
            .retain(|ts| now.saturating_duration_since(*ts) <= WEBVIEW_CRASH_WINDOW);
        self.recent_crashes.push(now);
        self.recent_crashes.len() <= MAX_WEBVIEW_CRASH_RELOADS
    }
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
        self.generation
            .fetch_add(1, Ordering::SeqCst)
            .wrapping_add(1)
    }

    fn should_execute(
        &self,
        expected_gen: u64,
        is_window_visible: bool,
        user_hid: bool,
        webview_loaded: bool,
    ) -> bool {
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
                if terminating.load(Ordering::SeqCst)
                    || gen_ref.load(Ordering::SeqCst) != target_gen
                {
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

fn should_apply_shell_wake(
    cmd: &ShellWakeCommand,
    is_window_visible: bool,
    is_minimized: bool,
    user_hid_window: bool,
    dismissed_session_key: Option<&str>,
) -> bool {
    if !cmd.force {
        if is_window_visible && !is_minimized {
            return false;
        }
        if user_hid_window {
            if let Some(key) = cmd.session_key.as_deref() {
                if !key.is_empty() && dismissed_session_key == Some(key) {
                    return false;
                }
            }
        }
    }
    true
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
    if cli_args
        .iter()
        .any(|a| a == "--background" || a == "--hidden")
    {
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
    !matches!(
        env_start_hidden
            .map(|v| v.trim().to_ascii_lowercase())
            .as_deref(),
        Some("1" | "true")
    )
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
    #[serde(rename = "openLogsFolder")]
    OpenLogsFolder,
    #[serde(rename = "log")]
    Log { message: String },
}

impl IpcMessage {
    fn is_allowed_on_shell_surface(&self) -> bool {
        matches!(
            self,
            Self::Drag | Self::Zoom | Self::Minimize | Self::Close | Self::Retry | Self::Log { .. }
        )
    }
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
    secretStorageBackend: 'windows-dpapi',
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
    requestAttention: function() { post({ type: 'requestAttention' }); },
    openLogsFolder: function() { post({ type: 'openLogsFolder' }); }
  };
  var earlyResolvedTheme = null;
  function applyEarlyTheme() {
    if (
      document.documentElement &&
      (earlyResolvedTheme === 'light' || earlyResolvedTheme === 'dark')
    ) {
      document.documentElement.dataset.theme = earlyResolvedTheme;
      document.documentElement.dataset.hi0Theme = earlyResolvedTheme;
      document.documentElement.style.colorScheme = earlyResolvedTheme;
    }
  }
  try {
    var proto = window.location && window.location.protocol;
    if (proto === 'http:' || proto === 'https:') {
      var pref = 'system';
      try {
        var saved = window.localStorage.getItem('hi0.theme');
        if (saved === 'light' || saved === 'dark' || saved === 'system') {
          pref = saved;
        }
      } catch (_) {}
      var sysDark = Boolean(window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches);
      earlyResolvedTheme = pref === 'system' ? (sysDark ? 'dark' : 'light') : pref;
      applyEarlyTheme();
      post({ type: 'setTheme', theme: pref });
    }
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
    applyEarlyTheme();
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

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum NewWindowPolicy {
    OpenExternal,
    Block,
}

fn match_local_hub_path(uri: &str, hub_port: u16) -> Option<&str> {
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

fn is_trusted_hub_ipc_sender_uri(uri: &str, hub_port: u16) -> bool {
    let trimmed = uri.trim();
    if let Some(path) = match_local_hub_path(trimmed, hub_port) {
        return !is_untrusted_subframe_hub_path(path);
    }
    false
}

fn is_trusted_ipc_sender_uri(uri: &str, hub_port: u16, hub_displayed: bool) -> bool {
    if is_trusted_hub_ipc_sender_uri(uri, hub_port) {
        return true;
    }
    !hub_displayed && uri.trim().eq_ignore_ascii_case("about:blank")
}

fn is_allowed_ipc_request(uri: &str, hub_port: u16, hub_displayed: bool, msg: &IpcMessage) -> bool {
    if is_trusted_hub_ipc_sender_uri(uri, hub_port) {
        return true;
    }
    if !hub_displayed && uri.trim().eq_ignore_ascii_case("about:blank") {
        return msg.is_allowed_on_shell_surface();
    }
    false
}

fn classify_main_frame_navigation(
    uri: &str,
    hub_port: u16,
    hub_loaded: bool,
) -> MainFrameNavPolicy {
    let trimmed = uri.trim();
    if let Some(path) = match_local_hub_path(trimmed, hub_port) {
        if !is_untrusted_subframe_hub_path(path) {
            return MainFrameNavPolicy::Allow;
        }
        return MainFrameNavPolicy::Block;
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

/// Guard `window.open` / `target="_blank"` requests in WebView2: never spawn unmanaged popup
/// WebView2 windows; route safe `http(s)` links (excluding Hub `/api/*` paths) to the system
/// browser and block all non-HTTP(S) or sensitive Hub API targets.
fn classify_new_window_request(uri: &str, hub_port: u16) -> NewWindowPolicy {
    let trimmed = uri.trim();
    let lower = trimmed.to_ascii_lowercase();
    if !lower.starts_with("https://") && !lower.starts_with("http://") {
        return NewWindowPolicy::Block;
    }
    if let Some(path) = match_local_hub_path(trimmed, hub_port) {
        if is_untrusted_subframe_hub_path(path) {
            return NewWindowPolicy::Block;
        }
    }
    NewWindowPolicy::OpenExternal
}

#[cfg_attr(not(windows), allow(dead_code))]
fn is_trusted_media_permission_uri(uri: &str, hub_port: u16, hub_loaded: bool) -> bool {
    if !hub_loaded {
        return false;
    }
    let trimmed = uri.trim();
    if let Some(path) = match_local_hub_path(trimmed, hub_port) {
        return !is_untrusted_subframe_hub_path(path);
    }
    false
}

#[cfg(windows)]
fn attach_webview2_permission_handler(webview: &wry::WebView, hub_state: Arc<Mutex<HubState>>) {
    use webview2_com::{
        take_pwstr,
        Microsoft::Web::WebView2::Win32::{
            COREWEBVIEW2_PERMISSION_KIND_CLIPBOARD_READ, COREWEBVIEW2_PERMISSION_KIND_MICROPHONE,
            COREWEBVIEW2_PERMISSION_KIND_UNKNOWN_PERMISSION, COREWEBVIEW2_PERMISSION_STATE_ALLOW,
            COREWEBVIEW2_PERMISSION_STATE_DENY,
        },
        PermissionRequestedEventHandler,
    };
    use windows_core::PWSTR;
    use wry::WebViewExtWindows;

    let controller = webview.controller();
    let core = match unsafe { controller.CoreWebView2() } {
        Ok(c) => c,
        Err(err) => {
            log_shell(&format!(
                "failed to access CoreWebView2 for PermissionRequested handler: {err}"
            ));
            return;
        }
    };
    let mut token = 0i64;
    let handler = PermissionRequestedEventHandler::create(Box::new(move |_sender, args| {
        let Some(ref args) = args else {
            return Ok(());
        };
        let mut kind = COREWEBVIEW2_PERMISSION_KIND_UNKNOWN_PERMISSION;
        let _ = unsafe { args.PermissionKind(&mut kind) };
        let mut raw_uri = PWSTR::null();
        let uri = if unsafe { args.Uri(&mut raw_uri) }.is_ok() && !raw_uri.is_null() {
            take_pwstr(raw_uri)
        } else {
            String::new()
        };
        let (port, hub_displayed) = {
            let g = hub_state.lock().unwrap();
            (g.port, g.is_hub_displayed())
        };
        if kind == COREWEBVIEW2_PERMISSION_KIND_MICROPHONE {
            if is_trusted_media_permission_uri(&uri, port, hub_displayed) {
                log_shell("granted WebView2 microphone permission for trusted local Hub");
                let _ = unsafe { args.SetState(COREWEBVIEW2_PERMISSION_STATE_ALLOW) };
            } else {
                log_shell(&format!(
                    "blocked WebView2 microphone permission for untrusted uri={uri}"
                ));
                let _ = unsafe { args.SetState(COREWEBVIEW2_PERMISSION_STATE_DENY) };
            }
            return Ok(());
        }
        if kind == COREWEBVIEW2_PERMISSION_KIND_CLIPBOARD_READ
            || !is_trusted_media_permission_uri(&uri, port, hub_displayed)
        {
            log_shell(&format!(
                "blocked WebView2 permission kind={} for uri={uri}",
                kind.0
            ));
            let _ = unsafe { args.SetState(COREWEBVIEW2_PERMISSION_STATE_DENY) };
        }
        Ok(())
    }));
    if let Err(err) = unsafe { core.add_PermissionRequested(&handler, &mut token) } {
        log_shell(&format!(
            "failed to attach WebView2 PermissionRequested handler: {err}"
        ));
    }
}

#[cfg(not(windows))]
fn attach_webview2_permission_handler(_webview: &wry::WebView, _hub_state: Arc<Mutex<HubState>>) {}

#[cfg(windows)]
fn attach_webview2_crash_handler(
    webview: &wry::WebView,
    proxy: EventLoopProxy<UserEvent>,
    terminating: Arc<AtomicBool>,
) {
    use webview2_com::{
        Microsoft::Web::WebView2::Win32::{
            COREWEBVIEW2_PROCESS_FAILED_KIND_BROWSER_PROCESS_EXITED,
            COREWEBVIEW2_PROCESS_FAILED_KIND_RENDER_PROCESS_EXITED,
            COREWEBVIEW2_PROCESS_FAILED_KIND_RENDER_PROCESS_UNRESPONSIVE,
            COREWEBVIEW2_PROCESS_FAILED_KIND_UNKNOWN_PROCESS_EXITED,
        },
        ProcessFailedEventHandler,
    };
    use wry::WebViewExtWindows;

    let controller = webview.controller();
    let core = match unsafe { controller.CoreWebView2() } {
        Ok(c) => c,
        Err(err) => {
            log_shell(&format!(
                "failed to access CoreWebView2 for ProcessFailed handler: {err}"
            ));
            return;
        }
    };
    let mut token = 0i64;
    let handler = ProcessFailedEventHandler::create(Box::new(move |_sender, args| {
        if terminating.load(Ordering::SeqCst) {
            return Ok(());
        }
        let mut kind = COREWEBVIEW2_PROCESS_FAILED_KIND_UNKNOWN_PROCESS_EXITED;
        if let Some(ref args) = args {
            let _ = unsafe { args.ProcessFailedKind(&mut kind) };
        }
        let is_fatal_browser = kind == COREWEBVIEW2_PROCESS_FAILED_KIND_BROWSER_PROCESS_EXITED;
        let is_main_frame_renderer = kind == COREWEBVIEW2_PROCESS_FAILED_KIND_RENDER_PROCESS_EXITED
            || kind == COREWEBVIEW2_PROCESS_FAILED_KIND_RENDER_PROCESS_UNRESPONSIVE;
        log_shell(&format!(
            "WebView2 ProcessFailed kind={} fatal_browser={is_fatal_browser} main_frame_renderer={is_main_frame_renderer}",
            kind.0
        ));
        if is_fatal_browser || is_main_frame_renderer {
            let _ = proxy.send_event(UserEvent::WebViewProcessFailed {
                kind_code: kind.0,
                is_fatal_browser,
            });
        }
        Ok(())
    }));
    if let Err(err) = unsafe { core.add_ProcessFailed(&handler, &mut token) } {
        log_shell(&format!(
            "failed to register WebView2 ProcessFailed handler: {err}"
        ));
    }
}

#[cfg(not(windows))]
fn attach_webview2_crash_handler(
    _webview: &wry::WebView,
    _proxy: EventLoopProxy<UserEvent>,
    _terminating: Arc<AtomicBool>,
) {
}

#[cfg(windows)]
fn set_webview2_visible(webview: &Option<wry::WebView>, visible: bool) {
    use wry::WebViewExtWindows;

    let Some(wv) = webview.as_ref() else {
        return;
    };
    let controller = wv.controller();
    if let Err(err) = unsafe { controller.SetIsVisible(visible) } {
        log_shell(&format!(
            "failed to set WebView2 controller visibility={visible}: {err}"
        ));
    }
}

#[cfg(not(windows))]
fn set_webview2_visible(_webview: &Option<wry::WebView>, _visible: bool) {}

fn apply_webview2_visibility(webview: &Option<wry::WebView>, visible: Option<bool>) {
    if let Some(v) = visible {
        set_webview2_visible(webview, v);
    }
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

fn shell_page_html(
    locale: &str,
    is_dark: bool,
    s: &ShellStrings,
    user_select_none: bool,
    page_css: &str,
    body_html: &str,
) -> String {
    let safe_locale = escape_html(locale);
    let topbar = frameless_topbar_html(s);
    let theme_attr = if is_dark { "dark" } else { "light" };
    let initial_bg = if is_dark { "#05070A" } else { "#F9F9FA" };
    let user_select_rule = if user_select_none {
        "\n    user-select: none;"
    } else {
        ""
    };
    format!(
        r#"<!doctype html>
<html lang="{safe_locale}" data-theme="{theme_attr}" style="color-scheme:{theme_attr};background:{initial_bg};">
<head>
<meta charset="utf-8" />
<style>
  *, *::before, *::after {{ box-sizing: border-box; }}
  :root {{
    color-scheme: light;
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
    --spinner-track: #D8D8DF;
  }}
  :root[data-theme="dark"] {{
    color-scheme: dark;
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
    --accent-hover: #2474DB;
    --accent-focus: #58A0F8;
    --spinner-track: #222936;
  }}
  html, body {{
    height: 100%; margin: 0; display: grid; place-items: center;
    font-family: "Segoe UI Variable Text", "Segoe UI", "Microsoft YaHei UI", system-ui, sans-serif;
    background: var(--bg); color: var(--ink);{user_select_rule}
  }}
  {FRAMELESS_TOPBAR_CSS}
  {page_css}
</style>
</head>
<body>
  {topbar}
  {body_html}
  {FRAMELESS_TOPBAR_SCRIPT}
</body>
</html>"#
    )
}

fn boot_html(locale: &str, is_dark: bool) -> String {
    let s = ShellStrings::for_locale(locale);
    let starting = escape_html(s.boot_starting);
    let page_css = r#".boot {
    display: flex; flex-direction: column; align-items: center; gap: 14px;
    text-align: center;
  }
  .mark {
    width: 60px; height: 60px; border-radius: 16px;
    background: var(--card); border: 1px solid var(--border);
    box-shadow: inset 0 1px 0 var(--rim), 0 1px 3px rgba(17, 19, 24, 0.04);
    display: flex; align-items: center; justify-content: center;
    color: var(--ink-strong);
  }
  .title {
    margin: 0; font-size: 18px; font-weight: 600;
    letter-spacing: -0.01em; color: var(--ink-strong);
  }
  .status {
    display: inline-flex; align-items: center; gap: 8px;
    font-size: 13px; color: var(--sub);
  }
  .spinner {
    width: 14px; height: 14px; border-radius: 9999px;
    border: 2px solid var(--spinner-track);
    border-top-color: var(--accent);
    animation: hi0Spin 0.85s linear infinite;
  }
  @keyframes hi0Spin { to { transform: rotate(360deg); } }
  @media (prefers-reduced-motion: reduce) {
    .spinner { animation: none; border-color: var(--accent); opacity: 0.65; }
  }"#;
    let body_html = format!(
        r#"<main class="boot" role="status" aria-live="polite">
    <div class="mark">{HI0_MARK_SVG}</div>
    <h1 class="title">Hi0 Computer</h1>
    <div class="status">
      <span class="spinner" aria-hidden="true"></span>
      <span>{starting}</span>
    </div>
  </main>"#
    );
    shell_page_html(locale, is_dark, &s, true, page_css, &body_html)
}

fn escape_html(raw: &str) -> String {
    raw.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
}

fn startup_error_html(locale: &str, is_dark: bool, title: &str, detail: &str) -> String {
    let s = ShellStrings::for_locale(locale);
    let safe_title = escape_html(title);
    let safe_detail = escape_html(detail);
    let safe_retry = escape_html(s.retry);
    let page_css = r#".card {
    max-width: 440px; padding: 24px 28px; border-radius: 16px;
    background: var(--card); border: 1px solid var(--border);
    text-align: center;
    box-shadow: inset 0 1px 0 var(--rim), 0 3px 8px rgba(17, 19, 24, 0.04), 0 22px 56px rgba(17, 19, 24, 0.068);
  }
  :root[data-theme="dark"] .card {
    box-shadow: inset 0 1px 0 var(--rim), 0 12px 34px rgba(0, 0, 0, 0.84);
  }
  h1 { margin: 0 0 8px; font-size: 18px; font-weight: 600; color: var(--ink-strong); }
  .detail { margin: 0 0 20px; font-size: 13px; line-height: 1.55; color: var(--sub); word-break: break-word; }
  .retry-btn {
    appearance: none; border: 0; border-radius: 8px;
    background: var(--accent); color: #FFFFFF; font-size: 13px; font-weight: 560;
    height: 36px; padding: 0 20px; cursor: pointer;
  }
  .retry-btn:hover { background: var(--accent-hover); }
  .retry-btn:focus-visible { outline: 2px solid var(--accent-focus); outline-offset: 2px; }"#;
    let body_html = format!(
        r#"<div class="card">
    <h1>{safe_title}</h1>
    <p class="detail">{safe_detail}</p>
    <button type="button" class="retry-btn" onclick="window.ipc && window.ipc.postMessage(JSON.stringify({{type:'retry'}}))">{safe_retry}</button>
  </div>"#
    );
    shell_page_html(locale, is_dark, &s, false, page_css, &body_html)
}

fn load_tray_icon() -> TrayIconImage {
    if let Ok(img) = image::load_from_memory(TRAY_ICON_PNG) {
        let rgba = img.to_rgba8();
        let (w, h) = rgba.dimensions();
        if let Ok(icon) = TrayIconImage::from_rgba(rgba.into_raw(), w, h) {
            return icon;
        }
    }
    let fallback = [24u8, 104, 196, 255].repeat(16 * 16);
    TrayIconImage::from_rgba(fallback, 16, 16).expect("fallback tray icon")
}

struct HubState {
    port: u16,
    child: Option<Child>,
    loaded: bool,
    webview_showing_error: bool,
    job: Option<JobObjectGuard>,
    session_token: String,
    has_external_token: bool,
    shell_owns_hub: bool,
    restart_attempts: u32,
    hub_generation: u64,
    listening_signal: Arc<HubListeningSignal>,
}

impl HubState {
    fn is_hub_displayed(&self) -> bool {
        self.loaded && !self.webview_showing_error
    }
}

struct HubMonitorContext {
    proxy: EventLoopProxy<UserEvent>,
    hub_state: Arc<Mutex<HubState>>,
    bootstrap_lock: Arc<Mutex<()>>,
    spawn_lock: Arc<Mutex<()>>,
    locale_ref: Arc<Mutex<&'static str>>,
    terminating: Arc<AtomicBool>,
}

fn dispatch_hub_crash_recovery(
    ctx: &HubMonitorContext,
    expected_gen: u64,
    code_display: &str,
    action: HubCrashAction,
) {
    match action {
        HubCrashAction::Restart { attempt, delay } => {
            log_shell(&format!(
                "restarting hi0-hub attempt={attempt} in {:.1}s",
                delay.as_secs_f64()
            ));
            let _ = ctx.proxy.send_event(UserEvent::HubRestarting { attempt });

            let step = Duration::from_millis(100);
            let mut elapsed = Duration::ZERO;
            while elapsed < delay {
                if ctx.terminating.load(Ordering::SeqCst) {
                    return;
                }
                if ctx.hub_state.lock().unwrap().hub_generation != expected_gen {
                    return;
                }
                let wait = (delay - elapsed).min(step);
                thread::sleep(wait);
                elapsed += wait;
            }

            if ctx.terminating.load(Ordering::SeqCst)
                || ctx.hub_state.lock().unwrap().hub_generation != expected_gen
            {
                return;
            }

            kick_hub_bootstrap(
                ctx.proxy.clone(),
                Arc::clone(&ctx.hub_state),
                Arc::clone(&ctx.bootstrap_lock),
                Arc::clone(&ctx.spawn_lock),
                Arc::clone(&ctx.locale_ref),
                Arc::clone(&ctx.terminating),
            );
        }
        HubCrashAction::ShowError => {
            let loc = *ctx.locale_ref.lock().unwrap();
            let (title, detail) = if loc.starts_with("en") {
                (
                    "Hi0 Computer Service Stopped".to_string(),
                    format!(
                        "Local runtime exited (code {code_display}). Check %LOCALAPPDATA%\\Hi0\\logs\\hi0-hub.log and click Retry."
                    ),
                )
            } else {
                (
                    "Hi0 Computer 本地服务意外停止".to_string(),
                    format!(
                        "本地服务异常退出（退出码 {code_display}）。可查看 %LOCALAPPDATA%\\Hi0\\logs\\hi0-hub.log 并点击重试。"
                    ),
                )
            };
            let _ = ctx
                .proxy
                .send_event(UserEvent::ShowStartupError { title, detail });
        }
    }
}

fn spawn_hub_crash_monitor(
    expected_gen: u64,
    proxy: EventLoopProxy<UserEvent>,
    hub_state: Arc<Mutex<HubState>>,
    bootstrap_lock: Arc<Mutex<()>>,
    spawn_lock: Arc<Mutex<()>>,
    locale_ref: Arc<Mutex<&'static str>>,
    terminating: Arc<AtomicBool>,
) {
    let ctx = HubMonitorContext {
        proxy,
        hub_state,
        bootstrap_lock,
        spawn_lock,
        locale_ref,
        terminating,
    };
    thread::spawn(move || {
        let mut liveness = HubLivenessTracker::new();
        let mut next_probe_at: Option<Instant> = None;

        loop {
            thread::sleep(HUB_MONITOR_POLL_INTERVAL);
            if ctx.terminating.load(Ordering::SeqCst) {
                return;
            }

            let mut probe_port: Option<u16> = None;
            let exit_outcome: Option<(Option<i32>, HubCrashAction)> = {
                let mut guard = ctx.hub_state.lock().unwrap();
                if guard.hub_generation != expected_gen {
                    return;
                }
                let Some(ref mut ch) = guard.child else {
                    return;
                };
                match ch.try_wait() {
                    Ok(None) => {
                        if guard.loaded && guard.shell_owns_hub {
                            let now = Instant::now();
                            if next_probe_at.is_none() {
                                liveness.mark_ready(now);
                                next_probe_at = Some(now + HUB_LIVENESS_PROBE_INTERVAL);
                            } else if let Some(due) = next_probe_at {
                                if now >= due {
                                    probe_port = Some(guard.port);
                                }
                            }
                        }
                        None
                    }
                    Ok(Some(status)) => {
                        guard.child = None;
                        guard.shell_owns_hub = false;
                        guard.loaded = false;
                        if ctx.terminating.load(Ordering::SeqCst) {
                            return;
                        }
                        let action = plan_hub_crash_recovery(guard.restart_attempts);
                        if let HubCrashAction::Restart { attempt, .. } = action {
                            guard.restart_attempts = attempt;
                        }
                        Some((status.code(), action))
                    }
                    Err(err) => {
                        log_shell(&format!("hi0-hub monitor try_wait error: {err}"));
                        guard.child = None;
                        guard.shell_owns_hub = false;
                        guard.loaded = false;
                        if ctx.terminating.load(Ordering::SeqCst) {
                            return;
                        }
                        let action = plan_hub_crash_recovery(guard.restart_attempts);
                        if let HubCrashAction::Restart { attempt, .. } = action {
                            guard.restart_attempts = attempt;
                        }
                        Some((None, action))
                    }
                }
            };

            if let Some((exit_code, action)) = exit_outcome {
                let code_display = exit_code
                    .map(|c| c.to_string())
                    .unwrap_or_else(|| "unknown".to_string());
                log_shell(&format!(
                    "hi0-hub exited unexpectedly status={code_display}"
                ));
                dispatch_hub_crash_recovery(&ctx, expected_gen, &code_display, action);
                return;
            }

            if let Some(port) = probe_port {
                let probe_started = Instant::now();
                let healthy =
                    probe_hub_status_with_timeout(port, HUB_LIVENESS_PROBE_TIMEOUT).is_some();
                let now = Instant::now();
                next_probe_at = Some((probe_started + HUB_LIVENESS_PROBE_INTERVAL).max(now));

                if ctx.terminating.load(Ordering::SeqCst) {
                    return;
                }

                match liveness.record_probe(healthy, now) {
                    HubLivenessDecision::Healthy {
                        should_reset_restart_attempts,
                    } => {
                        if should_reset_restart_attempts {
                            let mut guard = ctx.hub_state.lock().unwrap();
                            if guard.hub_generation != expected_gen {
                                return;
                            }
                            if guard.restart_attempts > 0 {
                                guard.restart_attempts = 0;
                                log_shell("hi0-hub healthy for 60s; reset restart_attempts to 0");
                            }
                        }
                    }
                    HubLivenessDecision::ProbeFailed {
                        consecutive_failures,
                    } => {
                        log_shell(&format!(
                            "hi0-hub liveness probe failed ({consecutive_failures}/{HUB_LIVENESS_FAILURE_THRESHOLD}) on port {port}"
                        ));
                    }
                    HubLivenessDecision::Hung => {
                        let hung_outcome: Option<(Option<Child>, String, HubCrashAction)> = {
                            let mut guard = ctx.hub_state.lock().unwrap();
                            if guard.hub_generation != expected_gen || !guard.shell_owns_hub {
                                return;
                            }
                            if ctx.terminating.load(Ordering::SeqCst) {
                                return;
                            }
                            let Some(mut child) = guard.child.take() else {
                                return;
                            };
                            guard.shell_owns_hub = false;
                            guard.loaded = false;
                            let already_exited = child.try_wait().ok().flatten();
                            let action = plan_hub_crash_recovery(guard.restart_attempts);
                            if let HubCrashAction::Restart { attempt, .. } = action {
                                guard.restart_attempts = attempt;
                            }
                            if let Some(status) = already_exited {
                                let code_display = status
                                    .code()
                                    .map(|c| c.to_string())
                                    .unwrap_or_else(|| "unknown".to_string());
                                Some((None, code_display, action))
                            } else {
                                Some((Some(child), "unresponsive".to_string(), action))
                            }
                        };

                        if let Some((child_to_stop, code_display, action)) = hung_outcome {
                            if let Some(child) = child_to_stop {
                                log_shell(&format!(
                                    "hi0-hub unresponsive after {HUB_LIVENESS_FAILURE_THRESHOLD} consecutive liveness probe failures on port {port}; terminating hung child"
                                ));
                                stop_child_process(child);
                            } else {
                                log_shell(&format!(
                                    "hi0-hub exited unexpectedly status={code_display}"
                                ));
                            }
                            dispatch_hub_crash_recovery(&ctx, expected_gen, &code_display, action);
                        }
                        return;
                    }
                }
            }
        }
    });
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum HubSpawnTransition {
    ReusedRunning {
        generation: u64,
        port: u16,
        session_token: String,
    },
    Spawned {
        generation: u64,
        port: u16,
        session_token: String,
    },
    Aborted,
}

#[derive(Debug)]
enum HubSpawnError {
    RuntimeMissing,
    Io(std::io::Error),
}

fn select_available_hub_port(current_port: u16) -> u16 {
    if is_local_port_available(current_port) {
        return current_port;
    }
    if let Some(free) = pick_free_local_port() {
        log_shell(&format!(
            "port {current_port} occupied; switching to free local port {free}"
        ));
        return free;
    }
    current_port
}

fn stop_child_process(mut child: Child) {
    // Close stdin first to trigger graceful shutdown via HI0_PARENT_STDIN_WATCH=1
    drop(child.stdin.take());
    for _ in 0..20 {
        if let Ok(Some(_)) = child.try_wait() {
            return;
        }
        thread::sleep(Duration::from_millis(50));
    }
    let _ = child.kill();
    let _ = child.wait();
}

/// Stop and clear any running hub child process for an in-session restart (timeout, Retry, or
/// unloaded tray Reload) without dropping `guard.job`, so replacement hub processes remain bound
/// to the Windows Job Object.
///
/// When `expected_gen` is `Some(gen)`, the teardown only proceeds if `guard.hub_generation == gen`.
/// Returns `Some(new_gen)` if teardown executed, or `None` if superseded by a newer generation.
fn stop_hub_for_restart_if_generation(
    hub_state: &Arc<Mutex<HubState>>,
    expected_gen: Option<u64>,
) -> Option<u64> {
    let (child, prev_signal, next_gen) = {
        let mut guard = hub_state.lock().unwrap();
        if let Some(expected) = expected_gen {
            if guard.hub_generation != expected {
                return None;
            }
        }
        guard.hub_generation = guard.hub_generation.wrapping_add(1);
        guard.loaded = false;
        guard.shell_owns_hub = false;
        let prev_signal = std::mem::replace(
            &mut guard.listening_signal,
            Arc::new(HubListeningSignal::new()),
        );
        // Preserve `guard.job` during in-session restarts so replacement hub processes stay bound.
        (guard.child.take(), prev_signal, guard.hub_generation)
    };
    prev_signal.notify();
    if let Some(child) = child {
        stop_child_process(child);
    }
    Some(next_gen)
}

/// Serialize hub process creation via `spawn_lock` while keeping `hub_state` unlocked across
/// port probing, runtime discovery, subprocess creation, and stdout bridge setup so UI and
/// WebView2 readers never stall during startup or crash recovery.
///
/// Lock order across callers is strictly `bootstrap_lock` -> `spawn_lock` -> `hub_state`.
fn ensure_hub_child_started<F, O>(
    hub_state: &Arc<Mutex<HubState>>,
    spawn_lock: &Mutex<()>,
    terminating: &AtomicBool,
    expected_gen: Option<u64>,
    spawn_fn: F,
    on_stdout: O,
) -> Result<HubSpawnTransition, HubSpawnError>
where
    F: FnOnce(u16, &str) -> Result<Child, HubSpawnError>,
    O: FnOnce(std::process::ChildStdout),
{
    let spawn_guard = spawn_lock.lock().unwrap();

    // Phase 1: briefly lock `hub_state` to validate generation/termination, reuse an already
    // running child if present, and snapshot port/token/generation before releasing the lock.
    let (snapshot_gen, current_port, session_token) = {
        let mut guard = hub_state.lock().unwrap();
        if terminating.load(Ordering::SeqCst) {
            return Ok(HubSpawnTransition::Aborted);
        }
        if let Some(expected) = expected_gen {
            if guard.hub_generation != expected {
                return Ok(HubSpawnTransition::Aborted);
            }
        }

        if let Some(ref mut ch) = guard.child {
            if matches!(ch.try_wait(), Ok(None)) {
                return Ok(HubSpawnTransition::ReusedRunning {
                    generation: guard.hub_generation,
                    port: guard.port,
                    session_token: guard.session_token.clone(),
                });
            }
            guard.child = None;
            guard.shell_owns_hub = false;
        }

        (
            guard.hub_generation,
            guard.port,
            guard.session_token.clone(),
        )
    };

    // Phase 2: perform port probing, runtime discovery, and subprocess creation with `hub_state`
    // unlocked while `spawn_guard` prevents concurrent duplicate spawns.
    let port = select_available_hub_port(current_port);
    let mut child = spawn_fn(port, &session_token)?;

    // Phase 3: briefly re-acquire `hub_state` to re-verify termination/generation, bind the child
    // to `guard.job`, and commit the new process metadata.
    let commit_result = {
        let mut guard = hub_state.lock().unwrap();
        let superseded = terminating.load(Ordering::SeqCst)
            || guard.hub_generation != snapshot_gen
            || expected_gen.is_some_and(|expected| guard.hub_generation != expected);
        if superseded {
            Err(child)
        } else {
            let stdout = child.stdout.take();
            assign_child_to_job(&guard.job, &child);
            guard.port = port;
            guard.hub_generation = guard.hub_generation.wrapping_add(1);
            let generation = guard.hub_generation;
            guard.child = Some(child);
            guard.shell_owns_hub = true;
            Ok((generation, stdout))
        }
    };

    drop(spawn_guard);

    match commit_result {
        Ok((generation, stdout)) => {
            if let Some(stdout) = stdout {
                on_stdout(stdout);
            }
            Ok(HubSpawnTransition::Spawned {
                generation,
                port,
                session_token,
            })
        }
        Err(aborted_child) => {
            stop_child_process(aborted_child);
            Ok(HubSpawnTransition::Aborted)
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum PreSpawnHubAction {
    FastSpawn,
    ReuseReady(HubStatusProbe),
    ReclaimForeignAuth,
    ReclaimStaleVersion { found_version: Option<String> },
    OccupiedByOther,
}

fn decide_pre_spawn_hub_action<A, P>(
    port: u16,
    has_external_token: bool,
    shell_owns_hub: bool,
    is_port_available: A,
    probe_detailed: P,
) -> PreSpawnHubAction
where
    A: FnOnce(u16) -> bool,
    P: FnOnce(u16) -> HubProbeResult,
{
    if is_port_available(port) {
        return PreSpawnHubAction::FastSpawn;
    }
    match probe_detailed(port) {
        HubProbeResult::Ready(probe) => {
            if should_reclaim_existing_hub(probe.auth_required, has_external_token, shell_owns_hub)
            {
                PreSpawnHubAction::ReclaimForeignAuth
            } else {
                PreSpawnHubAction::ReuseReady(probe)
            }
        }
        HubProbeResult::StaleVersion { found_version } => {
            PreSpawnHubAction::ReclaimStaleVersion { found_version }
        }
        HubProbeResult::NotHi0 => PreSpawnHubAction::OccupiedByOther,
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum HubReadinessOutcome {
    Ready(HubStatusProbe),
    Cancelled,
    TimedOut,
}

#[allow(clippy::too_many_arguments)]
fn wait_for_hub_readiness<P>(
    port: u16,
    tracked_gen: Option<u64>,
    hub_state: &Arc<Mutex<HubState>>,
    terminating: &AtomicBool,
    listening_signal: &HubListeningSignal,
    max_attempts: usize,
    poll_interval: Duration,
    wait_for_signal_first: bool,
    mut probe_status: P,
) -> HubReadinessOutcome
where
    P: FnMut(u16) -> Option<HubStatusProbe>,
{
    for attempt in 0..max_attempts {
        if terminating.load(Ordering::SeqCst) {
            return HubReadinessOutcome::Cancelled;
        }
        if let Some(gen) = tracked_gen {
            let still_running = {
                let g = hub_state.lock().unwrap();
                g.hub_generation == gen && g.child.is_some()
            };
            if !still_running {
                // Crash monitor, manual retry, or shutdown took over this Hub lifecycle
                return HubReadinessOutcome::Cancelled;
            }
        }
        if wait_for_signal_first || attempt > 0 {
            listening_signal.wait_timeout(poll_interval);
            if terminating.load(Ordering::SeqCst) {
                return HubReadinessOutcome::Cancelled;
            }
            if let Some(gen) = tracked_gen {
                let still_running = {
                    let g = hub_state.lock().unwrap();
                    g.hub_generation == gen && g.child.is_some()
                };
                if !still_running {
                    return HubReadinessOutcome::Cancelled;
                }
            }
        }
        if let Some(probe) = probe_status(port) {
            return HubReadinessOutcome::Ready(probe);
        }
    }
    if terminating.load(Ordering::SeqCst) {
        HubReadinessOutcome::Cancelled
    } else {
        HubReadinessOutcome::TimedOut
    }
}

fn run_hub_bootstrap(
    proxy: EventLoopProxy<UserEvent>,
    hub_state: Arc<Mutex<HubState>>,
    bootstrap_lock: Arc<Mutex<()>>,
    spawn_lock: Arc<Mutex<()>>,
    locale_ref: Arc<Mutex<&'static str>>,
    terminating: Arc<AtomicBool>,
    force_restart_gen: Option<u64>,
) {
    let (tracked_gen, port, session_token, listening_signal, wait_for_signal_first) = {
        let _bootstrap_guard = bootstrap_lock.lock().unwrap();

        if terminating.load(Ordering::SeqCst) {
            return;
        }

        let expected_gen = if let Some(req_gen) = force_restart_gen {
            let Some(after_stop_gen) =
                stop_hub_for_restart_if_generation(&hub_state, Some(req_gen))
            else {
                return;
            };
            if terminating.load(Ordering::SeqCst)
                || hub_state.lock().unwrap().hub_generation != after_stop_gen
            {
                return;
            }
            Some(after_stop_gen)
        } else {
            None
        };

        let (mut port, session_token, has_external_token, shell_owns_hub, listening_signal) = {
            let guard = hub_state.lock().unwrap();
            if let Some(expected) = expected_gen {
                if guard.hub_generation != expected {
                    return;
                }
            }
            (
                guard.port,
                guard.session_token.clone(),
                guard.has_external_token,
                guard.shell_owns_hub,
                Arc::clone(&guard.listening_signal),
            )
        };

        match decide_pre_spawn_hub_action(
            port,
            has_external_token,
            shell_owns_hub,
            is_local_port_available,
            probe_hub_status_detailed,
        ) {
            PreSpawnHubAction::FastSpawn | PreSpawnHubAction::OccupiedByOther => {}
            PreSpawnHubAction::ReclaimForeignAuth => {
                log_shell(&format!(
                    "pre-existing Hi0 Hub on port {port} requires session auth not owned by this shell; reclaiming port"
                ));
                terminate_stale_hub_on_port(port);
            }
            PreSpawnHubAction::ReuseReady(probe) => {
                {
                    let mut guard = hub_state.lock().unwrap();
                    if let Some(expected) = expected_gen {
                        if guard.hub_generation != expected {
                            return;
                        }
                    }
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
            PreSpawnHubAction::ReclaimStaleVersion { found_version } => {
                log_shell(&format!(
                    "stale Hi0 Hub (version={}, expected={}) holds port {port}; terminating stale Hub to reclaim port",
                    found_version.as_deref().unwrap_or("unknown"),
                    env!("CARGO_PKG_VERSION")
                ));
                terminate_stale_hub_on_port(port);
            }
        }

        let next_port = select_available_hub_port(port);
        if next_port != port {
            port = next_port;
            let mut guard = hub_state.lock().unwrap();
            if let Some(expected) = expected_gen {
                if guard.hub_generation != expected {
                    return;
                }
            }
            guard.port = port;
        }

        let wake_proxy = proxy.clone();
        let stdout_signal = Arc::clone(&listening_signal);
        let transition = ensure_hub_child_started(
            &hub_state,
            &spawn_lock,
            &terminating,
            expected_gen,
            |spawn_port, token| {
                let Some(rt) = resolve_runtime_paths() else {
                    return Err(HubSpawnError::RuntimeMissing);
                };
                spawn_hub_process(&rt, spawn_port, token).map_err(HubSpawnError::Io)
            },
            move |stdout| {
                attach_hub_stdout_bridge(stdout, stdout_signal, move |cmd| {
                    let _ = wake_proxy.send_event(UserEvent::WakeWindow(cmd));
                });
            },
        );

        match transition {
            Ok(HubSpawnTransition::Spawned {
                generation,
                port,
                session_token,
            }) => {
                spawn_hub_crash_monitor(
                    generation,
                    proxy.clone(),
                    Arc::clone(&hub_state),
                    Arc::clone(&bootstrap_lock),
                    Arc::clone(&spawn_lock),
                    Arc::clone(&locale_ref),
                    Arc::clone(&terminating),
                );
                (
                    Some(generation),
                    port,
                    session_token,
                    listening_signal,
                    true,
                )
            }
            Ok(HubSpawnTransition::ReusedRunning {
                generation,
                port,
                session_token,
            }) => (
                Some(generation),
                port,
                session_token,
                listening_signal,
                false,
            ),
            Ok(HubSpawnTransition::Aborted) => return,
            Err(HubSpawnError::RuntimeMissing) => {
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
            }
            Err(HubSpawnError::Io(err)) => {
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
    };

    match wait_for_hub_readiness(
        port,
        tracked_gen,
        &hub_state,
        &terminating,
        &listening_signal,
        90,
        Duration::from_millis(150),
        wait_for_signal_first,
        probe_hub_status,
    ) {
        HubReadinessOutcome::Ready(probe) => {
            {
                let mut guard = hub_state.lock().unwrap();
                if let Some(gen) = tracked_gen {
                    if guard.hub_generation != gen {
                        return;
                    }
                }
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
        HubReadinessOutcome::Cancelled => return,
        HubReadinessOutcome::TimedOut => {}
    }

    if terminating.load(Ordering::SeqCst) {
        return;
    }

    if stop_hub_for_restart_if_generation(&hub_state, tracked_gen).is_none() {
        // Superseded by a newer Retry, Reload, crash recovery, or shutdown
        return;
    }

    log_shell("hub readiness timed out; terminated unresponsive hub child");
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
}

fn kick_hub_bootstrap(
    proxy: EventLoopProxy<UserEvent>,
    hub_state: Arc<Mutex<HubState>>,
    bootstrap_lock: Arc<Mutex<()>>,
    spawn_lock: Arc<Mutex<()>>,
    locale_ref: Arc<Mutex<&'static str>>,
    terminating: Arc<AtomicBool>,
) {
    thread::spawn(move || {
        run_hub_bootstrap(
            proxy,
            hub_state,
            bootstrap_lock,
            spawn_lock,
            locale_ref,
            terminating,
            None,
        );
    });
}

fn kick_hub_restart(
    request_gen: u64,
    proxy: EventLoopProxy<UserEvent>,
    hub_state: Arc<Mutex<HubState>>,
    bootstrap_lock: Arc<Mutex<()>>,
    spawn_lock: Arc<Mutex<()>>,
    locale_ref: Arc<Mutex<&'static str>>,
    terminating: Arc<AtomicBool>,
) {
    thread::spawn(move || {
        run_hub_bootstrap(
            proxy,
            hub_state,
            bootstrap_lock,
            spawn_lock,
            locale_ref,
            terminating,
            Some(request_gen),
        );
    });
}

fn shutdown_hub(hub_state: &Arc<Mutex<HubState>>) {
    let (child, prev_signal) = {
        let mut guard = hub_state.lock().unwrap();
        guard.hub_generation = guard.hub_generation.wrapping_add(1);
        guard.loaded = false;
        guard.shell_owns_hub = false;
        let prev_signal = std::mem::replace(
            &mut guard.listening_signal,
            Arc::new(HubListeningSignal::new()),
        );
        (guard.child.take(), prev_signal)
    };
    prev_signal.notify();
    if let Some(child) = child {
        stop_child_process(child);
    }
    // Dropping JobObjectGuard guarantees no descendant node processes survive
    hub_state.lock().unwrap().job = None;
}

/// Synchronously runs bounded Hub shutdown and shell log flushing for `WM_ENDSESSION`.
///
/// Atomically claims `terminating` so teardown runs at most once even if `WM_ENDSESSION` fires
/// multiple times, races with tray quit, or is followed by the queued `UserEvent::EndSession`.
fn run_end_session_teardown(
    reason: EndSessionReason,
    hub_state: &Arc<Mutex<HubState>>,
    terminating: &AtomicBool,
) -> bool {
    if terminating.swap(true, Ordering::SeqCst) {
        return false;
    }
    log_shell(&format!(
        "graceful shutdown via WM_ENDSESSION (close_app={}, logoff={}, critical={}, flags=0x{:x})",
        reason.close_app, reason.logoff, reason.critical, reason.raw_flags
    ));
    shutdown_hub(hub_state);
    flush_shell_logs(SHELL_LOG_FLUSH_TIMEOUT);
    true
}

fn is_valid_vault_account(account: &str) -> bool {
    !account.is_empty()
        && account.len() <= 128
        && !account.starts_with('.')
        && !account.contains("..")
        && account
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_' || b == b'.')
}

fn resolve_vault_blob_path(account: &str, data_dir_override: Option<&str>) -> Option<PathBuf> {
    if !is_valid_vault_account(account) {
        return None;
    }
    let base = if let Some(dir) = data_dir_override {
        let trimmed = dir.trim();
        if trimmed.is_empty() {
            runtime::app_data_dir()
        } else {
            PathBuf::from(trimmed)
        }
    } else {
        runtime::app_data_dir()
    };
    Some(base.join("vault").join(format!("{account}.dpapi")))
}

fn write_vault_blob_atomic(blob_path: &std::path::Path, data: &[u8]) -> std::io::Result<()> {
    use std::io::Write;
    use std::sync::atomic::AtomicU64;

    static TMP_COUNTER: AtomicU64 = AtomicU64::new(0);

    let parent = blob_path.parent().ok_or_else(|| {
        std::io::Error::new(
            std::io::ErrorKind::InvalidInput,
            "vault blob path has no parent directory",
        )
    })?;
    fs::create_dir_all(parent)?;

    let file_name = blob_path
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or("vault.dpapi");
    let pid = std::process::id();

    let (tmp_path, mut tmp_file) = loop {
        let seq = TMP_COUNTER.fetch_add(1, Ordering::Relaxed);
        let candidate = parent.join(format!(".{file_name}.{pid}.{seq}.tmp"));
        match fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&candidate)
        {
            Ok(file) => break (candidate, file),
            Err(err) if err.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(err) => return Err(err),
        }
    };

    if let Err(err) = tmp_file
        .write_all(data)
        .and_then(|()| tmp_file.flush())
        .and_then(|()| tmp_file.sync_all())
    {
        drop(tmp_file);
        let _ = fs::remove_file(&tmp_path);
        return Err(err);
    }
    drop(tmp_file);

    if let Err(err) = fs::rename(&tmp_path, blob_path) {
        let _ = fs::remove_file(&tmp_path);
        return Err(err);
    }
    Ok(())
}

fn handle_vault_get<F>(blob_path: &std::path::Path, unprotect: F) -> (i32, Option<Vec<u8>>)
where
    F: FnOnce(&[u8]) -> Result<Vec<u8>, String>,
{
    let ciphertext = match fs::read(blob_path) {
        Ok(bytes) => bytes,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return (2, None),
        Err(_) => return (1, None),
    };
    match unprotect(&ciphertext) {
        Ok(plaintext) => (0, Some(plaintext)),
        Err(_) => (1, None),
    }
}

fn handle_vault_set<F>(blob_path: &std::path::Path, raw_secret: &str, protect: F) -> i32
where
    F: FnOnce(&[u8]) -> Result<Vec<u8>, String>,
{
    let secret = raw_secret.trim();
    if secret.is_empty() {
        return 1;
    }
    let Ok(protected) = protect(secret.as_bytes()) else {
        return 1;
    };
    if write_vault_blob_atomic(blob_path, &protected).is_err() {
        return 1;
    }
    0
}

const BASE64_ALPHABET: &[u8; 64] =
    b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

fn base64_encode(input: &[u8]) -> String {
    if input.is_empty() {
        return String::new();
    }
    let mut out = String::with_capacity(input.len().div_ceil(3) * 4);
    for chunk in input.chunks(3) {
        let b0 = chunk[0] as u32;
        let b1 = if chunk.len() > 1 { chunk[1] as u32 } else { 0 };
        let b2 = if chunk.len() > 2 { chunk[2] as u32 } else { 0 };
        let n = (b0 << 16) | (b1 << 8) | b2;
        out.push(BASE64_ALPHABET[((n >> 18) & 0x3f) as usize] as char);
        out.push(BASE64_ALPHABET[((n >> 12) & 0x3f) as usize] as char);
        if chunk.len() > 1 {
            out.push(BASE64_ALPHABET[((n >> 6) & 0x3f) as usize] as char);
        } else {
            out.push('=');
        }
        if chunk.len() > 2 {
            out.push(BASE64_ALPHABET[(n & 0x3f) as usize] as char);
        } else {
            out.push('=');
        }
    }
    out
}

fn decode_base64_char(b: u8) -> Option<u8> {
    match b {
        b'A'..=b'Z' => Some(b - b'A'),
        b'a'..=b'z' => Some(b - b'a' + 26),
        b'0'..=b'9' => Some(b - b'0' + 52),
        b'+' => Some(62),
        b'/' => Some(63),
        _ => None,
    }
}

fn base64_decode(raw: &str) -> Result<Vec<u8>, &'static str> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Ok(Vec::new());
    }
    let bytes = trimmed.as_bytes();
    if bytes.len() % 4 != 0 {
        return Err("invalid base64 length");
    }
    let mut out = Vec::with_capacity((bytes.len() / 4) * 3);
    let total_chunks = bytes.len() / 4;
    for (chunk_idx, chunk) in bytes.as_chunks::<4>().0.iter().enumerate() {
        let is_last = chunk_idx + 1 == total_chunks;
        let v0 = decode_base64_char(chunk[0]).ok_or("invalid base64 character")?;
        let v1 = decode_base64_char(chunk[1]).ok_or("invalid base64 character")?;
        let pad2 = chunk[2] == b'=';
        let pad3 = chunk[3] == b'=';
        if (pad2 || pad3) && !is_last {
            return Err("unexpected base64 padding");
        }
        if pad2 && !pad3 {
            return Err("malformed base64 padding");
        }
        let v2 = if pad2 {
            0
        } else {
            decode_base64_char(chunk[2]).ok_or("invalid base64 character")?
        };
        let v3 = if pad3 {
            0
        } else {
            decode_base64_char(chunk[3]).ok_or("invalid base64 character")?
        };

        if pad2 && (v1 & 0x0f) != 0 {
            return Err("non-canonical base64 trailing bits");
        }
        if !pad2 && pad3 && (v2 & 0x03) != 0 {
            return Err("non-canonical base64 trailing bits");
        }

        out.push((v0 << 2) | (v1 >> 4));
        if !pad2 {
            out.push((v1 << 4) | (v2 >> 2));
        }
        if !pad3 {
            out.push((v2 << 6) | v3);
        }
    }
    Ok(out)
}

fn handle_vault_dpapi_transform<F>(raw_b64: &str, transform: F) -> (i32, Option<String>)
where
    F: FnOnce(&[u8]) -> Result<Vec<u8>, String>,
{
    let Ok(input) = base64_decode(raw_b64) else {
        return (1, None);
    };
    if input.is_empty() {
        return (1, None);
    }
    let Ok(output) = transform(&input) else {
        return (1, None);
    };
    if output.is_empty() {
        return (1, None);
    }
    (0, Some(base64_encode(&output)))
}

/// Handles `--hi0-vault get|set|delete <account> [--data-dir <dir>]` and stateless
/// `--hi0-vault protect|unprotect [--stdin]` invoked by `wland-hub`.
/// Secrets are read strictly from stdin and protected via Windows DPAPI (`CryptProtectData` / `CryptUnprotectData`).
fn try_handle_vault_cli(cli_args: &[String]) -> Option<i32> {
    if cli_args.len() < 3 || cli_args[1] != "--hi0-vault" {
        return None;
    }
    let action = cli_args[2].as_str();

    if action == "protect" || action == "unprotect" {
        use std::io::{Read, Write};
        let mut raw = String::new();
        if std::io::stdin().read_to_string(&mut raw).is_err() {
            return Some(1);
        }
        let (code, encoded) = if action == "protect" {
            handle_vault_dpapi_transform(&raw, win32::dpapi_protect)
        } else {
            handle_vault_dpapi_transform(&raw, win32::dpapi_unprotect)
        };
        if let Some(out_b64) = encoded {
            let mut stdout = std::io::stdout();
            if stdout.write_all(out_b64.as_bytes()).is_err() || stdout.flush().is_err() {
                return Some(1);
            }
        }
        return Some(code);
    }

    if cli_args.len() < 4 {
        return Some(1);
    }
    let account = cli_args[3].as_str();
    let mut data_dir_override: Option<&str> = None;
    let mut idx = 4;
    while idx + 1 < cli_args.len() {
        if cli_args[idx] == "--data-dir" {
            data_dir_override = Some(cli_args[idx + 1].as_str());
            idx += 2;
        } else {
            idx += 1;
        }
    }
    let Some(blob_path) = resolve_vault_blob_path(account, data_dir_override) else {
        return Some(1);
    };

    match action {
        "get" => {
            let (code, plaintext) = handle_vault_get(&blob_path, win32::dpapi_unprotect);
            if let Some(bytes) = plaintext {
                use std::io::Write;
                let mut stdout = std::io::stdout();
                if stdout.write_all(&bytes).is_err() || stdout.flush().is_err() {
                    return Some(1);
                }
            }
            Some(code)
        }
        "set" => {
            use std::io::Read;
            let mut raw = String::new();
            if std::io::stdin().read_to_string(&mut raw).is_err() {
                return Some(1);
            }
            Some(handle_vault_set(&blob_path, &raw, win32::dpapi_protect))
        }
        "delete" => match fs::remove_file(&blob_path) {
            Ok(()) => Some(0),
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => Some(0),
            Err(_) => Some(1),
        },
        _ => Some(1),
    }
}

fn apply_native_theme(window: &Window, webview: &wry::WebView, is_dark: bool) {
    #[cfg(windows)]
    {
        set_window_dark_mode(window.hwnd(), is_dark);
    }
    #[cfg(not(windows))]
    {
        let _ = window;
    }
    let _ = webview.set_background_color(ThemePreference::webview_background_rgba(is_dark));
}

struct WebViewFactory {
    web_context: WebContext,
    proxy: EventLoopProxy<UserEvent>,
    hub_state: Arc<Mutex<HubState>>,
    terminating: Arc<AtomicBool>,
}

impl WebViewFactory {
    fn new(
        proxy: EventLoopProxy<UserEvent>,
        hub_state: Arc<Mutex<HubState>>,
        terminating: Arc<AtomicBool>,
    ) -> Self {
        Self {
            web_context: WebContext::new(Some(webview_data_dir())),
            proxy,
            hub_state,
            terminating,
        }
    }

    fn build(
        &mut self,
        window: &Window,
        is_dark: bool,
        initial_html: Option<&str>,
        initial_url: Option<&str>,
    ) -> Result<wry::WebView, wry::Error> {
        let ipc_proxy = self.proxy.clone();
        let ipc_hub_state = Arc::clone(&self.hub_state);
        let nav_hub_state = Arc::clone(&self.hub_state);
        let popup_hub_state = Arc::clone(&self.hub_state);

        let mut builder = WebViewBuilder::new_with_web_context(&mut self.web_context)
            .with_autoplay(true)
            .with_background_color(ThemePreference::webview_background_rgba(is_dark))
            .with_initialization_script_for_main_only(NATIVE_BRIDGE_INIT_SCRIPT, true)
            .with_devtools(cfg!(debug_assertions))
            .with_navigation_handler(move |uri: String| {
                let policy = {
                    let mut g = nav_hub_state.lock().unwrap();
                    let port = g.port;
                    let hub_displayed = g.is_hub_displayed();
                    let policy = classify_main_frame_navigation(&uri, port, hub_displayed);
                    if policy == MainFrameNavPolicy::Allow
                        && is_trusted_hub_ipc_sender_uri(&uri, port)
                    {
                        g.webview_showing_error = false;
                    }
                    policy
                };
                match policy {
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
            .with_new_window_req_handler(move |uri: String, _features| {
                let port = popup_hub_state.lock().unwrap().port;
                match classify_new_window_request(&uri, port) {
                    NewWindowPolicy::OpenExternal => {
                        open_url_in_browser(&uri);
                    }
                    NewWindowPolicy::Block => {
                        log_shell(&format!("blocked untrusted popup window request: {uri}"));
                    }
                }
                NewWindowResponse::Deny
            })
            .with_ipc_handler(move |req| {
                let (port, hub_displayed) = {
                    let g = ipc_hub_state.lock().unwrap();
                    (g.port, g.is_hub_displayed())
                };
                let sender_uri = req.uri().to_string();
                if !is_trusted_ipc_sender_uri(&sender_uri, port, hub_displayed) {
                    log_shell(&format!("blocked untrusted IPC sender: {sender_uri}"));
                    return;
                }
                let body = req.body();
                if let Ok(msg) = serde_json::from_str::<IpcMessage>(body) {
                    if !is_allowed_ipc_request(&sender_uri, port, hub_displayed, &msg) {
                        log_shell(&format!(
                            "blocked privileged IPC message from non-Hub surface: {sender_uri}"
                        ));
                        return;
                    }
                    let _ = ipc_proxy.send_event(UserEvent::Ipc(msg));
                }
            });

        if let Some(url) = initial_url {
            builder = builder.with_url(url);
        } else if let Some(html) = initial_html {
            builder = builder.with_html(html);
        }

        let webview = builder.build(window)?;
        attach_webview2_crash_handler(&webview, self.proxy.clone(), Arc::clone(&self.terminating));
        attach_webview2_permission_handler(&webview, Arc::clone(&self.hub_state));
        Ok(webview)
    }
}

fn show_webview2_error_dialog(locale: &str, detail: &str) {
    let (title, msg) = if locale.starts_with("zh") {
        (
            "Hi0 Computer 需要 Microsoft Edge WebView2",
            format!(
                "未能初始化或恢复 Microsoft Edge WebView2 运行时：\n{detail}\n\n是否立即打开微软官方页面下载安装或修复 WebView2？"
            ),
        )
    } else {
        (
            "Hi0 Computer Requires Microsoft Edge WebView2",
            format!(
                "Failed to initialize or recover Microsoft Edge WebView2 Runtime:\n{detail}\n\nOpen Microsoft's official WebView2 download page now?"
            ),
        )
    };
    if show_error_yes_no_dialog(title, &msg) {
        open_url_in_browser(WEBVIEW2_DOWNLOAD_URL);
    }
}

fn main() {
    let cli_args: Vec<String> = env::args().collect();

    if let Some(code) = try_handle_vault_cli(&cli_args) {
        std::process::exit(code);
    }

    let requested_show_window = should_show_window_on_launch(
        &cli_args,
        env::var("HI0_SHOW_WINDOW").ok().as_deref(),
        env::var("HI0_START_HIDDEN").ok().as_deref(),
    );

    let mut single_instance =
        match SingleInstanceGuard::acquire(SINGLE_INSTANCE_MUTEX, requested_show_window) {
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
        .unwrap_or(1108);

    let (session_token, has_external_token) =
        resolve_hub_session_token(env::var("HI0_HUB_SESSION_TOKEN").ok().as_deref());

    let hub_state = Arc::new(Mutex::new(HubState {
        port: preferred_port,
        child: None,
        loaded: false,
        webview_showing_error: false,
        job: JobObjectGuard::new(),
        session_token,
        has_external_token,
        shell_owns_hub: false,
        restart_attempts: 0,
        hub_generation: 0,
        listening_signal: Arc::new(HubListeningSignal::new()),
    }));
    let bootstrap_lock = Arc::new(Mutex::new(()));
    let spawn_lock = Arc::new(Mutex::new(()));

    let event_loop = EventLoopBuilder::<UserEvent>::with_user_event().build();
    let proxy = event_loop.create_proxy();

    // Start the single-instance IPC wake listener immediately after mutex acquisition so early
    // second-instance launches before WindowBuilder::build finishes are queued and delivered.
    let wake_proxy = proxy.clone();
    single_instance.start_wake_listener(Arc::clone(&terminating), move || {
        let _ = wake_proxy.send_event(UserEvent::SingleInstanceWake);
    });

    // Overlap local Hub bootstrap with native window, WebView2, and system tray initialization.
    // EventLoopProxy safely queues early HubReady/ShowStartupError events until event_loop.run.
    kick_hub_bootstrap(
        proxy.clone(),
        Arc::clone(&hub_state),
        Arc::clone(&bootstrap_lock),
        Arc::clone(&spawn_lock),
        Arc::clone(&locale_ref),
        Arc::clone(&terminating),
    );

    // Forward tray menu & click events into tao's main event loop
    let menu_proxy = proxy.clone();
    MenuEvent::set_event_handler(Some(move |event: MenuEvent| {
        let _ = menu_proxy.send_event(UserEvent::TrayMenu(event.id.0));
    }));
    let show_window_on_launch = requested_show_window || consume_show_window_once_marker();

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

    let mut persisted_theme_pref = load_persisted_theme_preference();
    let mut theme_preference = persisted_theme_pref.unwrap_or(ThemePreference::System);
    let mut system_dark = detect_system_dark_mode();
    let initial_is_dark = theme_preference.resolve_is_dark(system_dark);

    let window = WindowBuilder::new()
        .with_title(WINDOW_TITLE)
        .with_inner_size(LogicalSize::new(
            DEFAULT_WINDOW_LOGICAL_WIDTH,
            DEFAULT_WINDOW_LOGICAL_HEIGHT,
        ))
        .with_min_inner_size(LogicalSize::new(
            MIN_WINDOW_LOGICAL_WIDTH,
            MIN_WINDOW_LOGICAL_HEIGHT,
        ))
        .with_decorations(false)
        .with_resizable(true)
        .with_visible(false)
        .build(&event_loop)
        .expect("failed to create Hi0 main window");

    // Clamp window bounds and center within the active monitor's usable work area before showing
    let monitor = window
        .current_monitor()
        .or_else(|| window.primary_monitor());
    let scale_factor = monitor
        .as_ref()
        .map(|m| m.scale_factor())
        .unwrap_or_else(|| window.scale_factor());
    let fallback_work_area = monitor.as_ref().map(|m| {
        let pos = m.position();
        let size = m.size();
        MonitorWorkArea {
            x: pos.x,
            y: pos.y,
            width: size.width,
            height: size.height,
        }
    });
    #[cfg(windows)]
    let work_area = get_monitor_work_area(window.hwnd()).or(fallback_work_area);
    #[cfg(not(windows))]
    let work_area = fallback_work_area;

    if let Some(work_area) = work_area {
        let bounds = compute_initial_window_bounds(work_area, scale_factor);
        window.set_min_inner_size(Some(bounds.min_inner_size));
        window.set_inner_size(bounds.inner_size);
        window.set_outer_position(bounds.outer_position);
    }

    #[cfg(windows)]
    {
        apply_window_chrome(window.hwnd(), initial_is_dark);
        let end_session_proxy = proxy.clone();
        let end_session_hub_state = Arc::clone(&hub_state);
        let end_session_terminating = Arc::clone(&terminating);
        if !install_end_session_handler(window.hwnd(), initial_is_dark, move |reason| {
            run_end_session_teardown(reason, &end_session_hub_state, &end_session_terminating);
            let _ = end_session_proxy.send_event(UserEvent::EndSession(reason));
        }) {
            log_shell("warning: failed to install Win32 WM_ENDSESSION subclass handler");
        }
    }

    let mut webview_factory = WebViewFactory::new(
        proxy.clone(),
        Arc::clone(&hub_state),
        Arc::clone(&terminating),
    );
    let mut webview: Option<wry::WebView> = None;
    let mut boot_splash_pending = show_window_on_launch;

    if show_window_on_launch {
        window.set_visible(true);
        let splash_proxy = proxy.clone();
        let splash_terminating = Arc::clone(&terminating);
        thread::spawn(move || {
            thread::sleep(BOOT_SPLASH_DELAY);
            if !splash_terminating.load(Ordering::SeqCst) {
                let _ = splash_proxy.send_event(UserEvent::BootSplashTimeout);
            }
        });
    }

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

    let mut tray: Option<TrayIcon> = TrayIconBuilder::new()
        .with_tooltip(WINDOW_TITLE)
        .with_icon(load_tray_icon())
        .with_menu(Box::new(tray_menu))
        .build()
        .ok();

    let mut single_instance = Some(single_instance);
    let mut is_window_visible = show_window_on_launch;
    let mut user_hid_window = false;
    let mut last_wake_session_key: Option<String> = None;
    let mut dismissed_wake_session_key: Option<String> = None;
    let mut webview_loaded_hub = false;
    let mut webview_invalidated = false;
    let mut webview_recovery_blocked = false;
    let mut hub_url: Option<String> = None;
    let mut active_error_page: Option<ActiveErrorPage> = None;
    let mut webview_crash_tracker = WebViewCrashTracker::new();
    let mut webview_visibility = WebViewVisibilityTracker::new();

    event_loop.run(move |event, _, control_flow| {
        *control_flow = ControlFlow::Wait;

        let handle_webview_failure = |webview: &mut Option<wry::WebView>,
                                      webview_invalidated: &mut bool,
                                      webview_loaded_hub: &mut bool,
                                      webview_recovery_blocked: &mut bool,
                                      active_error_page: &mut Option<ActiveErrorPage>,
                                      is_window_visible: &mut bool,
                                      user_hid_window: &mut bool,
                                      loc: &str,
                                      detail: &str| {
            *webview = None;
            *webview_invalidated = true;
            *webview_loaded_hub = false;
            *webview_recovery_blocked = true;
            if let Some(ref mut err) = active_error_page {
                err.loaded = false;
            }
            hide_unload.cancel();
            window.set_visible(false);
            *is_window_visible = false;
            *user_hid_window = true;
            item_toggle.set_text(ShellStrings::for_locale(loc).open_space);
            show_webview2_error_dialog(loc, detail);
        };

        let ensure_webview_loaded = |webview: &mut Option<wry::WebView>,
                                     webview_invalidated: &mut bool,
                                     webview_loaded_hub: &mut bool,
                                     webview_recovery_blocked: &mut bool,
                                     webview_factory: &mut WebViewFactory,
                                     hub_url: &Option<String>,
                                     active_error_page: &mut Option<ActiveErrorPage>,
                                     is_window_visible: &mut bool,
                                     user_hid_window: &mut bool,
                                     loc: &str,
                                     is_dark: bool| {
            let needs_rebuild = webview.is_none() || *webview_invalidated;
            match plan_ensure_webview_loaded(
                needs_rebuild,
                *webview_loaded_hub,
                hub_url.as_deref(),
                active_error_page.as_ref(),
            ) {
                EnsureWebViewAction::NoOp => {}
                EnsureWebViewAction::RebuildWithHubUrl(url) => {
                    *webview = None;
                    match webview_factory.build(&window, is_dark, None, Some(&url)) {
                        Ok(new_wv) => {
                            apply_native_theme(&window, &new_wv, is_dark);
                            *webview = Some(new_wv);
                            *webview_invalidated = false;
                            *webview_loaded_hub = true;
                            log_shell("rebuilt WebView2 controller in-process");
                        }
                        Err(err) => {
                            log_shell(&format!("failed to rebuild WebView2: {err}"));
                            handle_webview_failure(
                                webview,
                                webview_invalidated,
                                webview_loaded_hub,
                                webview_recovery_blocked,
                                active_error_page,
                                is_window_visible,
                                user_hid_window,
                                loc,
                                &err.to_string(),
                            );
                        }
                    }
                }
                EnsureWebViewAction::RebuildWithErrorPage { title, detail } => {
                    *webview = None;
                    let err_html = startup_error_html(loc, is_dark, &title, &detail);
                    match webview_factory.build(&window, is_dark, Some(&err_html), None) {
                        Ok(new_wv) => {
                            apply_native_theme(&window, &new_wv, is_dark);
                            *webview = Some(new_wv);
                            *webview_invalidated = false;
                            *webview_loaded_hub = false;
                            if let Some(ref mut err) = active_error_page {
                                err.loaded = true;
                            }
                            log_shell("rebuilt WebView2 controller in-process");
                        }
                        Err(err) => {
                            log_shell(&format!("failed to rebuild WebView2: {err}"));
                            handle_webview_failure(
                                webview,
                                webview_invalidated,
                                webview_loaded_hub,
                                webview_recovery_blocked,
                                active_error_page,
                                is_window_visible,
                                user_hid_window,
                                loc,
                                &err.to_string(),
                            );
                        }
                    }
                }
                EnsureWebViewAction::RebuildWithBootHtml => {
                    *webview = None;
                    let boot = boot_html(loc, is_dark);
                    match webview_factory.build(&window, is_dark, Some(&boot), None) {
                        Ok(new_wv) => {
                            apply_native_theme(&window, &new_wv, is_dark);
                            *webview = Some(new_wv);
                            *webview_invalidated = false;
                            *webview_loaded_hub = false;
                            log_shell("rebuilt WebView2 controller in-process");
                        }
                        Err(err) => {
                            log_shell(&format!("failed to rebuild WebView2: {err}"));
                            handle_webview_failure(
                                webview,
                                webview_invalidated,
                                webview_loaded_hub,
                                webview_recovery_blocked,
                                active_error_page,
                                is_window_visible,
                                user_hid_window,
                                loc,
                                &err.to_string(),
                            );
                        }
                    }
                }
                EnsureWebViewAction::LoadErrorPage { title, detail } => {
                    if let Some(ref wv) = webview {
                        *webview_loaded_hub = false;
                        let _ = wv.load_html(&startup_error_html(loc, is_dark, &title, &detail));
                        if let Some(ref mut err) = active_error_page {
                            err.loaded = true;
                        }
                    }
                }
                EnsureWebViewAction::LoadHubUrl(url) => {
                    if let Some(ref wv) = webview {
                        *webview_loaded_hub = true;
                        let _ = wv.load_url(&url);
                    }
                }
                EnsureWebViewAction::LoadBootHtml => {
                    if let Some(ref wv) = webview {
                        let _ = wv.load_html(&boot_html(loc, is_dark));
                    }
                }
            }
        };

        let restore_and_focus_window = |webview: &mut Option<wry::WebView>,
                                        webview_invalidated: &mut bool,
                                        webview_loaded_hub: &mut bool,
                                        webview_recovery_blocked: &mut bool,
                                        webview_factory: &mut WebViewFactory,
                                        hub_url: &Option<String>,
                                        active_error_page: &mut Option<ActiveErrorPage>,
                                        user_hid_window: &mut bool,
                                        dismissed_wake_session_key: &mut Option<String>,
                                        is_window_visible: &mut bool,
                                        webview_visibility: &mut WebViewVisibilityTracker,
                                        loc: &str,
                                        is_dark: bool| {
            hide_unload.cancel();
            *user_hid_window = false;
            *dismissed_wake_session_key = None;
            ensure_webview_loaded(
                webview,
                webview_invalidated,
                webview_loaded_hub,
                webview_recovery_blocked,
                webview_factory,
                hub_url,
                active_error_page,
                is_window_visible,
                user_hid_window,
                loc,
                is_dark,
            );
            if should_reveal_window(webview.is_some(), *webview_invalidated) {
                apply_webview2_visibility(webview, webview_visibility.on_reveal(webview.is_some()));
                window.set_minimized(false);
                window.set_visible(true);
                window.set_focus();
                #[cfg(windows)]
                request_window_attention(window.hwnd());
                *is_window_visible = true;
                item_toggle.set_text(ShellStrings::for_locale(loc).hide_window);
            }
        };

        match event {
            Event::WindowEvent {
                event: WindowEvent::CloseRequested,
                ..
            } => {
                // Hide to system tray with 60s grace window before unloading hidden WebView (D13)
                boot_splash_pending = false;
                user_hid_window = true;
                dismissed_wake_session_key = last_wake_session_key.clone();
                apply_webview2_visibility(&webview, webview_visibility.on_hide(webview.is_some()));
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
                let is_minimized = window.is_minimized();
                let can_reveal = should_reveal_window(webview.is_some(), webview_invalidated);
                let vis = webview_visibility.on_resized(is_minimized, is_window_visible, webview.is_some(), can_reveal);
                apply_webview2_visibility(&webview, vis);
                let loc = *locale_ref.lock().unwrap();
                let s = ShellStrings::for_locale(loc);
                item_toggle.set_text(if should_label_hide(is_window_visible, is_minimized) {
                    s.hide_window
                } else {
                    s.open_space
                });
            }
            Event::WindowEvent {
                event: WindowEvent::ThemeChanged(new_theme),
                ..
            } => {
                system_dark = matches!(new_theme, WindowTheme::Dark);
                let is_dark = theme_preference.resolve_is_dark(system_dark);
                if theme_preference == ThemePreference::System {
                    if let Some(ref wv) = webview {
                        apply_native_theme(&window, wv, is_dark);
                    } else {
                        #[cfg(windows)]
                        {
                            set_window_dark_mode(window.hwnd(), is_dark);
                        }
                    }
                } else {
                    #[cfg(windows)]
                    {
                        set_window_dark_mode(window.hwnd(), is_dark);
                    }
                }
            }
            Event::WindowEvent {
                event: WindowEvent::Focused(true),
                ..
            } => {
                if !should_handle_window_focus(is_window_visible, webview_recovery_blocked) {
                    return;
                }
                // Cancel any pending hide-unload timer and restore if awakened from minimize
                hide_unload.cancel();
                user_hid_window = false;
                dismissed_wake_session_key = None;
                let loc = *locale_ref.lock().unwrap();
                let s = ShellStrings::for_locale(loc);
                let is_minimized = window.is_minimized();
                item_toggle.set_text(if should_label_hide(is_window_visible, is_minimized) {
                    s.hide_window
                } else {
                    s.open_space
                });
                if should_auto_recover_webview_on_focus(
                    is_window_visible,
                    webview_recovery_blocked,
                    boot_splash_pending,
                    webview_loaded_hub,
                    webview.is_some(),
                    webview_invalidated,
                ) {
                    let is_dark = theme_preference.resolve_is_dark(system_dark);
                    ensure_webview_loaded(
                        &mut webview,
                        &mut webview_invalidated,
                        &mut webview_loaded_hub,
                        &mut webview_recovery_blocked,
                        &mut webview_factory,
                        &hub_url,
                        &mut active_error_page,
                        &mut is_window_visible,
                        &mut user_hid_window,
                        loc,
                        is_dark,
                    );
                }
                let can_reveal = should_reveal_window(webview.is_some(), webview_invalidated);
                apply_webview2_visibility(&webview, webview_visibility.on_focused(is_minimized, webview.is_some(), can_reveal));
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
                        apply_webview2_visibility(&webview, webview_visibility.on_hide(webview.is_some()));
                        webview_loaded_hub = false;
                        webview_invalidated = false;
                        webview = None;
                        webview_visibility.on_webview_unloaded();
                        log_shell("released hidden WebView2 controller after 60s grace window");
                    }
                }
                UserEvent::BootSplashTimeout => {
                    if terminating.load(Ordering::SeqCst) {
                        return;
                    }
                    let should_build = should_build_boot_splash_on_timeout(
                        boot_splash_pending,
                        is_window_visible,
                        webview.is_some(),
                        hub_url.is_some(),
                        active_error_page.is_some(),
                    );
                    boot_splash_pending = false;
                    if should_build {
                        let loc = *locale_ref.lock().unwrap();
                        let is_dark = theme_preference.resolve_is_dark(system_dark);
                        let boot = boot_html(loc, is_dark);
                        match webview_factory.build(&window, is_dark, Some(&boot), None) {
                            Ok(new_wv) => {
                                apply_native_theme(&window, &new_wv, is_dark);
                                webview = Some(new_wv);
                                webview_invalidated = false;
                                webview_loaded_hub = false;
                                log_shell("built deferred boot splash WebView2 after timeout");
                            }
                            Err(err) => {
                                log_shell(&format!(
                                    "failed to initialize WebView2 for boot splash: {err}"
                                ));
                                handle_webview_failure(
                                    &mut webview,
                                    &mut webview_invalidated,
                                    &mut webview_loaded_hub,
                                    &mut webview_recovery_blocked,
                                    &mut active_error_page,
                                    &mut is_window_visible,
                                    &mut user_hid_window,
                                    loc,
                                    &err.to_string(),
                                );
                            }
                        }
                    }
                }
                UserEvent::SingleInstanceWake => {
                    if terminating.load(Ordering::SeqCst) {
                        return;
                    }
                    boot_splash_pending = false;
                    log_shell("single-instance IPC wake received; restoring window");
                    reset_webview_recovery_for_explicit_retry(
                        &mut webview_recovery_blocked,
                        &mut webview_crash_tracker,
                        false,
                    );
                    let loc = *locale_ref.lock().unwrap();
                    let is_dark = theme_preference.resolve_is_dark(system_dark);
                    restore_and_focus_window(
                        &mut webview,
                        &mut webview_invalidated,
                        &mut webview_loaded_hub,
                        &mut webview_recovery_blocked,
                        &mut webview_factory,
                        &hub_url,
                        &mut active_error_page,
                        &mut user_hid_window,
                        &mut dismissed_wake_session_key,
                        &mut is_window_visible,
                        &mut webview_visibility,
                        loc,
                        is_dark,
                    );
                }
                UserEvent::WakeWindow(cmd) => {
                    if terminating.load(Ordering::SeqCst) || webview_recovery_blocked {
                        return;
                    }
                    if let Some(ref key) = cmd.session_key {
                        if !key.is_empty() {
                            last_wake_session_key = Some(key.clone());
                        }
                    }
                    if !should_apply_shell_wake(
                        &cmd,
                        is_window_visible,
                        window.is_minimized(),
                        user_hid_window,
                        dismissed_wake_session_key.as_deref(),
                    ) {
                        return;
                    }
                    log_shell(&format!(
                        "shell wake window focus={} force={} reason={}",
                        cmd.focus,
                        cmd.force,
                        cmd.reason.as_deref().unwrap_or("unknown")
                    ));
                    hide_unload.cancel();
                    boot_splash_pending = false;
                    user_hid_window = false;
                    if cmd.force || cmd.focus {
                        dismissed_wake_session_key = None;
                    }
                    let loc = *locale_ref.lock().unwrap();
                    let is_dark = theme_preference.resolve_is_dark(system_dark);
                    ensure_webview_loaded(
                        &mut webview,
                        &mut webview_invalidated,
                        &mut webview_loaded_hub,
                        &mut webview_recovery_blocked,
                        &mut webview_factory,
                        &hub_url,
                        &mut active_error_page,
                        &mut is_window_visible,
                        &mut user_hid_window,
                        loc,
                        is_dark,
                    );
                    if should_reveal_window(webview.is_some(), webview_invalidated) {
                        apply_webview2_visibility(&webview, webview_visibility.on_reveal(webview.is_some()));
                        if cmd.focus {
                            window.set_minimized(false);
                            window.set_visible(true);
                            window.set_focus();
                            #[cfg(windows)]
                            request_window_attention(window.hwnd());
                        } else {
                            #[cfg(windows)]
                            show_window_no_activate(window.hwnd());
                            #[cfg(not(windows))]
                            {
                                window.set_minimized(false);
                                window.set_visible(true);
                            }
                        }
                        is_window_visible = true;
                        item_toggle.set_text(ShellStrings::for_locale(loc).hide_window);
                    }
                }
                UserEvent::HubReady {
                    url,
                    needs_onboarding,
                } => {
                    boot_splash_pending = false;
                    active_error_page = None;
                    hub_url = Some(url.clone());
                    let loc = *locale_ref.lock().unwrap();
                    let s = ShellStrings::for_locale(loc);
                    let port = {
                        let mut g = hub_state.lock().unwrap();
                        g.webview_showing_error = false;
                        g.port
                    };
                    item_runtime.set_text(format!("{} · :{port}", s.runtime_running));
                    if is_window_visible
                        || (!user_hid_window && (needs_onboarding || show_window_on_launch))
                    {
                        hide_unload.cancel();
                        let is_dark = theme_preference.resolve_is_dark(system_dark);
                        match plan_hub_ready_webview_action(webview.is_some(), webview_invalidated)
                        {
                            HubReadyWebViewAction::BuildDirect => {
                                webview = None;
                                match webview_factory.build(&window, is_dark, None, Some(&url)) {
                                    Ok(new_wv) => {
                                        apply_native_theme(&window, &new_wv, is_dark);
                                        webview = Some(new_wv);
                                        webview_invalidated = false;
                                        webview_loaded_hub = true;
                                    }
                                    Err(err) => {
                                        log_shell(&format!(
                                            "failed to rebuild WebView2 on HubReady: {err}"
                                        ));
                                        handle_webview_failure(
                                            &mut webview,
                                            &mut webview_invalidated,
                                            &mut webview_loaded_hub,
                                            &mut webview_recovery_blocked,
                                            &mut active_error_page,
                                            &mut is_window_visible,
                                            &mut user_hid_window,
                                            loc,
                                            &err.to_string(),
                                        );
                                        return;
                                    }
                                }
                            }
                            HubReadyWebViewAction::LoadUrl => {
                                if let Some(ref wv) = webview {
                                    webview_loaded_hub = true;
                                    let _ = wv.load_url(&url);
                                }
                            }
                        }
                        if should_reveal_window(webview.is_some(), webview_invalidated)
                            && (!is_window_visible || window.is_minimized())
                        {
                            apply_webview2_visibility(&webview, webview_visibility.on_reveal(webview.is_some()));
                            window.set_minimized(false);
                            window.set_visible(true);
                            window.set_focus();
                            is_window_visible = true;
                            item_toggle.set_text(s.hide_window);
                        }
                    }
                }
                UserEvent::HubRestarting { attempt } => {
                    hide_unload.cancel();
                    active_error_page = None;
                    hub_state.lock().unwrap().webview_showing_error = false;
                    webview_loaded_hub = false;
                    hub_url = None;
                    let loc = *locale_ref.lock().unwrap();
                    let s = ShellStrings::for_locale(loc);
                    item_runtime.set_text(s.runtime_starting);
                    if is_window_visible {
                        let is_dark = theme_preference.resolve_is_dark(system_dark);
                        if let Some(ref wv) = webview {
                            let _ = wv.load_html(&boot_html(loc, is_dark));
                        }
                    }
                    log_shell(&format!(
                        "shell switched to boot view for hi0-hub restart attempt={attempt}"
                    ));
                }
                UserEvent::WebViewProcessFailed {
                    kind_code,
                    is_fatal_browser,
                } => {
                    if terminating.load(Ordering::SeqCst) {
                        return;
                    }
                    let within_budget = if is_window_visible {
                        webview_crash_tracker.record_and_should_reload(Instant::now())
                    } else {
                        false
                    };
                    let action = plan_webview_failure_action(
                        is_window_visible,
                        is_fatal_browser,
                        within_budget,
                    );
                    let loc = *locale_ref.lock().unwrap();
                    let is_dark = theme_preference.resolve_is_dark(system_dark);
                    match action {
                        WebViewFailureAction::InvalidateHidden => {
                            webview = None;
                            webview_invalidated = true;
                            webview_loaded_hub = false;
                            if let Some(ref mut err) = active_error_page {
                                err.loaded = false;
                            }
                            log_shell(&format!(
                                "dropped dead WebView2 controller after fatal browser exit while hidden kind={kind_code}"
                            ));
                        }
                        WebViewFailureAction::MarkUnloadedHidden => {
                            webview_loaded_hub = false;
                            if let Some(ref mut err) = active_error_page {
                                err.loaded = false;
                            }
                        }
                        WebViewFailureAction::RebuildInProcess => {
                            // Drop dead WebView2 controller and rebuild in-process without restarting local Hub
                            active_error_page = None;
                            webview = None;
                            webview_invalidated = true;
                            webview_loaded_hub = false;
                            let hub_loaded = {
                                let mut g = hub_state.lock().unwrap();
                                g.webview_showing_error = false;
                                g.loaded
                            };
                            let target_url = if hub_loaded { hub_url.clone() } else { None };
                            let boot = boot_html(loc, is_dark);
                            let build_res = if let Some(ref url) = target_url {
                                webview_factory.build(&window, is_dark, None, Some(url))
                            } else {
                                webview_factory.build(&window, is_dark, Some(&boot), None)
                            };
                            match build_res {
                                Ok(new_wv) => {
                                    apply_native_theme(&window, &new_wv, is_dark);
                                    webview = Some(new_wv);
                                    webview_invalidated = false;
                                    if target_url.is_some() {
                                        webview_loaded_hub = true;
                                        log_shell(&format!(
                                            "rebuilt WebView2 in-process after fatal browser exit kind={kind_code}"
                                        ));
                                    } else {
                                        log_shell(&format!(
                                            "rebuilt WebView2 to boot view after fatal browser exit kind={kind_code}"
                                        ));
                                        kick_hub_bootstrap(
                                            proxy.clone(),
                                            Arc::clone(&hub_state),
                                            Arc::clone(&bootstrap_lock),
                                            Arc::clone(&spawn_lock),
                                            Arc::clone(&locale_ref),
                                            Arc::clone(&terminating),
                                        );
                                    }
                                }
                                Err(err) => {
                                    log_shell(&format!(
                                        "failed to rebuild WebView2 after fatal browser exit kind={kind_code}: {err}"
                                    ));
                                    handle_webview_failure(
                                        &mut webview,
                                        &mut webview_invalidated,
                                        &mut webview_loaded_hub,
                                        &mut webview_recovery_blocked,
                                        &mut active_error_page,
                                        &mut is_window_visible,
                                        &mut user_hid_window,
                                        loc,
                                        &err.to_string(),
                                    );
                                }
                            }
                        }
                        WebViewFailureAction::ShowNativeErrorDialog => {
                            log_shell(&format!(
                                "WebView2 fatal browser exit exceeded crash budget kind={kind_code}; showing native error dialog"
                            ));
                            let detail = format!(
                                "WebView2 browser process exited repeatedly (kind {kind_code})."
                            );
                            handle_webview_failure(
                                &mut webview,
                                &mut webview_invalidated,
                                &mut webview_loaded_hub,
                                &mut webview_recovery_blocked,
                                &mut active_error_page,
                                &mut is_window_visible,
                                &mut user_hid_window,
                                loc,
                                &detail,
                            );
                        }
                        WebViewFailureAction::ReloadInPlace => {
                            active_error_page = None;
                            let hub_loaded = {
                                let mut g = hub_state.lock().unwrap();
                                g.webview_showing_error = false;
                                g.loaded
                            };
                            if webview.is_none() || webview_invalidated {
                                ensure_webview_loaded(
                                    &mut webview,
                                    &mut webview_invalidated,
                                    &mut webview_loaded_hub,
                                    &mut webview_recovery_blocked,
                                    &mut webview_factory,
                                    &hub_url,
                                    &mut active_error_page,
                                    &mut is_window_visible,
                                    &mut user_hid_window,
                                    loc,
                                    is_dark,
                                );
                                return;
                            }
                            if hub_loaded {
                                if let Some(ref url) = hub_url {
                                    webview_loaded_hub = true;
                                    log_shell(&format!(
                                        "reloading WebView2 after ProcessFailed kind={kind_code}"
                                    ));
                                    if let Some(ref wv) = webview {
                                        let _ = wv.load_url(url);
                                    }
                                    return;
                                }
                            }
                            webview_loaded_hub = false;
                            if let Some(ref wv) = webview {
                                let _ = wv.load_html(&boot_html(loc, is_dark));
                            }
                            kick_hub_bootstrap(
                                proxy.clone(),
                                Arc::clone(&hub_state),
                                Arc::clone(&bootstrap_lock),
                                Arc::clone(&spawn_lock),
                                Arc::clone(&locale_ref),
                                Arc::clone(&terminating),
                            );
                        }
                        WebViewFailureAction::ShowErrorPage => {
                            webview_loaded_hub = false;
                            let (title, detail) = if loc.starts_with("en") {
                                (
                                    "Hi0 Computer Renderer Crashed".to_string(),
                                    format!(
                                        "WebView2 process exited unexpectedly (kind {kind_code}). Click Retry to reload the interface."
                                    ),
                                )
                            } else {
                                (
                                    "Hi0 Computer 界面渲染异常".to_string(),
                                    format!(
                                        "WebView2 渲染进程意外退出（类型 {kind_code}）。请点击重试恢复界面。"
                                    ),
                                )
                            };
                            let loaded = if let Some(ref wv) = webview {
                                let _ = wv.load_html(&startup_error_html(
                                    loc,
                                    is_dark,
                                    &title,
                                    &detail,
                                ));
                                true
                            } else {
                                handle_webview_failure(
                                    &mut webview,
                                    &mut webview_invalidated,
                                    &mut webview_loaded_hub,
                                    &mut webview_recovery_blocked,
                                    &mut active_error_page,
                                    &mut is_window_visible,
                                    &mut user_hid_window,
                                    loc,
                                    &detail,
                                );
                                false
                            };
                            active_error_page = Some(ActiveErrorPage {
                                title,
                                detail,
                                loaded,
                            });
                            hub_state.lock().unwrap().webview_showing_error = true;
                        }
                    }
                }
                UserEvent::ShowStartupError { title, detail } => {
                    boot_splash_pending = false;
                    hide_unload.cancel();
                    {
                        let mut g = hub_state.lock().unwrap();
                        g.loaded = false;
                        g.webview_showing_error = true;
                    }
                    webview_loaded_hub = false;
                    hub_url = None;
                    let loc = *locale_ref.lock().unwrap();
                    let is_dark = theme_preference.resolve_is_dark(system_dark);
                    let err_html = startup_error_html(loc, is_dark, &title, &detail);
                    let loaded = if webview.is_none() || webview_invalidated {
                        webview = None;
                        match webview_factory.build(&window, is_dark, Some(&err_html), None) {
                            Ok(new_wv) => {
                                apply_native_theme(&window, &new_wv, is_dark);
                                webview = Some(new_wv);
                                webview_invalidated = false;
                                true
                            }
                            Err(err) => {
                                log_shell(&format!(
                                    "failed to rebuild WebView2 for startup error view: {err}"
                                ));
                                handle_webview_failure(
                                    &mut webview,
                                    &mut webview_invalidated,
                                    &mut webview_loaded_hub,
                                    &mut webview_recovery_blocked,
                                    &mut active_error_page,
                                    &mut is_window_visible,
                                    &mut user_hid_window,
                                    loc,
                                    &detail,
                                );
                                false
                            }
                        }
                    } else if let Some(ref wv) = webview {
                        let _ = wv.load_html(&err_html);
                        true
                    } else {
                        false
                    };
                    active_error_page = Some(ActiveErrorPage {
                        title,
                        detail,
                        loaded,
                    });
                    if should_reveal_window(webview.is_some(), webview_invalidated) {
                        apply_webview2_visibility(&webview, webview_visibility.on_reveal(webview.is_some()));
                        window.set_minimized(false);
                        window.set_visible(true);
                        window.set_focus();
                        is_window_visible = true;
                        item_toggle.set_text(ShellStrings::for_locale(loc).hide_window);
                    }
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
                    if let Some(ref wv) = webview {
                        let _ = wv.evaluate_script(&script);
                    }
                }
                UserEvent::Ipc(msg) => match msg {
                    IpcMessage::Drag => {
                        let _ = window.drag_window();
                    }
                    IpcMessage::Zoom => {
                        window.set_maximized(!window.is_maximized());
                    }
                    IpcMessage::Minimize => {
                        let vis = webview_visibility.on_minimize_requested(webview.is_some());
                        apply_webview2_visibility(&webview, vis);
                        window.set_minimized(true);
                        let loc = *locale_ref.lock().unwrap();
                        item_toggle.set_text(ShellStrings::for_locale(loc).open_space);
                    }
                    IpcMessage::Close => {
                        boot_splash_pending = false;
                        user_hid_window = true;
                        dismissed_wake_session_key = last_wake_session_key.clone();
                        apply_webview2_visibility(&webview, webview_visibility.on_hide(webview.is_some()));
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
                        if let Some(next_pref) = ThemePreference::parse(&theme) {
                            theme_preference = next_pref;
                            if persisted_theme_pref != Some(next_pref) {
                                save_theme_preference(next_pref);
                                persisted_theme_pref = Some(next_pref);
                            }
                            if theme_preference == ThemePreference::System {
                                system_dark = detect_system_dark_mode();
                            }
                            let is_dark = theme_preference.resolve_is_dark(system_dark);
                            if let Some(ref wv) = webview {
                                apply_native_theme(&window, wv, is_dark);
                            } else {
                                #[cfg(windows)]
                                {
                                    set_window_dark_mode(window.hwnd(), is_dark);
                                }
                            }
                        }
                    }
                    IpcMessage::RequestAttention => {
                        #[cfg(windows)]
                        {
                            request_window_attention(window.hwnd());
                        }
                    }
                    IpcMessage::OpenLogsFolder => {
                        open_logs_folder();
                    }
                    IpcMessage::Retry => {
                        boot_splash_pending = false;
                        hide_unload.cancel();
                        reset_webview_recovery_for_explicit_retry(
                            &mut webview_recovery_blocked,
                            &mut webview_crash_tracker,
                            true,
                        );
                        active_error_page = None;
                        let request_gen = {
                            let mut g = hub_state.lock().unwrap();
                            g.loaded = false;
                            g.webview_showing_error = false;
                            g.restart_attempts = 0;
                            g.hub_generation = g.hub_generation.wrapping_add(1);
                            g.hub_generation
                        };
                        webview_loaded_hub = false;
                        hub_url = None;
                        let loc = *locale_ref.lock().unwrap();
                        let is_dark = theme_preference.resolve_is_dark(system_dark);
                        item_runtime.set_text(ShellStrings::for_locale(loc).runtime_starting);
                        let boot = boot_html(loc, is_dark);
                        if webview.is_none() || webview_invalidated {
                            webview = None;
                            match webview_factory.build(&window, is_dark, Some(&boot), None) {
                                Ok(new_wv) => {
                                    apply_native_theme(&window, &new_wv, is_dark);
                                    webview = Some(new_wv);
                                    webview_invalidated = false;
                                }
                                Err(err) => {
                                    log_shell(&format!(
                                        "failed to rebuild WebView2 on IPC Retry: {err}"
                                    ));
                                    handle_webview_failure(
                                        &mut webview,
                                        &mut webview_invalidated,
                                        &mut webview_loaded_hub,
                                        &mut webview_recovery_blocked,
                                        &mut active_error_page,
                                        &mut is_window_visible,
                                        &mut user_hid_window,
                                        loc,
                                        &err.to_string(),
                                    );
                                    return;
                                }
                            }
                        } else if let Some(ref wv) = webview {
                            let _ = wv.load_html(&boot);
                        }
                        kick_hub_restart(
                            request_gen,
                            proxy.clone(),
                            Arc::clone(&hub_state),
                            Arc::clone(&bootstrap_lock),
                            Arc::clone(&spawn_lock),
                            Arc::clone(&locale_ref),
                            Arc::clone(&terminating),
                        );
                    }
                    IpcMessage::QuitForUpdate => {
                        log_shell("quitting for in-app update");
                        terminating.store(true, Ordering::SeqCst);
                        hide_unload.cancel();
                        drop(tray.take());
                        drop(webview.take());
                        let pending_handoff = consume_pending_update_handoff();
                        let prepared_runner = pending_handoff.and_then(|handoff| {
                            match prepare_staged_updater_runner(&handoff) {
                                Ok(prepared) => Some(prepared),
                                Err(err) => {
                                    log_shell(&format!(
                                        "failed to prepare staged updater runner: {err}"
                                    ));
                                    None
                                }
                            }
                        });
                        shutdown_hub(&hub_state);
                        single_instance.take();
                        if let Some(prepared) = prepared_runner {
                            match spawn_detached_updater_runner(&prepared) {
                                Ok(()) => log_shell(&format!(
                                    "spawned detached updater runner {}",
                                    prepared.runner_exe_path.display()
                                )),
                                Err(err) => log_shell(&format!(
                                    "failed to spawn detached updater runner {}: {err}",
                                    prepared.runner_exe_path.display()
                                )),
                            }
                        }
                        flush_shell_logs(SHELL_LOG_FLUSH_TIMEOUT);
                        *control_flow = ControlFlow::Exit;
                    }
                    IpcMessage::Log { message } => {
                        log_shell(&format!("js {message}"));
                    }
                },
                UserEvent::TrayClick => {
                    boot_splash_pending = false;
                    reset_webview_recovery_for_explicit_retry(
                        &mut webview_recovery_blocked,
                        &mut webview_crash_tracker,
                        false,
                    );
                    let loc = *locale_ref.lock().unwrap();
                    let is_dark = theme_preference.resolve_is_dark(system_dark);
                    restore_and_focus_window(
                        &mut webview,
                        &mut webview_invalidated,
                        &mut webview_loaded_hub,
                        &mut webview_recovery_blocked,
                        &mut webview_factory,
                        &hub_url,
                        &mut active_error_page,
                        &mut user_hid_window,
                        &mut dismissed_wake_session_key,
                        &mut is_window_visible,
                        &mut webview_visibility,
                        loc,
                        is_dark,
                    );
                }
                UserEvent::TrayMenu(id) => match id.as_str() {
                    "toggle" => {
                        boot_splash_pending = false;
                        let loc = *locale_ref.lock().unwrap();
                        let s = ShellStrings::for_locale(loc);
                        if should_label_hide(is_window_visible, window.is_minimized()) {
                            user_hid_window = true;
                            dismissed_wake_session_key = last_wake_session_key.clone();
                            apply_webview2_visibility(&webview, webview_visibility.on_hide(webview.is_some()));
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
                            reset_webview_recovery_for_explicit_retry(
                                &mut webview_recovery_blocked,
                                &mut webview_crash_tracker,
                                false,
                            );
                            let is_dark = theme_preference.resolve_is_dark(system_dark);
                            restore_and_focus_window(
                                &mut webview,
                                &mut webview_invalidated,
                                &mut webview_loaded_hub,
                                &mut webview_recovery_blocked,
                                &mut webview_factory,
                                &hub_url,
                                &mut active_error_page,
                                &mut user_hid_window,
                                &mut dismissed_wake_session_key,
                                &mut is_window_visible,
                                &mut webview_visibility,
                                loc,
                                is_dark,
                            );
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
                        boot_splash_pending = false;
                        hide_unload.cancel();
                        reset_webview_recovery_for_explicit_retry(
                            &mut webview_recovery_blocked,
                            &mut webview_crash_tracker,
                            true,
                        );
                        active_error_page = None;
                        user_hid_window = false;
                        dismissed_wake_session_key = None;
                        let loc = *locale_ref.lock().unwrap();
                        let is_dark = theme_preference.resolve_is_dark(system_dark);
                        let s = ShellStrings::for_locale(loc);
                        let (loaded, port, token) = {
                            let mut g = hub_state.lock().unwrap();
                            g.webview_showing_error = false;
                            (g.loaded, g.port, g.session_token.clone())
                        };
                        if loaded {
                            let target = build_hub_auth_url("127.0.0.1", port, &token);
                            hub_url = Some(target.clone());
                            if webview.is_none() || webview_invalidated {
                                webview = None;
                                match webview_factory.build(&window, is_dark, None, Some(&target)) {
                                    Ok(new_wv) => {
                                        apply_native_theme(&window, &new_wv, is_dark);
                                        webview = Some(new_wv);
                                        webview_invalidated = false;
                                        webview_loaded_hub = true;
                                        log_shell("rebuilt WebView2 on tray reload");
                                    }
                                    Err(err) => {
                                        log_shell(&format!(
                                            "failed to rebuild WebView2 on tray reload: {err}"
                                        ));
                                        handle_webview_failure(
                                            &mut webview,
                                            &mut webview_invalidated,
                                            &mut webview_loaded_hub,
                                            &mut webview_recovery_blocked,
                                            &mut active_error_page,
                                            &mut is_window_visible,
                                            &mut user_hid_window,
                                            loc,
                                            &err.to_string(),
                                        );
                                        return;
                                    }
                                }
                            } else if let Some(ref wv) = webview {
                                webview_loaded_hub = true;
                                let _ = wv.load_url(&target);
                            }
                        } else {
                            let request_gen = {
                                let mut g = hub_state.lock().unwrap();
                                g.loaded = false;
                                g.restart_attempts = 0;
                                g.hub_generation = g.hub_generation.wrapping_add(1);
                                g.hub_generation
                            };
                            webview_loaded_hub = false;
                            hub_url = None;
                            item_runtime.set_text(s.runtime_starting);
                            let boot = boot_html(loc, is_dark);
                            if webview.is_none() || webview_invalidated {
                                webview = None;
                                match webview_factory.build(&window, is_dark, Some(&boot), None) {
                                    Ok(new_wv) => {
                                        apply_native_theme(&window, &new_wv, is_dark);
                                        webview = Some(new_wv);
                                        webview_invalidated = false;
                                    }
                                    Err(err) => {
                                        log_shell(&format!(
                                            "failed to rebuild WebView2 on tray reload: {err}"
                                        ));
                                        handle_webview_failure(
                                            &mut webview,
                                            &mut webview_invalidated,
                                            &mut webview_loaded_hub,
                                            &mut webview_recovery_blocked,
                                            &mut active_error_page,
                                            &mut is_window_visible,
                                            &mut user_hid_window,
                                            loc,
                                            &err.to_string(),
                                        );
                                        return;
                                    }
                                }
                            } else if let Some(ref wv) = webview {
                                let _ = wv.load_html(&boot);
                            }
                            kick_hub_restart(
                                request_gen,
                                proxy.clone(),
                                Arc::clone(&hub_state),
                                Arc::clone(&bootstrap_lock),
                                Arc::clone(&spawn_lock),
                                Arc::clone(&locale_ref),
                                Arc::clone(&terminating),
                            );
                        }
                        if should_reveal_window(webview.is_some(), webview_invalidated) {
                            // Mirror macOS reloadPage(): reveal window if hidden/minimized instead of loading invisibly
                            apply_webview2_visibility(&webview, webview_visibility.on_reveal(webview.is_some()));
                            window.set_minimized(false);
                            window.set_visible(true);
                            window.set_focus();
                            is_window_visible = true;
                            item_toggle.set_text(s.hide_window);
                        }
                    }
                    "quit" => {
                        log_shell("quitting Hi0 via tray");
                        terminating.store(true, Ordering::SeqCst);
                        hide_unload.cancel();
                        drop(tray.take());
                        drop(webview.take());
                        shutdown_hub(&hub_state);
                        single_instance.take();
                        flush_shell_logs(SHELL_LOG_FLUSH_TIMEOUT);
                        *control_flow = ControlFlow::Exit;
                    }
                    _ => {}
                },
                UserEvent::EndSession(reason) => {
                    run_end_session_teardown(reason, &hub_state, &terminating);
                    hide_unload.cancel();
                    drop(tray.take());
                    drop(webview.take());
                    single_instance.take();
                    flush_shell_logs(SHELL_LOG_FLUSH_TIMEOUT);
                    *control_flow = ControlFlow::Exit;
                }
            },
            Event::LoopDestroyed => {
                terminating.store(true, Ordering::SeqCst);
                hide_unload.cancel();
                drop(tray.take());
                drop(webview.take());
                shutdown_hub(&hub_state);
                single_instance.take();
                flush_shell_logs(SHELL_LOG_FLUSH_TIMEOUT);
            }
            _ => {}
        }
    });
}

#[cfg(test)]
mod tests {
    use std::net::TcpListener;
    use std::path::{Path, PathBuf};
    use std::process::{Child, Command, Stdio};
    use std::sync::{
        atomic::{AtomicBool, AtomicUsize, Ordering},
        Arc, Barrier, Mutex,
    };
    use std::thread;
    use std::time::{Duration, Instant};

    use tao::dpi::{PhysicalPosition, PhysicalSize};

    use super::{
        boot_html, classify_main_frame_navigation, classify_new_window_request,
        compute_initial_window_bounds, decide_pre_spawn_hub_action, ensure_hub_child_started,
        is_allowed_ipc_request, is_trusted_ipc_sender_uri, is_trusted_media_permission_uri,
        plan_ensure_webview_loaded, plan_hub_crash_recovery, plan_hub_ready_webview_action,
        plan_webview_failure_action, reset_webview_recovery_for_explicit_retry,
        run_end_session_teardown, should_apply_shell_wake, should_auto_recover_webview_on_focus,
        should_build_boot_splash_on_timeout, should_handle_window_focus, should_label_hide,
        should_reclaim_existing_hub, should_reveal_window, should_show_window_on_launch,
        shutdown_hub, startup_error_html, stop_hub_for_restart_if_generation,
        wait_for_hub_readiness, ActiveErrorPage, EnsureWebViewAction, HideUnloadScheduler,
        HubCrashAction, HubReadinessOutcome, HubReadyWebViewAction, HubSpawnTransition, HubState,
        InitialWindowBounds, IpcMessage, MainFrameNavPolicy, NewWindowPolicy, PreSpawnHubAction,
        WebViewCrashTracker, WebViewFailureAction, HIDE_UNLOAD_GRACE, MAX_WEBVIEW_CRASH_RELOADS,
        NATIVE_BRIDGE_INIT_SCRIPT,
    };
    use crate::runtime::{
        build_hub_auth_url, build_hub_process_command, build_terminate_stale_hub_ps_script,
        classify_hub_status_probe, generate_hub_session_token,
        load_persisted_theme_preference_from, parse_shell_wake_command,
        prepare_staged_updater_runner_from, resolve_hub_session_token, resolve_space_config_path,
        resolve_updates_root_dir, save_theme_preference_to, system32_exe, system_powershell_exe,
        validate_pending_update_handoff, HubListeningSignal, HubProbeResult, HubStatusProbe,
        ResolvedRuntime, ShellWakeCommand, ThemePreference, HI0_SHELL_CMD_PREFIX,
    };
    use crate::win32::JobObjectGuard;
    use crate::win32::{build_single_instance_pipe_name, is_valid_wake_payload, MonitorWorkArea};

    #[test]
    fn default_launch_shows_window_and_supports_explicit_background_flags() {
        // Default launch opens the main window so users get immediate visual feedback
        assert!(should_show_window_on_launch(
            &["Hi0.exe".into()],
            None,
            None
        ));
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
            classify_hub_status_probe(steady, "0.3.0", false),
            HubProbeResult::Ready(HubStatusProbe {
                needs_onboarding: false,
                auth_required: true,
            })
        );
        // Transient checking phase after initialized -> stay quiet in tray
        let checking = r#"{"ok":true,"appVersion":"0.3.0","control":{"state":"AGENT_CONTROL"},"bootstrap":{"ready":false,"phase":"starting_vm"}}"#;
        assert_eq!(
            classify_hub_status_probe(checking, "0.3.0", false),
            HubProbeResult::Ready(HubStatusProbe {
                needs_onboarding: false,
                auth_required: false,
            })
        );
        // First-run uninitialized (no space.json yet) -> auto-show onboarding window
        assert_eq!(
            classify_hub_status_probe(checking, "0.3.0", true),
            HubProbeResult::Ready(HubStatusProbe {
                needs_onboarding: true,
                auth_required: false,
            })
        );
        // Missing WSL 2 / downloading / error -> auto-show onboarding window
        let need_wsl = r#"{"ok":true,"appVersion":"0.3.0","control":{"state":"AGENT_CONTROL"},"bootstrap":{"ready":false,"phase":"need_container_cli"}}"#;
        assert_eq!(
            classify_hub_status_probe(need_wsl, "0.3.0", false),
            HubProbeResult::Ready(HubStatusProbe {
                needs_onboarding: true,
                auth_required: false,
            })
        );
        // Version mismatch -> reject stale Hub from previous version
        assert_eq!(
            classify_hub_status_probe(steady, "0.3.1", false),
            HubProbeResult::StaleVersion {
                found_version: Some("0.3.0".to_string())
            }
        );
        // Legacy pre-control /api/health payload (with degradedSubsystems) -> StaleVersion so upgrade reclaims it
        let legacy_health = r#"{"ok":true,"degraded":false,"degradedSubsystems":[],"authRequired":true,"appVersion":"0.4.0"}"#;
        assert_eq!(
            classify_hub_status_probe(legacy_health, "0.4.0", false),
            HubProbeResult::StaleVersion {
                found_version: Some("0.4.0".to_string())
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
        let stale_script = build_terminate_stale_hub_ps_script(1108);
        assert!(stale_script.contains("1108"));
        assert!(stale_script.contains("wland-hub"));
    }

    #[test]
    fn enforces_hub_session_auth_token_generation_and_handoff() {
        let tok1 = generate_hub_session_token();
        let tok2 = generate_hub_session_token();
        assert_eq!(tok1.len(), 64);
        assert_eq!(tok2.len(), 64);
        assert_ne!(tok1, tok2);
        assert!(tok1
            .chars()
            .all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase()));

        let (ext, from_env) = resolve_hub_session_token(Some("  deadbeef  "));
        assert_eq!(ext, "deadbeef");
        assert!(from_env);

        let (gen, from_env) = resolve_hub_session_token(Some("   "));
        assert_eq!(gen.len(), 64);
        assert!(!from_env);

        let url = build_hub_auth_url("127.0.0.1", 1108, &tok1);
        assert_eq!(url, format!("http://127.0.0.1:1108/?sessionToken={tok1}"));
        assert_eq!(
            classify_main_frame_navigation(&url, 1108, true),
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
    fn hidden_webview_drop_rebuilds_on_restore_and_respects_grace_cancellation() {
        let sched = HideUnloadScheduler::new();
        let hub_url = "http://127.0.0.1:1108/?sessionToken=abc";

        // Reopening within 60s cancels the scheduled unload and reuses the warm WebView
        let g1 = sched.cancel();
        assert!(sched.should_execute(g1, false, true, true));
        let _reopen_gen = sched.cancel();
        assert!(!sched.should_execute(g1, false, true, true));
        assert_eq!(
            plan_ensure_webview_loaded(false, true, Some(hub_url), None),
            EnsureWebViewAction::NoOp
        );

        // After 60s hidden without reopen, UnloadHiddenWebView drops the controller
        // (webview = None, webview_loaded_hub = false, webview_invalidated = false)
        let g2 = sched.cancel();
        assert!(sched.should_execute(g2, false, true, true));
        let webview_present = false;
        let webview_loaded_hub = false;
        let webview_invalidated = false;

        let needs_rebuild = !webview_present || webview_invalidated;
        assert!(needs_rebuild);
        assert_eq!(
            plan_ensure_webview_loaded(needs_rebuild, webview_loaded_hub, Some(hub_url), None),
            EnsureWebViewAction::RebuildWithHubUrl(hub_url.to_string())
        );

        // Window reveal stays suppressed until rebuild succeeds
        assert!(!should_reveal_window(webview_present, webview_invalidated));

        // Focus recovery triggers when visible after hidden teardown, but stays off while hidden
        assert!(should_auto_recover_webview_on_focus(
            true,
            false,
            false,
            webview_loaded_hub,
            webview_present,
            webview_invalidated,
        ));
        assert!(!should_auto_recover_webview_on_focus(
            false,
            false,
            false,
            webview_loaded_hub,
            webview_present,
            webview_invalidated,
        ));

        // Late WebViewProcessFailed while hidden does not trigger immediate rebuild
        assert_eq!(
            plan_webview_failure_action(false, true, false),
            WebViewFailureAction::InvalidateHidden
        );
        assert_eq!(
            plan_webview_failure_action(false, false, false),
            WebViewFailureAction::MarkUnloadedHidden
        );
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
        let base = std::env::temp_dir().join(format!("hi0-handoff-test-{}", std::process::id()));
        let updates_root = base.join("downloads").join("updates");
        let stage_dir = updates_root.join("hi0-win-update-stage-abc123");
        let outside_dir = base.join("outside").join("hi0-win-update-stage-evil");
        let install_dir = base.join("ProgramFiles").join("Hi0");
        let _ = std::fs::remove_dir_all(&base);
        std::fs::create_dir_all(&stage_dir).unwrap();
        std::fs::create_dir_all(&outside_dir).unwrap();
        std::fs::create_dir_all(&install_dir).unwrap();

        let staged_exe = stage_dir.join("Hi0-0.4.1-setup.exe");
        std::fs::write(&staged_exe, b"MZ_SETUP").unwrap();
        let bad_exe = stage_dir.join("evil.exe");
        std::fs::write(&bad_exe, b"MZ_EVIL").unwrap();
        let outside_exe = outside_dir.join("Hi0-0.4.1-setup.exe");
        std::fs::write(&outside_exe, b"MZ_OUTSIDE").unwrap();
        std::fs::write(install_dir.join("Hi0.exe"), b"MZ_SHELL").unwrap();
        let source_updater = install_dir.join("hi0-updater.exe");
        std::fs::write(&source_updater, b"MZ_UPDATER").unwrap();

        let now_ms = 1_700_000_000_000u64;
        let valid_json = serde_json::json!({
            "stagedExePath": staged_exe.to_string_lossy(),
            "stagingRootDir": stage_dir.to_string_lossy(),
            "targetInstallDir": install_dir.to_string_lossy(),
            "shellPid": 4242u32,
            "createdAt": now_ms - 5_000
        })
        .to_string();
        let validated = validate_pending_update_handoff(&valid_json, 4242, &updates_root, now_ms)
            .expect("valid manifest should pass");
        assert_eq!(validated.shell_pid, 4242);

        // Preparing runner copies hi0-updater.exe (not Hi0.exe) and manifest into staging folder
        let prepared = prepare_staged_updater_runner_from(&validated, &source_updater)
            .expect("should stage hi0-updater.exe");
        assert_eq!(
            prepared
                .runner_exe_path
                .file_name()
                .and_then(|n| n.to_str()),
            Some("hi0-updater.exe")
        );
        assert!(prepared.runner_exe_path.is_file());
        assert!(prepared.manifest_path.is_file());

        // Wrong PID rejected
        assert!(
            validate_pending_update_handoff(&valid_json, 9999, &updates_root, now_ms).is_none()
        );

        // Stale timestamp rejected
        let stale_json = serde_json::json!({
            "stagedExePath": staged_exe.to_string_lossy(),
            "stagingRootDir": stage_dir.to_string_lossy(),
            "targetInstallDir": install_dir.to_string_lossy(),
            "shellPid": 4242u32,
            "createdAt": now_ms - 600_000
        })
        .to_string();
        assert!(
            validate_pending_update_handoff(&stale_json, 4242, &updates_root, now_ms).is_none()
        );

        // Unexpected installer filename rejected
        let bad_name_json = serde_json::json!({
            "stagedExePath": bad_exe.to_string_lossy(),
            "stagingRootDir": stage_dir.to_string_lossy(),
            "targetInstallDir": install_dir.to_string_lossy(),
            "shellPid": 4242u32,
            "createdAt": now_ms - 1_000
        })
        .to_string();
        assert!(
            validate_pending_update_handoff(&bad_name_json, 4242, &updates_root, now_ms).is_none()
        );

        // Staging dir outside expected updates_root rejected
        let outside_json = serde_json::json!({
            "stagedExePath": outside_exe.to_string_lossy(),
            "stagingRootDir": outside_dir.to_string_lossy(),
            "targetInstallDir": install_dir.to_string_lossy(),
            "shellPid": 4242u32,
            "createdAt": now_ms - 1_000
        })
        .to_string();
        assert!(
            validate_pending_update_handoff(&outside_json, 4242, &updates_root, now_ms).is_none()
        );

        // Missing Hi0.exe in targetInstallDir rejected
        let bad_target_json = serde_json::json!({
            "stagedExePath": staged_exe.to_string_lossy(),
            "stagingRootDir": stage_dir.to_string_lossy(),
            "targetInstallDir": base.to_string_lossy(),
            "shellPid": 4242u32,
            "createdAt": now_ms - 1_000
        })
        .to_string();
        assert!(
            validate_pending_update_handoff(&bad_target_json, 4242, &updates_root, now_ms)
                .is_none()
        );

        // Updates root resolution respects HI0_DATA_DIR override
        assert_eq!(
            resolve_updates_root_dir(Some(r"D:\Hi0Data"), Path::new(r"C:\Fallback")),
            Path::new(r"D:\Hi0Data").join("downloads").join("updates")
        );
        assert_eq!(
            resolve_updates_root_dir(None, Path::new(r"C:\Fallback")),
            Path::new(r"C:\Fallback").join("downloads").join("updates")
        );

        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn enforces_webview2_ipc_origin_and_subframe_path_isolation() {
        assert!(is_trusted_ipc_sender_uri("about:blank", 1108, false));
        assert!(!is_trusted_ipc_sender_uri(
            "data:text/html;charset=utf-8,<html>",
            1108,
            false
        ));
        assert!(!is_trusted_ipc_sender_uri("about:blank", 1108, true));

        assert!(is_trusted_ipc_sender_uri(
            "http://127.0.0.1:1108/",
            1108,
            true
        ));
        assert!(is_trusted_ipc_sender_uri(
            "http://localhost:1108/design-system?x=1",
            1108,
            true
        ));
        assert!(is_trusted_ipc_sender_uri(
            "http://hi0.localhost:1108/",
            1108,
            true
        ));
        assert!(!is_trusted_ipc_sender_uri(
            "http://hi0.localhost:1108/api/status",
            1108,
            true
        ));
        assert!(!is_trusted_ipc_sender_uri(
            "http://127.0.0.1:19999/",
            1108,
            true
        ));
        assert!(!is_trusted_ipc_sender_uri(
            "https://evil.example/",
            1108,
            true
        ));
        assert!(!is_trusted_ipc_sender_uri(
            "http://127.0.0.1:1108/api/mcp-app-proxy/frame/tok/index.html",
            1108,
            true
        ));
        assert!(!is_trusted_ipc_sender_uri(
            "http://127.0.0.1:1108/api/space/preview/report.html",
            1108,
            true
        ));
        assert!(!is_trusted_ipc_sender_uri(
            "http://127.0.0.1:1108//api/mcp-app-proxy/frame/tok/index.html",
            1108,
            true
        ));
        assert!(!is_trusted_ipc_sender_uri(
            "http://127.0.0.1:1108/%61pi/mcp-app-proxy/frame/tok/index.html",
            1108,
            true
        ));
        assert!(!is_trusted_ipc_sender_uri(
            "http://127.0.0.1:1108/%2f%41PI/status",
            1108,
            true
        ));
        assert!(!is_trusted_ipc_sender_uri(
            "http://127.0.0.1:1108/api",
            1108,
            true
        ));
    }

    #[test]
    fn ensure_webview_loaded_preserves_active_error_pages_on_focus_and_rebuild() {
        let err = ActiveErrorPage {
            title: "Hi0 Computer Service Stopped".to_string(),
            detail: "Check hi0-hub.log and click Retry.".to_string(),
            loaded: true,
        };
        let unloaded_err = ActiveErrorPage {
            loaded: false,
            ..err.clone()
        };
        let hub_url = "http://127.0.0.1:1108/?token=abc";

        // Healthy WebView with an active startup error page (hub_url = None) must stay untouched on focus
        assert_eq!(
            plan_ensure_webview_loaded(false, false, None, Some(&err)),
            EnsureWebViewAction::NoOp
        );
        // Healthy WebView with an active renderer-crash error page (hub_url = Some) must stay untouched on focus
        assert_eq!(
            plan_ensure_webview_loaded(false, false, Some(hub_url), Some(&err)),
            EnsureWebViewAction::NoOp
        );
        // Hidden renderer crash while error page was active (loaded = false) reloads the saved error page on restore
        assert_eq!(
            plan_ensure_webview_loaded(false, false, Some(hub_url), Some(&unloaded_err)),
            EnsureWebViewAction::LoadErrorPage {
                title: err.title.clone(),
                detail: err.detail.clone(),
            }
        );
        // Invalidated WebView during an active error state must rebuild with the saved error page
        assert_eq!(
            plan_ensure_webview_loaded(true, false, None, Some(&err)),
            EnsureWebViewAction::RebuildWithErrorPage {
                title: err.title.clone(),
                detail: err.detail.clone(),
            }
        );
        assert_eq!(
            plan_ensure_webview_loaded(true, false, Some(hub_url), Some(&err)),
            EnsureWebViewAction::RebuildWithErrorPage {
                title: err.title.clone(),
                detail: err.detail.clone(),
            }
        );

        // Without an active error page, normal Hub/boot loading and rebuild behavior is preserved
        assert_eq!(
            plan_ensure_webview_loaded(false, true, Some(hub_url), None),
            EnsureWebViewAction::NoOp
        );
        assert_eq!(
            plan_ensure_webview_loaded(false, false, Some(hub_url), None),
            EnsureWebViewAction::LoadHubUrl(hub_url.to_string())
        );
        assert_eq!(
            plan_ensure_webview_loaded(false, false, None, None),
            EnsureWebViewAction::LoadBootHtml
        );
        assert_eq!(
            plan_ensure_webview_loaded(true, false, Some(hub_url), None),
            EnsureWebViewAction::RebuildWithHubUrl(hub_url.to_string())
        );
        assert_eq!(
            plan_ensure_webview_loaded(true, false, None, None),
            EnsureWebViewAction::RebuildWithBootHtml
        );
    }

    #[test]
    fn focus_recovery_blocks_when_recovery_blocked_or_window_hidden() {
        // Blocked focus recovery must skip focus handling and auto-recovery even if window visibility has not settled
        assert!(!should_handle_window_focus(true, true));
        assert!(!should_auto_recover_webview_on_focus(
            true, true, false, false, false, true
        ));

        // Initial focus during deferred boot splash window must not eagerly build boot_html
        assert!(!should_auto_recover_webview_on_focus(
            true, false, true, false, false, false
        ));

        // Queued focus events while hidden to tray must be ignored even when recovery is not blocked
        assert!(!should_handle_window_focus(false, false));
        assert!(!should_auto_recover_webview_on_focus(
            false, false, false, false, false, true
        ));
        assert!(!should_auto_recover_webview_on_focus(
            false, false, false, false, true, false
        ));

        // Visible, unblocked window auto-recovers only when WebView needs reload or rebuild
        assert!(should_handle_window_focus(true, false));
        assert!(!should_auto_recover_webview_on_focus(
            true, false, false, true, true, false
        ));
        assert!(should_auto_recover_webview_on_focus(
            true, false, false, false, true, false
        ));
        assert!(should_auto_recover_webview_on_focus(
            true, false, false, true, false, false
        ));
        assert!(should_auto_recover_webview_on_focus(
            true, false, false, true, true, true
        ));
    }

    #[test]
    fn deferred_boot_splash_supports_direct_hub_ready_and_cold_start_timeout() {
        // Warm launch: visible window starts with webview=None and boot_splash_pending=true.
        // Initial focus does not trigger eager boot_html creation.
        assert!(!should_auto_recover_webview_on_focus(
            true, false, true, false, false, false
        ));
        // HubReady arrives before BootSplashTimeout -> builds WebView2 directly with Hub URL.
        assert_eq!(
            plan_hub_ready_webview_action(false, false),
            HubReadyWebViewAction::BuildDirect
        );
        // Subsequent BootSplashTimeout is a no-op once boot_splash_pending is cleared / hub_url is set.
        assert!(!should_build_boot_splash_on_timeout(
            false, true, true, true, false
        ));
        assert!(!should_build_boot_splash_on_timeout(
            true, true, false, true, false
        ));

        // Slow cold start: BootSplashTimeout fires while visible with no WebView, Hub URL, or error.
        assert!(should_build_boot_splash_on_timeout(
            true, true, false, false, false
        ));
        // Once splash WebView2 is built, later HubReady navigates it in-place with load_url.
        assert_eq!(
            plan_hub_ready_webview_action(true, false),
            HubReadyWebViewAction::LoadUrl
        );
        // Invalidated WebView2 still rebuilds directly with Hub URL.
        assert_eq!(
            plan_hub_ready_webview_action(true, true),
            HubReadyWebViewAction::BuildDirect
        );

        // Hidden launch or user hiding window before timeout must not spawn WebView2 in background.
        assert!(!should_build_boot_splash_on_timeout(
            false, false, false, false, false
        ));
        assert!(!should_build_boot_splash_on_timeout(
            true, false, false, false, false
        ));
        // Startup error already active suppresses boot splash creation.
        assert!(!should_build_boot_splash_on_timeout(
            true, true, false, false, true
        ));
    }

    #[test]
    fn window_reveal_suppressed_when_webview_absent_or_invalidated() {
        assert!(!should_reveal_window(false, false));
        assert!(!should_reveal_window(false, true));
        assert!(!should_reveal_window(true, true));
        assert!(should_reveal_window(true, false));
    }

    #[test]
    fn explicit_user_retry_clears_blocked_recovery_and_resets_crash_budget() {
        let now = Instant::now();
        let mut tracker = WebViewCrashTracker::new();
        for i in 0..MAX_WEBVIEW_CRASH_RELOADS {
            assert!(tracker.record_and_should_reload(now + Duration::from_secs(i as u64)));
        }
        // Exhaust crash budget
        assert!(!tracker.record_and_should_reload(now + Duration::from_secs(5)));

        // Normal tray restore while not blocked preserves crash budget
        let mut blocked = false;
        reset_webview_recovery_for_explicit_retry(&mut blocked, &mut tracker, false);
        assert!(!blocked);
        assert!(!tracker.record_and_should_reload(now + Duration::from_secs(6)));

        // After WebView2 failure blocks recovery, focus auto-recovery stays disabled until explicit retry
        blocked = true;
        assert!(!should_auto_recover_webview_on_focus(
            true, blocked, false, false, false, true
        ));

        // Explicit tray click / toggle / single-instance wake while blocked clears block and resets crash budget
        reset_webview_recovery_for_explicit_retry(&mut blocked, &mut tracker, false);
        assert!(!blocked);
        assert!(should_auto_recover_webview_on_focus(
            true, blocked, false, false, false, true
        ));
        assert!(tracker.record_and_should_reload(now + Duration::from_secs(7)));

        // Explicit tray reload / IPC retry always resets crash budget even when not blocked
        for i in 0..MAX_WEBVIEW_CRASH_RELOADS {
            let _ = tracker.record_and_should_reload(now + Duration::from_secs(8 + i as u64));
        }
        assert!(!tracker.record_and_should_reload(now + Duration::from_secs(12)));
        reset_webview_recovery_for_explicit_retry(&mut blocked, &mut tracker, true);
        assert!(!blocked);
        assert!(tracker.record_and_should_reload(now + Duration::from_secs(13)));
    }

    #[test]
    fn allows_about_blank_ipc_while_error_page_active_and_blocks_after_hub_reload() {
        let state = make_test_hub_state(1108);

        // Hub is loaded and running, then renderer crashes and shows inline error page
        {
            let mut g = state.lock().unwrap();
            g.loaded = true;
            g.webview_showing_error = true;
            assert!(!g.is_hub_displayed());
            assert!(is_trusted_ipc_sender_uri(
                "about:blank",
                g.port,
                g.is_hub_displayed()
            ));
            assert!(!is_trusted_ipc_sender_uri(
                "data:text/html,<h1>err</h1>",
                g.port,
                g.is_hub_displayed()
            ));
            // Shell error/boot surface only permits frameless window controls, Retry, and Log
            assert!(is_allowed_ipc_request(
                "about:blank",
                g.port,
                g.is_hub_displayed(),
                &IpcMessage::Retry
            ));
            assert!(is_allowed_ipc_request(
                "about:blank",
                g.port,
                g.is_hub_displayed(),
                &IpcMessage::Close
            ));
            assert!(!is_allowed_ipc_request(
                "about:blank",
                g.port,
                g.is_hub_displayed(),
                &IpcMessage::QuitForUpdate
            ));
            assert!(!is_allowed_ipc_request(
                "about:blank",
                g.port,
                g.is_hub_displayed(),
                &IpcMessage::PickFolder {
                    id: "1".to_string()
                }
            ));
            assert_eq!(
                classify_main_frame_navigation(
                    "data:text/html,<h1>err</h1>",
                    g.port,
                    g.is_hub_displayed()
                ),
                MainFrameNavPolicy::Allow
            );
            assert!(!is_trusted_media_permission_uri(
                "http://127.0.0.1:1108/",
                g.port,
                g.is_hub_displayed()
            ));
        }

        // Once the Hub reloads and the error page clears, about:blank IPC is blocked again
        {
            let mut g = state.lock().unwrap();
            g.webview_showing_error = false;
            assert!(g.is_hub_displayed());
            assert!(!is_trusted_ipc_sender_uri(
                "about:blank",
                g.port,
                g.is_hub_displayed()
            ));
            assert!(is_trusted_ipc_sender_uri(
                "http://127.0.0.1:1108/",
                g.port,
                g.is_hub_displayed()
            ));
            assert!(is_allowed_ipc_request(
                "http://127.0.0.1:1108/",
                g.port,
                g.is_hub_displayed(),
                &IpcMessage::QuitForUpdate
            ));
            assert!(is_trusted_media_permission_uri(
                "http://127.0.0.1:1108/",
                g.port,
                g.is_hub_displayed()
            ));
        }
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
            classify_main_frame_navigation("http://hi0.localhost:18123/api/status", 18123, true),
            MainFrameNavPolicy::Block
        );
        assert_eq!(
            classify_main_frame_navigation(
                "http://127.0.0.1:18123/api/mcp-app-proxy/frame/tok/index.html",
                18123,
                true
            ),
            MainFrameNavPolicy::Block
        );
        assert_eq!(
            classify_main_frame_navigation(
                "http://127.0.0.1:18123//api/mcp-app-proxy/frame/tok/index.html",
                18123,
                true
            ),
            MainFrameNavPolicy::Block
        );
        assert_eq!(
            classify_main_frame_navigation("http://127.0.0.1:18123/%61pi/status", 18123, true),
            MainFrameNavPolicy::Block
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
        let boot = boot_html("zh-Hans", false);
        assert!(boot.contains("#F9F9FA") && boot.contains("#05070A"));
        assert!(boot.contains(r#"data-theme="light""#));
        assert!(boot.contains("box-sizing: border-box;"));
        assert!(boot.contains("--accent: #3888F0;"));
        assert!(boot.contains("--accent-hover:"));
        assert!(boot.contains("--spinner-track:"));
        assert!(!boot.contains("#000000"));
        assert!(!boot.contains("backdrop-filter"));
        assert!(boot.contains("Hi0 Computer"));
        assert!(boot.contains("hi0-shell-topbar"));
        assert!(boot.contains("hi0-win-min"));
        assert!(boot.contains("hi0-win-close"));
        assert!(boot.contains("send('drag')"));
        assert!(boot.contains("send('zoom')"));
        assert!(boot.contains("send('minimize')"));
        assert!(boot.contains("send('close')"));
        assert_eq!(boot.matches("user-select: none;").count(), 2);
        assert!(boot.contains("正在启动本地服务"));
        assert!(boot.contains(r#"aria-label="最小化""#));
        assert!(boot.contains(r#"aria-label="关闭""#));

        let boot_dark = boot_html("en", true);
        assert!(boot_dark.contains(r#"data-theme="dark""#));
        assert!(boot_dark.contains("color-scheme:dark;background:#05070A;"));
        assert!(boot_dark.contains("--accent: #3888F0;"));
        assert!(boot_dark.contains("Starting local service…"));
        assert!(boot_dark.contains(r#"aria-label="Minimize""#));
        assert!(boot_dark.contains(r#"aria-label="Close""#));

        let err = startup_error_html("en", false, "Err <script>", "Detail & \"quote\"");
        assert!(err.contains("#F9F9FA") && err.contains("#0B0E13"));
        assert!(err.contains(r#"data-theme="light""#));
        assert!(err.contains("box-sizing: border-box;"));
        assert!(err.contains("--accent: #3888F0;"));
        assert!(err.contains("--accent-hover:"));
        assert!(err.contains("--spinner-track:"));
        assert!(!err.contains("#F2F5F9") && !err.contains("#0F1A26"));
        assert!(err.contains("hi0-shell-topbar"));
        assert!(err.contains("hi0-win-min"));
        assert!(err.contains("hi0-win-close"));
        assert!(err.contains("send('drag')"));
        assert!(err.contains("send('zoom')"));
        assert!(err.contains("type:'retry'"));
        // Error page text remains selectable (only .topbar sets user-select: none).
        assert_eq!(err.matches("user-select: none;").count(), 1);
        assert!(err.contains("<h1>Err &lt;script&gt;</h1>"));
        assert!(err.contains(r#"<p class="detail">Detail &amp; &quot;quote&quot;</p>"#));
        assert!(err.contains(">Retry</button>"));

        let err_dark = startup_error_html("zh-Hans", true, "Err", "Detail");
        assert!(err_dark.contains(r#"data-theme="dark""#));
        assert!(err_dark.contains("color-scheme:dark;background:#05070A;"));
        assert!(err_dark.contains("--accent: #3888F0;"));
        assert!(err_dark.contains(">重试启动</button>"));

        // Bridge parity & early theme bootstrap assertions
        assert!(NATIVE_BRIDGE_INIT_SCRIPT.contains("platform: 'windows'"));
        assert!(NATIVE_BRIDGE_INIT_SCRIPT.contains("requestAttention:"));
        assert!(NATIVE_BRIDGE_INIT_SCRIPT.contains("minimizeWindow:"));
        assert!(NATIVE_BRIDGE_INIT_SCRIPT.contains("closeWindow:"));
        assert!(NATIVE_BRIDGE_INIT_SCRIPT.contains("localStorage.getItem('hi0.theme')"));
        assert!(NATIVE_BRIDGE_INIT_SCRIPT.contains("dataset.theme"));
        assert!(NATIVE_BRIDGE_INIT_SCRIPT.contains("dataset.hi0Theme"));
        assert!(NATIVE_BRIDGE_INIT_SCRIPT.contains("style.colorScheme"));
    }

    #[test]
    fn persists_and_resolves_theme_preference_and_webview_canvas_colors() {
        assert_eq!(
            ThemePreference::parse("light"),
            Some(ThemePreference::Light)
        );
        assert_eq!(
            ThemePreference::parse(" DARK \n"),
            Some(ThemePreference::Dark)
        );
        assert_eq!(
            ThemePreference::parse("System"),
            Some(ThemePreference::System)
        );
        assert_eq!(ThemePreference::parse("invalid"), None);
        assert_eq!(ThemePreference::parse(""), None);

        assert!(!ThemePreference::Light.resolve_is_dark(true));
        assert!(!ThemePreference::Light.resolve_is_dark(false));
        assert!(ThemePreference::Dark.resolve_is_dark(false));
        assert!(ThemePreference::Dark.resolve_is_dark(true));
        assert!(ThemePreference::System.resolve_is_dark(true));
        assert!(!ThemePreference::System.resolve_is_dark(false));

        assert_eq!(
            ThemePreference::webview_background_rgba(true),
            (0x05, 0x07, 0x0A, 0xFF)
        );
        assert_eq!(
            ThemePreference::webview_background_rgba(false),
            (0xF9, 0xF9, 0xFA, 0xFF)
        );

        let base = std::env::temp_dir().join(format!("hi0-theme-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        let pref_path = base.join("theme-preference");

        // Missing file returns None
        assert_eq!(load_persisted_theme_preference_from(&pref_path), None);

        // Save and reload each preference
        for pref in [
            ThemePreference::Dark,
            ThemePreference::Light,
            ThemePreference::System,
        ] {
            save_theme_preference_to(&pref_path, pref).unwrap();
            assert_eq!(load_persisted_theme_preference_from(&pref_path), Some(pref));
        }

        // Corrupt file returns None
        std::fs::write(&pref_path, "corrupt-value").unwrap();
        assert_eq!(load_persisted_theme_preference_from(&pref_path), None);

        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn plans_hub_crash_restarts_with_backoff_then_error() {
        assert_eq!(
            plan_hub_crash_recovery(0),
            HubCrashAction::Restart {
                attempt: 1,
                delay: Duration::from_millis(800),
            }
        );
        assert_eq!(
            plan_hub_crash_recovery(1),
            HubCrashAction::Restart {
                attempt: 2,
                delay: Duration::from_millis(1600),
            }
        );
        assert_eq!(
            plan_hub_crash_recovery(2),
            HubCrashAction::Restart {
                attempt: 3,
                delay: Duration::from_millis(2400),
            }
        );
        assert_eq!(plan_hub_crash_recovery(3), HubCrashAction::ShowError);
        assert_eq!(plan_hub_crash_recovery(9), HubCrashAction::ShowError);
    }

    #[test]
    fn guards_new_window_requests_and_webview_crash_loops() {
        assert_eq!(
            classify_new_window_request("https://docs.example.com/guide", 1108),
            NewWindowPolicy::OpenExternal
        );
        assert_eq!(
            classify_new_window_request("http://127.0.0.1:1108/", 1108),
            NewWindowPolicy::OpenExternal
        );
        assert_eq!(
            classify_new_window_request("http://127.0.0.1:1108/api/status", 1108),
            NewWindowPolicy::Block
        );
        assert_eq!(
            classify_new_window_request("http://hi0.localhost:1108/%61pi/status", 1108),
            NewWindowPolicy::Block
        );
        assert_eq!(
            classify_new_window_request("javascript:alert(1)", 1108),
            NewWindowPolicy::Block
        );
        assert_eq!(
            classify_new_window_request("file:///C:/Windows/win.ini", 1108),
            NewWindowPolicy::Block
        );

        assert!(is_trusted_media_permission_uri(
            "http://127.0.0.1:1108/",
            1108,
            true
        ));
        assert!(is_trusted_media_permission_uri(
            "http://localhost:1108/?sessionToken=abc",
            1108,
            true
        ));
        assert!(!is_trusted_media_permission_uri(
            "http://127.0.0.1:1108/",
            1108,
            false
        ));
        assert!(!is_trusted_media_permission_uri(
            "http://127.0.0.1:1108/api/space/file",
            1108,
            true
        ));
        assert!(!is_trusted_media_permission_uri(
            "http://127.0.0.1:51234/",
            1108,
            true
        ));
        assert!(!is_trusted_media_permission_uri(
            "https://evil.example.com/",
            1108,
            true
        ));

        let mut tracker = WebViewCrashTracker::new();
        let t0 = Instant::now();
        assert!(tracker.record_and_should_reload(t0));
        assert!(tracker.record_and_should_reload(t0 + Duration::from_secs(2)));
        assert!(tracker.record_and_should_reload(t0 + Duration::from_secs(4)));
        // 4th crash within 30s trips crash-loop guard
        assert!(!tracker.record_and_should_reload(t0 + Duration::from_secs(6)));
        // After window expires, auto-reload recovers cleanly
        assert!(tracker.record_and_should_reload(t0 + Duration::from_secs(40)));
        tracker.reset();
        assert!(tracker.record_and_should_reload(t0 + Duration::from_secs(41)));
    }

    #[test]
    fn resolves_hi0_data_dir_and_system_tool_paths() {
        let fallback = Path::new("/tmp/default-hi0");
        assert_eq!(
            resolve_space_config_path(Some("  /custom/hi0-data  "), fallback),
            Path::new("/custom/hi0-data").join("space.json")
        );
        assert_eq!(
            resolve_space_config_path(Some("   "), fallback),
            fallback.join("space.json")
        );
        assert_eq!(
            resolve_space_config_path(None, fallback),
            fallback.join("space.json")
        );

        let rundll = system32_exe("rundll32.exe");
        let ps = system_powershell_exe();
        assert!(
            rundll.to_string_lossy().ends_with("System32/rundll32.exe")
                || rundll.to_string_lossy().ends_with(r"System32\rundll32.exe")
        );
        assert!(
            ps.to_string_lossy()
                .ends_with("WindowsPowerShell/v1.0/powershell.exe")
                || ps
                    .to_string_lossy()
                    .ends_with(r"WindowsPowerShell\v1.0\powershell.exe")
        );
    }

    #[test]
    fn parses_shell_wake_commands_and_respects_session_dismissal() {
        let passive_line = format!(
            "{HI0_SHELL_CMD_PREFIX}{{\"action\":\"show_window\",\"focus\":false,\"force\":false,\"reason\":\"work\",\"sessionKey\":\"sess-1\"}}\n"
        );
        let passive = parse_shell_wake_command(&passive_line).expect("should parse passive wake");
        assert_eq!(
            passive,
            ShellWakeCommand {
                action: "show_window".to_string(),
                focus: false,
                force: false,
                reason: Some("work".to_string()),
                session_key: Some("sess-1".to_string()),
            }
        );

        assert!(parse_shell_wake_command("[hi0-hub] normal log line\n").is_none());
        assert!(parse_shell_wake_command(&format!(
            "{HI0_SHELL_CMD_PREFIX}{{\"action\":\"other\"}}"
        ))
        .is_none());
        assert!(parse_shell_wake_command(&format!("{HI0_SHELL_CMD_PREFIX}not-json")).is_none());

        // Passive wake: no-op when already visible & not minimized
        assert!(!should_apply_shell_wake(&passive, true, false, false, None));
        // Passive wake: wakes when hidden or minimized
        assert!(should_apply_shell_wake(&passive, false, false, false, None));
        assert!(should_apply_shell_wake(&passive, true, true, false, None));
        // Passive wake: respects manual dismissal for the same sessionKey
        assert!(!should_apply_shell_wake(
            &passive,
            false,
            false,
            true,
            Some("sess-1")
        ));
        // Passive wake: wakes again for a different sessionKey
        assert!(should_apply_shell_wake(
            &passive,
            false,
            false,
            true,
            Some("sess-0")
        ));

        // Forced takeover wake overrides both visible and dismissed states
        let forced = ShellWakeCommand {
            action: "show_window".to_string(),
            focus: true,
            force: true,
            reason: Some("takeover".to_string()),
            session_key: Some("sess-1".to_string()),
        };
        assert!(should_apply_shell_wake(
            &forced,
            false,
            false,
            true,
            Some("sess-1")
        ));
        assert!(should_apply_shell_wake(&forced, true, false, false, None));
    }

    #[test]
    fn clamps_and_centers_initial_window_bounds_across_dpis_and_monitors() {
        // 1920x1080 at 100% DPI (40px taskbar -> 1920x1040 work area): preserves default 1360x880
        let fhd_100 = compute_initial_window_bounds(
            MonitorWorkArea {
                x: 0,
                y: 0,
                width: 1920,
                height: 1040,
            },
            1.0,
        );
        assert_eq!(
            fhd_100,
            InitialWindowBounds {
                inner_size: PhysicalSize::new(1360, 880),
                min_inner_size: PhysicalSize::new(960, 640),
                outer_position: PhysicalPosition::new(280, 80),
            }
        );

        // 1920x1080 at 125% DPI (50px taskbar -> 1920x1030 work area): 1700x1100 clamps height to 1030
        let fhd_125 = compute_initial_window_bounds(
            MonitorWorkArea {
                x: 0,
                y: 0,
                width: 1920,
                height: 1030,
            },
            1.25,
        );
        assert_eq!(
            fhd_125,
            InitialWindowBounds {
                inner_size: PhysicalSize::new(1700, 1030),
                min_inner_size: PhysicalSize::new(1200, 800),
                outer_position: PhysicalPosition::new(110, 0),
            }
        );

        // 1920x1080 at 150% DPI (60px taskbar -> 1920x1020 work area): 2040x1320 clamps to 1920x1020
        let fhd_150 = compute_initial_window_bounds(
            MonitorWorkArea {
                x: 0,
                y: 0,
                width: 1920,
                height: 1020,
            },
            1.5,
        );
        assert_eq!(
            fhd_150,
            InitialWindowBounds {
                inner_size: PhysicalSize::new(1920, 1020),
                min_inner_size: PhysicalSize::new(1440, 960),
                outer_position: PhysicalPosition::new(0, 0),
            }
        );

        // 1920x1080 at 175% DPI (70px taskbar -> 1920x1010 work area): min height 1120 clamps to 1010
        let fhd_175 = compute_initial_window_bounds(
            MonitorWorkArea {
                x: 0,
                y: 0,
                width: 1920,
                height: 1010,
            },
            1.75,
        );
        assert_eq!(
            fhd_175,
            InitialWindowBounds {
                inner_size: PhysicalSize::new(1920, 1010),
                min_inner_size: PhysicalSize::new(1680, 1010),
                outer_position: PhysicalPosition::new(0, 0),
            }
        );

        // Compact 1366x768 at 100% DPI (40px taskbar -> 1366x728 work area): height clamps to 728
        let compact = compute_initial_window_bounds(
            MonitorWorkArea {
                x: 0,
                y: 0,
                width: 1366,
                height: 728,
            },
            1.0,
        );
        assert_eq!(
            compact,
            InitialWindowBounds {
                inner_size: PhysicalSize::new(1360, 728),
                min_inner_size: PhysicalSize::new(960, 640),
                outer_position: PhysicalPosition::new(3, 0),
            }
        );

        // Secondary monitor to the left of primary with negative origin and top taskbar offset
        let secondary_left = compute_initial_window_bounds(
            MonitorWorkArea {
                x: -1920,
                y: 40,
                width: 1920,
                height: 1040,
            },
            1.0,
        );
        assert_eq!(
            secondary_left,
            InitialWindowBounds {
                inner_size: PhysicalSize::new(1360, 880),
                min_inner_size: PhysicalSize::new(960, 640),
                outer_position: PhysicalPosition::new(-1640, 120),
            }
        );

        // Secondary monitor with negative origin at 150% DPI stays pinned to its negative origin
        let secondary_scaled = compute_initial_window_bounds(
            MonitorWorkArea {
                x: -1920,
                y: -1080,
                width: 1920,
                height: 1020,
            },
            1.5,
        );
        assert_eq!(
            secondary_scaled,
            InitialWindowBounds {
                inner_size: PhysicalSize::new(1920, 1020),
                min_inner_size: PhysicalSize::new(1440, 960),
                outer_position: PhysicalPosition::new(-1920, -1080),
            }
        );

        // Non-positive or non-finite scale factor falls back safely to 1.0
        assert_eq!(
            compute_initial_window_bounds(
                MonitorWorkArea {
                    x: 0,
                    y: 0,
                    width: 1920,
                    height: 1040,
                },
                0.0,
            ),
            fhd_100
        );
        assert_eq!(
            compute_initial_window_bounds(
                MonitorWorkArea {
                    x: 0,
                    y: 0,
                    width: 1920,
                    height: 1040,
                },
                f64::NAN,
            ),
            fhd_100
        );
    }

    #[test]
    fn classifies_win32_end_session_restart_manager_messages() {
        use crate::win32::{
            classify_end_session, EndSessionAction, EndSessionReason, ENDSESSION_CLOSEAPP_FLAG,
            ENDSESSION_CRITICAL_FLAG, ENDSESSION_LOGOFF_FLAG,
        };

        // Cancelled end-session (wParam == 0) must be ignored so app stays running
        assert_eq!(
            classify_end_session(false, ENDSESSION_CLOSEAPP_FLAG),
            EndSessionAction::Ignore
        );
        assert_eq!(classify_end_session(false, 0), EndSessionAction::Ignore);

        // Windows Restart Manager close-app request triggers graceful shutdown
        assert_eq!(
            classify_end_session(true, ENDSESSION_CLOSEAPP_FLAG),
            EndSessionAction::GracefulShutdown(EndSessionReason {
                close_app: true,
                critical: false,
                logoff: false,
                raw_flags: ENDSESSION_CLOSEAPP_FLAG,
            })
        );

        // Critical Restart Manager / OS logoff flags are preserved accurately
        let combined = ENDSESSION_CLOSEAPP_FLAG | ENDSESSION_CRITICAL_FLAG | ENDSESSION_LOGOFF_FLAG;
        assert_eq!(
            classify_end_session(true, combined),
            EndSessionAction::GracefulShutdown(EndSessionReason {
                close_app: true,
                critical: true,
                logoff: true,
                raw_flags: combined,
            })
        );

        // Standard OS shutdown (lParam == 0, wParam != 0) also triggers graceful shutdown
        assert_eq!(
            classify_end_session(true, 0),
            EndSessionAction::GracefulShutdown(EndSessionReason {
                close_app: false,
                critical: false,
                logoff: false,
                raw_flags: 0,
            })
        );
    }

    #[test]
    fn end_session_teardown_shuts_down_hub_once_and_is_idempotent() {
        use crate::win32::{EndSessionReason, ENDSESSION_CLOSEAPP_FLAG};

        let hub_state = make_test_hub_state(18129);
        let spawn_lock = Mutex::new(());
        let terminating = AtomicBool::new(false);

        let transition = ensure_hub_child_started(
            &hub_state,
            &spawn_lock,
            &terminating,
            None,
            |_port, _token| Ok(spawn_dummy_long_lived_child()),
            |_stdout| {},
        )
        .expect("initial spawn should succeed");
        let gen1 = match transition {
            HubSpawnTransition::Spawned { generation, .. } => generation,
            other => panic!("expected Spawned, got {other:?}"),
        };
        {
            let mut g = hub_state.lock().unwrap();
            g.loaded = true;
            assert!(g.child.is_some());
            assert!(g.job.is_some());
            assert!(g.shell_owns_hub);
        }

        let reason = EndSessionReason {
            close_app: true,
            critical: false,
            logoff: false,
            raw_flags: ENDSESSION_CLOSEAPP_FLAG,
        };

        // First call claims termination, stops the Hub child, and drops the Job Object
        assert!(run_end_session_teardown(reason, &hub_state, &terminating));
        assert!(terminating.load(Ordering::SeqCst));
        let gen_after_first = {
            let g = hub_state.lock().unwrap();
            assert!(g.child.is_none());
            assert!(g.job.is_none());
            assert!(!g.loaded);
            assert!(!g.shell_owns_hub);
            assert_eq!(g.hub_generation, gen1.wrapping_add(1));
            g.hub_generation
        };

        // Duplicate call (e.g. queued UserEvent::EndSession or repeated WM_ENDSESSION) is a no-op
        assert!(!run_end_session_teardown(reason, &hub_state, &terminating));
        assert_eq!(hub_state.lock().unwrap().hub_generation, gen_after_first);
    }

    #[test]
    fn end_session_teardown_is_noop_when_already_terminating() {
        use crate::win32::{EndSessionReason, ENDSESSION_LOGOFF_FLAG};

        let hub_state = make_test_hub_state(18130);
        let terminating = AtomicBool::new(true);
        let initial_gen = hub_state.lock().unwrap().hub_generation;

        let reason = EndSessionReason {
            close_app: false,
            critical: false,
            logoff: true,
            raw_flags: ENDSESSION_LOGOFF_FLAG,
        };

        assert!(!run_end_session_teardown(reason, &hub_state, &terminating));
        assert!(terminating.load(Ordering::SeqCst));
        assert_eq!(hub_state.lock().unwrap().hub_generation, initial_gen);
    }

    #[test]
    fn end_session_wparam_zero_ignores_and_keeps_hub_running() {
        use crate::win32::{classify_end_session, EndSessionAction, ENDSESSION_CLOSEAPP_FLAG};

        let hub_state = make_test_hub_state(18131);
        let spawn_lock = Mutex::new(());
        let terminating = AtomicBool::new(false);

        let transition = ensure_hub_child_started(
            &hub_state,
            &spawn_lock,
            &terminating,
            None,
            |_port, _token| Ok(spawn_dummy_long_lived_child()),
            |_stdout| {},
        )
        .expect("initial spawn should succeed");
        let gen1 = match transition {
            HubSpawnTransition::Spawned { generation, .. } => generation,
            other => panic!("expected Spawned, got {other:?}"),
        };

        // Simulate WM_ENDSESSION with wParam == 0 (aborted session end)
        let action = classify_end_session(false, ENDSESSION_CLOSEAPP_FLAG);
        assert_eq!(action, EndSessionAction::Ignore);
        if let EndSessionAction::GracefulShutdown(reason) = action {
            run_end_session_teardown(reason, &hub_state, &terminating);
        }

        assert!(!terminating.load(Ordering::SeqCst));
        {
            let g = hub_state.lock().unwrap();
            assert!(g.child.is_some());
            assert!(g.job.is_some());
            assert_eq!(g.hub_generation, gen1);
        }

        // Clean up dummy child before test finishes
        shutdown_hub(&hub_state);
    }

    fn spawn_dummy_long_lived_child() -> Child {
        #[cfg(windows)]
        {
            Command::new(system32_exe("ping.exe"))
                .args(["-n", "30", "127.0.0.1"])
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(Stdio::null())
                .spawn()
                .expect("failed to spawn dummy ping child")
        }
        #[cfg(not(windows))]
        {
            Command::new("sh")
                .args(["-c", "cat >/dev/null"])
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(Stdio::null())
                .spawn()
                .expect("failed to spawn dummy sh child")
        }
    }

    fn make_test_hub_state(port: u16) -> Arc<Mutex<HubState>> {
        Arc::new(Mutex::new(HubState {
            port,
            child: None,
            loaded: false,
            webview_showing_error: false,
            job: JobObjectGuard::new(),
            session_token: "test-token-123".to_string(),
            has_external_token: false,
            shell_owns_hub: false,
            restart_attempts: 0,
            hub_generation: 0,
            listening_signal: Arc::new(HubListeningSignal::new()),
        }))
    }

    #[test]
    fn build_hub_process_command_sets_strict_hub_port_flag() {
        let rt = ResolvedRuntime {
            root: PathBuf::from("/tmp/hi0-root"),
            cli_path: PathBuf::from("/tmp/hi0-root/packages/wland-hub/dist/cli.js"),
            node_path: PathBuf::from("/tmp/hi0-root/node"),
            static_dir: Some(PathBuf::from("/tmp/hi0-root/apps/space-console/dist")),
            mcp_stdio_path: None,
        };
        let cmd = build_hub_process_command(&rt, 18123, "secret-token");
        let envs: Vec<(String, Option<String>)> = cmd
            .get_envs()
            .map(|(k, v)| {
                (
                    k.to_string_lossy().into_owned(),
                    v.map(|val| val.to_string_lossy().into_owned()),
                )
            })
            .collect();
        assert!(envs.contains(&("HI0_HUB_PORT".to_string(), Some("18123".to_string()))));
        assert!(envs.contains(&("HI0_HUB_PORT_STRICT".to_string(), Some("1".to_string()))));
        assert!(envs.contains(&(
            "HI0_HUB_SESSION_TOKEN".to_string(),
            Some("secret-token".to_string())
        )));
        assert!(envs.contains(&("HI0_PARENT_STDIN_WATCH".to_string(), Some("1".to_string()))));
    }

    #[test]
    fn stop_hub_for_restart_terminates_child_and_preserves_job_object() {
        let hub_state = make_test_hub_state(18124);
        let spawn_lock = Mutex::new(());
        let terminating = AtomicBool::new(false);

        let transition = ensure_hub_child_started(
            &hub_state,
            &spawn_lock,
            &terminating,
            None,
            |_port, _token| Ok(spawn_dummy_long_lived_child()),
            |_stdout| {},
        )
        .expect("initial spawn should succeed");
        let gen1 = match transition {
            HubSpawnTransition::Spawned { generation, .. } => generation,
            other => panic!("expected Spawned, got {other:?}"),
        };
        assert_eq!(gen1, 1);

        {
            let mut g = hub_state.lock().unwrap();
            g.loaded = true;
            assert!(g.child.is_some());
            assert!(g.shell_owns_hub);
            assert!(g.job.is_some());
        }

        // Stale generation check must be a no-op so an older timeout never kills a newer child
        assert_eq!(
            stop_hub_for_restart_if_generation(&hub_state, Some(gen1.wrapping_add(99))),
            None
        );
        assert!(hub_state.lock().unwrap().child.is_some());

        let gen2 = stop_hub_for_restart_if_generation(&hub_state, None)
            .expect("unconditional restart stop");
        assert_eq!(gen2, gen1.wrapping_add(1));
        {
            let g = hub_state.lock().unwrap();
            assert!(g.child.is_none());
            assert!(!g.shell_owns_hub);
            assert!(!g.loaded);
            // JobObjectGuard must stay intact across in-session restarts
            assert!(g.job.is_some());
        }

        // Full shutdown still drops JobObjectGuard
        shutdown_hub(&hub_state);
        assert!(hub_state.lock().unwrap().job.is_none());
    }

    #[test]
    fn concurrent_bootstrap_spawns_only_one_hub_child() {
        let hub_state = make_test_hub_state(0);
        // Bind an ephemeral port and immediately drop it to get a free port
        let free_port = {
            let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
            listener.local_addr().unwrap().port()
        };
        hub_state.lock().unwrap().port = free_port;

        let spawn_lock = Arc::new(Mutex::new(()));
        let terminating = Arc::new(AtomicBool::new(false));
        let spawn_count = Arc::new(AtomicUsize::new(0));
        let barrier = Arc::new(Barrier::new(2));

        let mut handles = Vec::new();
        for _ in 0..2 {
            let state = Arc::clone(&hub_state);
            let s_lock = Arc::clone(&spawn_lock);
            let term = Arc::clone(&terminating);
            let count = Arc::clone(&spawn_count);
            let bar = Arc::clone(&barrier);
            handles.push(thread::spawn(move || {
                bar.wait();
                ensure_hub_child_started(
                    &state,
                    &s_lock,
                    &term,
                    None,
                    |_port, _token| {
                        count.fetch_add(1, Ordering::SeqCst);
                        // Hold briefly inside the synchronized spawn to widen any potential race
                        thread::sleep(Duration::from_millis(50));
                        Ok(spawn_dummy_long_lived_child())
                    },
                    |_stdout| {},
                )
                .expect("ensure_hub_child_started should succeed")
            }));
        }

        let results: Vec<HubSpawnTransition> =
            handles.into_iter().map(|h| h.join().unwrap()).collect();
        assert_eq!(spawn_count.load(Ordering::SeqCst), 1);

        let spawned = results
            .iter()
            .filter(|r| matches!(r, HubSpawnTransition::Spawned { .. }))
            .count();
        let reused = results
            .iter()
            .filter(|r| matches!(r, HubSpawnTransition::ReusedRunning { .. }))
            .count();
        assert_eq!(spawned, 1);
        assert_eq!(reused, 1);

        shutdown_hub(&hub_state);
    }

    #[test]
    fn forced_restart_picks_fresh_free_port_when_previous_port_is_occupied() {
        // Hold a local port to simulate another process occupying the previous port
        let blocker = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let occupied_port = blocker.local_addr().unwrap().port();

        let hub_state = make_test_hub_state(occupied_port);
        let spawn_lock = Mutex::new(());
        let terminating = AtomicBool::new(false);

        // Start an initial child, then force a restart while `occupied_port` is held
        let first = ensure_hub_child_started(
            &hub_state,
            &spawn_lock,
            &terminating,
            None,
            |_port, _token| Ok(spawn_dummy_long_lived_child()),
            |_stdout| {},
        )
        .expect("initial spawn should succeed");
        let first_gen = match first {
            HubSpawnTransition::Spawned { generation, .. } => generation,
            other => panic!("expected Spawned, got {other:?}"),
        };

        // Simulate the old port becoming occupied again right before retry
        hub_state.lock().unwrap().port = occupied_port;
        let after_stop_gen = stop_hub_for_restart_if_generation(&hub_state, None)
            .expect("unconditional restart stop");
        assert!(after_stop_gen > first_gen);

        let second = ensure_hub_child_started(
            &hub_state,
            &spawn_lock,
            &terminating,
            Some(after_stop_gen),
            |port, _token| {
                assert_ne!(port, occupied_port);
                Ok(spawn_dummy_long_lived_child())
            },
            |_stdout| {},
        )
        .expect("restart spawn should succeed");

        match second {
            HubSpawnTransition::Spawned {
                generation, port, ..
            } => {
                assert_eq!(generation, after_stop_gen.wrapping_add(1));
                assert_ne!(port, occupied_port);
                assert_eq!(hub_state.lock().unwrap().port, port);
            }
            other => panic!("expected Spawned on fresh port, got {other:?}"),
        }

        drop(blocker);
        shutdown_hub(&hub_state);
    }

    fn spawn_dummy_long_lived_child_with_stderr(stderr: Stdio) -> Child {
        #[cfg(windows)]
        {
            Command::new(system32_exe("ping.exe"))
                .args(["-n", "30", "127.0.0.1"])
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(stderr)
                .spawn()
                .expect("failed to spawn dummy ping child")
        }
        #[cfg(not(windows))]
        {
            Command::new("sh")
                .args(["-c", "cat >/dev/null"])
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(stderr)
                .spawn()
                .expect("failed to spawn dummy sh child")
        }
    }

    #[test]
    fn hub_state_remains_unlocked_during_in_flight_spawn() {
        let hub_state = make_test_hub_state(0);
        let free_port = {
            let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
            listener.local_addr().unwrap().port()
        };
        hub_state.lock().unwrap().port = free_port;

        let spawn_lock = Arc::new(Mutex::new(()));
        let terminating = Arc::new(AtomicBool::new(false));
        let (entered_tx, entered_rx) = std::sync::mpsc::channel::<()>();
        let stdout_saw_unlocked = Arc::new(AtomicBool::new(false));

        let state_bg = Arc::clone(&hub_state);
        let s_lock_bg = Arc::clone(&spawn_lock);
        let term_bg = Arc::clone(&terminating);
        let state_for_stdout = Arc::clone(&hub_state);
        let stdout_unlocked_flag = Arc::clone(&stdout_saw_unlocked);

        let handle = thread::spawn(move || {
            ensure_hub_child_started(
                &state_bg,
                &s_lock_bg,
                &term_bg,
                None,
                |_port, _token| {
                    let _ = entered_tx.send(());
                    thread::sleep(Duration::from_millis(120));
                    Ok(spawn_dummy_long_lived_child())
                },
                |_stdout| {
                    // `on_stdout` must run after `hub_state` is released.
                    if let Ok(_guard) = state_for_stdout.try_lock() {
                        stdout_unlocked_flag.store(true, Ordering::SeqCst);
                    }
                },
            )
            .expect("spawn should succeed")
        });

        // Wait until `spawn_fn` is actively sleeping, then verify a UI-like reader acquires
        // `hub_state.lock()` immediately (< 10ms) instead of stalling for the 120ms spawn.
        entered_rx.recv().unwrap();
        let started = Instant::now();
        let guard = hub_state.lock().unwrap();
        let elapsed = started.elapsed();
        assert_eq!(guard.port, free_port);
        drop(guard);

        assert!(
            elapsed < Duration::from_millis(10),
            "hub_state.lock() stalled for {:?} while spawn_fn was running",
            elapsed
        );
        println!("hub_state.lock() latency during 120ms spawn_fn: {elapsed:?}");

        let transition = handle.join().unwrap();
        assert!(matches!(transition, HubSpawnTransition::Spawned { .. }));
        assert!(
            stdout_saw_unlocked.load(Ordering::SeqCst),
            "on_stdout was invoked while hub_state was still locked"
        );

        shutdown_hub(&hub_state);
    }

    #[test]
    fn abort_in_flight_spawn_terminates_child_when_generation_advances_or_terminating() {
        use std::io::Read;

        // Case 1: `hub_generation` advances (e.g. Retry / restart) while `spawn_fn` is in flight.
        {
            let hub_state = make_test_hub_state(0);
            let free_port = {
                let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
                listener.local_addr().unwrap().port()
            };
            hub_state.lock().unwrap().port = free_port;

            let spawn_lock = Arc::new(Mutex::new(()));
            let terminating = Arc::new(AtomicBool::new(false));
            let (entered_tx, entered_rx) = std::sync::mpsc::channel::<()>();
            let (resume_tx, resume_rx) = std::sync::mpsc::channel::<()>();
            let (mut pipe_rx, pipe_tx) = std::io::pipe().unwrap();
            let stdout_called = Arc::new(AtomicBool::new(false));

            let state_bg = Arc::clone(&hub_state);
            let s_lock_bg = Arc::clone(&spawn_lock);
            let term_bg = Arc::clone(&terminating);
            let stdout_flag = Arc::clone(&stdout_called);

            let handle = thread::spawn(move || {
                ensure_hub_child_started(
                    &state_bg,
                    &s_lock_bg,
                    &term_bg,
                    None,
                    |_port, _token| {
                        let _ = entered_tx.send(());
                        resume_rx.recv().unwrap();
                        Ok(spawn_dummy_long_lived_child_with_stderr(Stdio::from(
                            pipe_tx,
                        )))
                    },
                    |_stdout| {
                        stdout_flag.store(true, Ordering::SeqCst);
                    },
                )
                .expect("spawn should return Ok(Aborted)")
            });

            entered_rx.recv().unwrap();
            let new_gen = stop_hub_for_restart_if_generation(&hub_state, None)
                .expect("restart should advance generation while spawn is in flight");
            let _ = resume_tx.send(());

            let transition = handle.join().unwrap();
            assert_eq!(transition, HubSpawnTransition::Aborted);
            assert!(
                !stdout_called.load(Ordering::SeqCst),
                "on_stdout must not run for an aborted spawn"
            );
            {
                let g = hub_state.lock().unwrap();
                assert!(g.child.is_none());
                assert!(!g.shell_owns_hub);
                assert_eq!(g.hub_generation, new_gen);
            }

            // Confirm the aborted child process actually exited (write end of stderr pipe closed).
            let (eof_tx, eof_rx) = std::sync::mpsc::channel::<()>();
            let reader = thread::spawn(move || {
                let mut buf = Vec::new();
                let _ = pipe_rx.read_to_end(&mut buf);
                let _ = eof_tx.send(());
            });
            eof_rx
                .recv_timeout(Duration::from_secs(2))
                .expect("aborted child process should be terminated and close stderr pipe");
            reader.join().unwrap();
            shutdown_hub(&hub_state);
        }

        // Case 2: `terminating` becomes true while `spawn_fn` is in flight.
        {
            let hub_state = make_test_hub_state(0);
            let free_port = {
                let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
                listener.local_addr().unwrap().port()
            };
            hub_state.lock().unwrap().port = free_port;

            let spawn_lock = Arc::new(Mutex::new(()));
            let terminating = Arc::new(AtomicBool::new(false));
            let (entered_tx, entered_rx) = std::sync::mpsc::channel::<()>();
            let (resume_tx, resume_rx) = std::sync::mpsc::channel::<()>();
            let (mut pipe_rx, pipe_tx) = std::io::pipe().unwrap();
            let stdout_called = Arc::new(AtomicBool::new(false));

            let state_bg = Arc::clone(&hub_state);
            let s_lock_bg = Arc::clone(&spawn_lock);
            let term_bg = Arc::clone(&terminating);
            let stdout_flag = Arc::clone(&stdout_called);

            let handle = thread::spawn(move || {
                ensure_hub_child_started(
                    &state_bg,
                    &s_lock_bg,
                    &term_bg,
                    None,
                    |_port, _token| {
                        let _ = entered_tx.send(());
                        resume_rx.recv().unwrap();
                        Ok(spawn_dummy_long_lived_child_with_stderr(Stdio::from(
                            pipe_tx,
                        )))
                    },
                    |_stdout| {
                        stdout_flag.store(true, Ordering::SeqCst);
                    },
                )
                .expect("spawn should return Ok(Aborted)")
            });

            entered_rx.recv().unwrap();
            terminating.store(true, Ordering::SeqCst);
            let _ = resume_tx.send(());

            let transition = handle.join().unwrap();
            assert_eq!(transition, HubSpawnTransition::Aborted);
            assert!(
                !stdout_called.load(Ordering::SeqCst),
                "on_stdout must not run for an aborted spawn"
            );
            {
                let g = hub_state.lock().unwrap();
                assert!(g.child.is_none());
                assert!(!g.shell_owns_hub);
            }

            let (eof_tx, eof_rx) = std::sync::mpsc::channel::<()>();
            let reader = thread::spawn(move || {
                let mut buf = Vec::new();
                let _ = pipe_rx.read_to_end(&mut buf);
                let _ = eof_tx.send(());
            });
            eof_rx
                .recv_timeout(Duration::from_secs(2))
                .expect("aborted child process should be terminated on shutdown");
            reader.join().unwrap();
            shutdown_hub(&hub_state);
        }
    }

    #[test]
    fn scopes_single_instance_wake_pipe_to_user_session_and_validates_payload() {
        let p1 = build_single_instance_pipe_name(1, "S-1-5-21-100-200-300-1001");
        let p2 = build_single_instance_pipe_name(2, "S-1-5-21-100-200-300-1001");
        let p3 = build_single_instance_pipe_name(1, "S-1-5-21-100-200-300-1002");
        assert!(p1.starts_with(r"\\.\pipe\Hi0ComputerWake-s1-"));
        assert_ne!(p1, p2);
        assert_ne!(p1, p3);

        // Sanitizes unexpected characters and falls back cleanly on empty identity
        let sanitized = build_single_instance_pipe_name(1, r"DOMAIN\alice..!");
        assert_eq!(sanitized, r"\\.\pipe\Hi0ComputerWake-s1-DOMAINalice");
        let fallback = build_single_instance_pipe_name(3, "   ///  ");
        assert_eq!(fallback, r"\\.\pipe\Hi0ComputerWake-s3-user");

        assert!(is_valid_wake_payload(b"WAKE\n"));
        assert!(is_valid_wake_payload(b"WAKE"));
        assert!(!is_valid_wake_payload(b""));
        assert!(!is_valid_wake_payload(b"NOOP\n"));
        assert!(!is_valid_wake_payload(&[0xff, 0xfe]));
    }

    #[test]
    fn plans_webview_failure_recovery_for_fatal_browser_and_renderer_exits() {
        // Hidden fatal browser exit invalidates controller without rebuilding invisibly
        assert_eq!(
            plan_webview_failure_action(false, true, true),
            WebViewFailureAction::InvalidateHidden
        );
        assert_eq!(
            plan_webview_failure_action(false, true, false),
            WebViewFailureAction::InvalidateHidden
        );
        // Hidden renderer crash just marks unloaded
        assert_eq!(
            plan_webview_failure_action(false, false, true),
            WebViewFailureAction::MarkUnloadedHidden
        );
        // Visible fatal browser exit rebuilds in-process within budget, else native dialog
        assert_eq!(
            plan_webview_failure_action(true, true, true),
            WebViewFailureAction::RebuildInProcess
        );
        assert_eq!(
            plan_webview_failure_action(true, true, false),
            WebViewFailureAction::ShowNativeErrorDialog
        );
        // Visible renderer exit reloads in-place within budget, else branded error page
        assert_eq!(
            plan_webview_failure_action(true, false, true),
            WebViewFailureAction::ReloadInPlace
        );
        assert_eq!(
            plan_webview_failure_action(true, false, false),
            WebViewFailureAction::ShowErrorPage
        );
    }

    #[test]
    fn pre_spawn_check_fast_spawns_on_free_port_and_probes_occupied_port() {
        // Free port must skip the HTTP /api/status probe completely
        let probe_called = AtomicBool::new(false);
        let action = decide_pre_spawn_hub_action(
            1108,
            false,
            false,
            |_port| true,
            |_port| {
                probe_called.store(true, Ordering::SeqCst);
                HubProbeResult::NotHi0
            },
        );
        assert_eq!(action, PreSpawnHubAction::FastSpawn);
        assert!(!probe_called.load(Ordering::SeqCst));

        // Occupied port with compatible Hub and no foreign auth -> reuse
        let ready_probe = HubStatusProbe {
            needs_onboarding: false,
            auth_required: false,
        };
        assert_eq!(
            decide_pre_spawn_hub_action(
                1108,
                false,
                false,
                |_port| false,
                |_port| HubProbeResult::Ready(ready_probe),
            ),
            PreSpawnHubAction::ReuseReady(ready_probe)
        );

        // Occupied port with foreign auth not owned by this shell -> reclaim
        let authed_probe = HubStatusProbe {
            needs_onboarding: false,
            auth_required: true,
        };
        assert_eq!(
            decide_pre_spawn_hub_action(
                1108,
                false,
                false,
                |_port| false,
                |_port| HubProbeResult::Ready(authed_probe),
            ),
            PreSpawnHubAction::ReclaimForeignAuth
        );

        // Occupied port with stale Hub version -> reclaim
        assert_eq!(
            decide_pre_spawn_hub_action(
                1108,
                false,
                false,
                |_port| false,
                |_port| HubProbeResult::StaleVersion {
                    found_version: Some("0.3.0".to_string()),
                },
            ),
            PreSpawnHubAction::ReclaimStaleVersion {
                found_version: Some("0.3.0".to_string()),
            }
        );

        // Occupied port with unrelated non-Hi0 process -> OccupiedByOther
        assert_eq!(
            decide_pre_spawn_hub_action(
                1108,
                false,
                false,
                |_port| false,
                |_port| HubProbeResult::NotHi0,
            ),
            PreSpawnHubAction::OccupiedByOther
        );
    }

    #[test]
    fn readiness_wait_wakes_on_listening_signal_and_falls_back_to_polling() {
        let hub_state = make_test_hub_state(18125);
        let spawn_lock = Mutex::new(());
        let terminating = AtomicBool::new(false);
        let transition = ensure_hub_child_started(
            &hub_state,
            &spawn_lock,
            &terminating,
            None,
            |_port, _token| Ok(spawn_dummy_long_lived_child()),
            |_stdout| {},
        )
        .expect("spawn should succeed");
        let gen = match transition {
            HubSpawnTransition::Spawned { generation, .. } => generation,
            other => panic!("expected Spawned, got {other:?}"),
        };

        let expected_probe = HubStatusProbe {
            needs_onboarding: false,
            auth_required: true,
        };

        // 1. Listening signal wakes readiness wait immediately without waiting for the poll interval
        let signal = Arc::clone(&hub_state.lock().unwrap().listening_signal);
        let notify_signal = Arc::clone(&signal);
        let notifier = thread::spawn(move || {
            thread::sleep(Duration::from_millis(20));
            notify_signal.notify();
        });
        let probe_calls = AtomicUsize::new(0);
        let started = Instant::now();
        let outcome = wait_for_hub_readiness(
            18125,
            Some(gen),
            &hub_state,
            &terminating,
            &signal,
            10,
            Duration::from_millis(500),
            true,
            |_port| {
                probe_calls.fetch_add(1, Ordering::SeqCst);
                Some(expected_probe)
            },
        );
        notifier.join().unwrap();
        assert_eq!(outcome, HubReadinessOutcome::Ready(expected_probe));
        assert_eq!(probe_calls.load(Ordering::SeqCst), 1);
        assert!(started.elapsed() < Duration::from_millis(250));

        // 2. Fallback timeout polling completes readiness even when no listening signal fires
        let fallback_calls = AtomicUsize::new(0);
        let fallback_outcome = wait_for_hub_readiness(
            18125,
            Some(gen),
            &hub_state,
            &terminating,
            &signal,
            5,
            Duration::from_millis(15),
            true,
            |_port| {
                let n = fallback_calls.fetch_add(1, Ordering::SeqCst) + 1;
                if n >= 3 {
                    Some(expected_probe)
                } else {
                    None
                }
            },
        );
        assert_eq!(fallback_outcome, HubReadinessOutcome::Ready(expected_probe));
        assert_eq!(fallback_calls.load(Ordering::SeqCst), 3);

        shutdown_hub(&hub_state);
    }

    #[test]
    fn readiness_wait_cancels_immediately_on_shutdown_or_generation_change() {
        let hub_state = make_test_hub_state(18126);
        let spawn_lock = Mutex::new(());
        let terminating = Arc::new(AtomicBool::new(false));
        let transition = ensure_hub_child_started(
            &hub_state,
            &spawn_lock,
            &terminating,
            None,
            |_port, _token| Ok(spawn_dummy_long_lived_child()),
            |_stdout| {},
        )
        .expect("spawn should succeed");
        let gen1 = match transition {
            HubSpawnTransition::Spawned { generation, .. } => generation,
            other => panic!("expected Spawned, got {other:?}"),
        };

        // Restarting hub increments generation and notifies the previous signal immediately
        let signal1 = Arc::clone(&hub_state.lock().unwrap().listening_signal);
        let state_for_restart = Arc::clone(&hub_state);
        let restart_thread = thread::spawn(move || {
            thread::sleep(Duration::from_millis(20));
            stop_hub_for_restart_if_generation(&state_for_restart, None)
                .expect("unconditional restart stop");
        });
        let start_restart = Instant::now();
        let restart_outcome = wait_for_hub_readiness(
            18126,
            Some(gen1),
            &hub_state,
            &terminating,
            &signal1,
            10,
            Duration::from_secs(2),
            true,
            |_port| None,
        );
        restart_thread.join().unwrap();
        assert_eq!(restart_outcome, HubReadinessOutcome::Cancelled);
        assert!(start_restart.elapsed() < Duration::from_millis(1800));

        // Shutdown cancels an active waiter immediately via terminating + signal notify
        let transition2 = ensure_hub_child_started(
            &hub_state,
            &spawn_lock,
            &terminating,
            None,
            |_port, _token| Ok(spawn_dummy_long_lived_child()),
            |_stdout| {},
        )
        .expect("second spawn should succeed");
        let gen2 = match transition2 {
            HubSpawnTransition::Spawned { generation, .. } => generation,
            other => panic!("expected Spawned, got {other:?}"),
        };
        let signal2 = Arc::clone(&hub_state.lock().unwrap().listening_signal);
        let term_bg = Arc::clone(&terminating);
        let state_for_shutdown = Arc::clone(&hub_state);
        let shutdown_thread = thread::spawn(move || {
            thread::sleep(Duration::from_millis(20));
            term_bg.store(true, Ordering::SeqCst);
            shutdown_hub(&state_for_shutdown);
        });
        let start_shutdown = Instant::now();
        let shutdown_outcome = wait_for_hub_readiness(
            18126,
            Some(gen2),
            &hub_state,
            &terminating,
            &signal2,
            10,
            Duration::from_secs(2),
            true,
            |_port| None,
        );
        shutdown_thread.join().unwrap();
        assert_eq!(shutdown_outcome, HubReadinessOutcome::Cancelled);
        assert!(start_shutdown.elapsed() < Duration::from_millis(1800));
    }

    #[test]
    fn gates_hub_restart_reset_on_sustained_60s_health_and_detects_hung_hub() {
        use super::{HubLivenessDecision, HubLivenessTracker};

        let t0 = Instant::now();
        let mut tracker = HubLivenessTracker::new();
        tracker.mark_ready(t0);

        // Healthy probes before 60s must not reset restart_attempts
        assert_eq!(
            tracker.record_probe(true, t0 + Duration::from_secs(10)),
            HubLivenessDecision::Healthy {
                should_reset_restart_attempts: false,
            }
        );
        assert_eq!(
            tracker.record_probe(true, t0 + Duration::from_secs(59)),
            HubLivenessDecision::Healthy {
                should_reset_restart_attempts: false,
            }
        );

        // At 60s of sustained health, restart counter resets once
        assert_eq!(
            tracker.record_probe(true, t0 + Duration::from_secs(60)),
            HubLivenessDecision::Healthy {
                should_reset_restart_attempts: true,
            }
        );
        assert_eq!(
            tracker.record_probe(true, t0 + Duration::from_secs(70)),
            HubLivenessDecision::Healthy {
                should_reset_restart_attempts: false,
            }
        );

        // Two consecutive failures followed by recovery clear failure streak
        let mut recovery_tracker = HubLivenessTracker::new();
        recovery_tracker.mark_ready(t0);
        assert_eq!(
            recovery_tracker.record_probe(false, t0 + Duration::from_secs(10)),
            HubLivenessDecision::ProbeFailed {
                consecutive_failures: 1,
            }
        );
        assert_eq!(
            recovery_tracker.record_probe(false, t0 + Duration::from_secs(20)),
            HubLivenessDecision::ProbeFailed {
                consecutive_failures: 2,
            }
        );
        // Recovery restarts the 60s sustained health window from t0 + 30s
        assert_eq!(
            recovery_tracker.record_probe(true, t0 + Duration::from_secs(30)),
            HubLivenessDecision::Healthy {
                should_reset_restart_attempts: false,
            }
        );
        assert_eq!(
            recovery_tracker.record_probe(true, t0 + Duration::from_secs(89)),
            HubLivenessDecision::Healthy {
                should_reset_restart_attempts: false,
            }
        );
        assert_eq!(
            recovery_tracker.record_probe(true, t0 + Duration::from_secs(90)),
            HubLivenessDecision::Healthy {
                should_reset_restart_attempts: true,
            }
        );

        // Three consecutive failures mark the Hub as hung
        let mut hung_tracker = HubLivenessTracker::new();
        hung_tracker.mark_ready(t0);
        assert_eq!(
            hung_tracker.record_probe(false, t0 + Duration::from_secs(10)),
            HubLivenessDecision::ProbeFailed {
                consecutive_failures: 1,
            }
        );
        assert_eq!(
            hung_tracker.record_probe(false, t0 + Duration::from_secs(20)),
            HubLivenessDecision::ProbeFailed {
                consecutive_failures: 2,
            }
        );
        assert_eq!(
            hung_tracker.record_probe(false, t0 + Duration::from_secs(30)),
            HubLivenessDecision::Hung
        );

        // Crash-after-boot Hub (exits within 5s after becoming ready) exhausts 3 restarts
        let mut restart_attempts = 0u32;
        for expected_attempt in 1..=3u32 {
            let mut gen_tracker = HubLivenessTracker::new();
            gen_tracker.mark_ready(t0);
            // Exits at 5s before 60s threshold -> restart_attempts is preserved
            assert_eq!(
                gen_tracker.record_probe(true, t0 + Duration::from_secs(5)),
                HubLivenessDecision::Healthy {
                    should_reset_restart_attempts: false,
                }
            );
            match plan_hub_crash_recovery(restart_attempts) {
                HubCrashAction::Restart { attempt, .. } => {
                    assert_eq!(attempt, expected_attempt);
                    restart_attempts = attempt;
                }
                HubCrashAction::ShowError => panic!("expected restart attempt {expected_attempt}"),
            }
        }
        assert_eq!(
            plan_hub_crash_recovery(restart_attempts),
            HubCrashAction::ShowError
        );
    }

    #[test]
    fn wait_child_with_timeout_kills_hung_child_and_returns_false() {
        use crate::runtime::{wait_child_with_timeout, STALE_HUB_CLEANUP_TIMEOUT};

        assert_eq!(STALE_HUB_CLEANUP_TIMEOUT, Duration::from_secs(10));

        let mut hung = spawn_dummy_long_lived_child();
        let started = Instant::now();
        let exited = wait_child_with_timeout(
            &mut hung,
            Duration::from_millis(150),
            Duration::from_millis(25),
        )
        .expect("wait_child_with_timeout should succeed");
        assert!(!exited, "hung child should time out and be killed");
        assert!(started.elapsed() < Duration::from_secs(3));
        assert!(
            hung.try_wait().expect("try_wait after kill").is_some(),
            "killed child should already be reaped"
        );
    }

    #[test]
    fn probe_hub_status_with_timeout_bounds_unresponsive_listener() {
        use crate::runtime::probe_hub_status_detailed_with_timeout;

        let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let port = listener.local_addr().unwrap().port();
        // Accept the connection and hold it open without sending a response
        let accept_thread = thread::spawn(move || {
            if let Ok((_stream, _)) = listener.accept() {
                thread::sleep(Duration::from_secs(2));
            }
        });

        let started = Instant::now();
        let result = probe_hub_status_detailed_with_timeout(port, Duration::from_millis(200));
        let elapsed = started.elapsed();

        assert_eq!(result, HubProbeResult::NotHi0);
        assert!(
            elapsed < Duration::from_secs(1),
            "probe should time out promptly, took {elapsed:?}"
        );
        let _ = accept_thread.join();
    }

    #[test]
    fn probe_hub_status_requests_api_health_and_parses_readiness_metadata() {
        use crate::runtime::probe_hub_status_detailed_with_timeout;
        use std::io::{Read, Write};

        let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let port = listener.local_addr().unwrap().port();
        let version = env!("CARGO_PKG_VERSION").to_string();

        let server_thread = thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut req_buf = [0u8; 1024];
            let n = stream.read(&mut req_buf).unwrap_or(0);
            let req_text = String::from_utf8_lossy(&req_buf[..n]).to_string();
            let body = format!(
                r#"{{"ok":true,"appVersion":"{version}","authRequired":true,"spaceInitialized":true,"vmWaylandReady":false,"control":{{"state":"AGENT_CONTROL"}},"bootstrap":{{"ready":false,"phase":"starting_vm"}}}}"#
            );
            let resp = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len()
            );
            let _ = stream.write_all(resp.as_bytes());
            req_text
        });

        let result = probe_hub_status_detailed_with_timeout(port, Duration::from_millis(900));
        let req_text = server_thread.join().unwrap();

        assert!(
            req_text.starts_with("GET /api/health HTTP/1.1\r\n"),
            "expected GET /api/health request, got: {req_text:?}"
        );
        assert_eq!(
            result,
            HubProbeResult::Ready(HubStatusProbe {
                needs_onboarding: false,
                auth_required: true,
            })
        );
    }

    #[test]
    fn vault_set_replaces_dpapi_blob_atomically_without_leaving_temp_files() {
        use super::{handle_vault_set, write_vault_blob_atomic};

        let unique = format!(
            "hi0-win-vault-atomic-{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        );
        let root = std::env::temp_dir().join(unique);
        let vault_dir = root.join("vault");
        let blob_path = vault_dir.join("gemini-api-key.dpapi");

        // Initial atomic write creates parent dir and target blob
        let code1 = handle_vault_set(&blob_path, "first-secret", |bytes| {
            let mut out = b"dpapi:".to_vec();
            out.extend_from_slice(bytes);
            Ok(out)
        });
        assert_eq!(code1, 0);
        assert_eq!(std::fs::read(&blob_path).unwrap(), b"dpapi:first-secret");

        // Atomic replacement overwrites target cleanly
        write_vault_blob_atomic(&blob_path, b"dpapi:second-secret").unwrap();
        assert_eq!(std::fs::read(&blob_path).unwrap(), b"dpapi:second-secret");

        // Failed protect must leave existing blob intact
        let code_fail = handle_vault_set(&blob_path, "third-secret", |_| {
            Err("simulated DPAPI protect failure".to_string())
        });
        assert_eq!(code_fail, 1);
        assert_eq!(std::fs::read(&blob_path).unwrap(), b"dpapi:second-secret");

        // Ensure no temporary files remain in vault directory
        let entries: Vec<String> = std::fs::read_dir(&vault_dir)
            .unwrap()
            .filter_map(|e| e.ok())
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .collect();
        assert_eq!(entries, vec!["gemini-api-key.dpapi".to_string()]);

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn vault_get_returns_exit_code_2_only_for_missing_file_and_1_for_io_or_dpapi_errors() {
        use super::handle_vault_get;

        let unique = format!(
            "hi0-win-vault-exitcodes-{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        );
        let root = std::env::temp_dir().join(unique);
        let vault_dir = root.join("vault");
        std::fs::create_dir_all(&vault_dir).unwrap();

        // 1. Missing file -> exit code 2
        let missing_path = vault_dir.join("gemini-api-key.dpapi");
        let (code_missing, data_missing) = handle_vault_get(&missing_path, |b| Ok(b.to_vec()));
        assert_eq!(code_missing, 2);
        assert!(data_missing.is_none());

        // 2. I/O error (directory at blob path) -> exit code 1 (NOT 2)
        let dir_as_blob = vault_dir.join("dir-as-blob.dpapi");
        std::fs::create_dir_all(&dir_as_blob).unwrap();
        let (code_io, data_io) = handle_vault_get(&dir_as_blob, |b| Ok(b.to_vec()));
        assert_eq!(code_io, 1);
        assert!(data_io.is_none());

        // 3. DPAPI decryption error -> exit code 1
        std::fs::write(&missing_path, b"corrupt-dpapi-blob").unwrap();
        let (code_dpapi_err, data_dpapi_err) = handle_vault_get(&missing_path, |_| {
            Err("CryptUnprotectData failed".to_string())
        });
        assert_eq!(code_dpapi_err, 1);
        assert!(data_dpapi_err.is_none());

        // 4. Successful read + decrypt -> exit code 0 with plaintext
        let (code_ok, data_ok) = handle_vault_get(&missing_path, |_| Ok(b"AIzaSyValid".to_vec()));
        assert_eq!(code_ok, 0);
        assert_eq!(data_ok.as_deref(), Some(b"AIzaSyValid".as_slice()));

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn base64_encode_decode_matches_rfc4648_and_rejects_invalid_inputs() {
        use super::{base64_decode, base64_encode};

        let vectors: &[(&[u8], &str)] = &[
            (b"", ""),
            (b"f", "Zg=="),
            (b"fo", "Zm8="),
            (b"foo", "Zm9v"),
            (b"foob", "Zm9vYg=="),
            (b"fooba", "Zm9vYmE="),
            (b"foobar", "Zm9vYmFy"),
        ];
        for (plain, encoded) in vectors {
            assert_eq!(base64_encode(plain), *encoded);
            assert_eq!(base64_decode(encoded).unwrap(), *plain);
        }

        // Round-trip all 256 byte values with surrounding whitespace
        let all_bytes: Vec<u8> = (0u8..=255u8).collect();
        let encoded_all = base64_encode(&all_bytes);
        assert_eq!(
            base64_decode(&format!("  {encoded_all}\r\n")).unwrap(),
            all_bytes
        );

        // Reject malformed length, bad chars, bad padding, and non-canonical trailing bits
        assert!(base64_decode("abc").is_err());
        assert!(base64_decode("ab*d").is_err());
        assert!(base64_decode("ab=d").is_err());
        assert!(base64_decode("Zg==Zg==").is_err());
        assert!(base64_decode("Zh==").is_err());
    }

    #[test]
    fn vault_dpapi_transform_handles_protect_unprotect_and_error_cases() {
        use super::{base64_decode, base64_encode, handle_vault_dpapi_transform};

        let master_key: Vec<u8> = (0u8..32u8).collect();
        let key_b64 = base64_encode(&master_key);

        // Protect succeeds and returns base64-encoded ciphertext
        let (protect_code, sealed_b64) = handle_vault_dpapi_transform(&key_b64, |plain| {
            assert_eq!(plain, master_key.as_slice());
            let mut out = b"sealed:".to_vec();
            out.extend(plain.iter().map(|b| b ^ 0x5a));
            Ok(out)
        });
        assert_eq!(protect_code, 0);
        let sealed_b64 = sealed_b64.expect("protect should emit base64 output");

        // Unprotect round-trips back to exact original master key bytes
        let (unprotect_code, unsealed_b64) =
            handle_vault_dpapi_transform(&format!("{sealed_b64}\n"), |cipher| {
                let body = cipher
                    .strip_prefix(b"sealed:")
                    .ok_or_else(|| "bad header".to_string())?;
                Ok(body.iter().map(|b| b ^ 0x5a).collect())
            });
        assert_eq!(unprotect_code, 0);
        let unsealed_b64 = unsealed_b64.expect("unprotect should emit base64 output");
        assert_eq!(base64_decode(&unsealed_b64).unwrap(), master_key);

        // Empty, invalid base64, DPAPI error, and empty output all fail closed with exit code 1
        assert_eq!(
            handle_vault_dpapi_transform("   ", |b| Ok(b.to_vec())),
            (1, None)
        );
        assert_eq!(
            handle_vault_dpapi_transform("not-valid-b64!", |b| Ok(b.to_vec())),
            (1, None)
        );
        assert_eq!(
            handle_vault_dpapi_transform(&key_b64, |_| Err("CryptProtectData failed".to_string())),
            (1, None)
        );
        assert_eq!(
            handle_vault_dpapi_transform(&key_b64, |_| Ok(Vec::new())),
            (1, None)
        );
    }

    #[test]
    fn try_handle_vault_cli_ignores_non_vault_args_and_rejects_unknown_actions() {
        use super::try_handle_vault_cli;

        assert_eq!(try_handle_vault_cli(&["Hi0.exe".to_string()]), None);
        assert_eq!(
            try_handle_vault_cli(&["Hi0.exe".to_string(), "--other".to_string()]),
            None
        );
        assert_eq!(
            try_handle_vault_cli(&[
                "Hi0.exe".to_string(),
                "--hi0-vault".to_string(),
                "unknown-action".to_string(),
            ]),
            Some(1)
        );
        assert_eq!(
            try_handle_vault_cli(&[
                "Hi0.exe".to_string(),
                "--hi0-vault".to_string(),
                "get".to_string(),
            ]),
            Some(1)
        );
    }
}
