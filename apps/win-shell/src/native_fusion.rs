//! Cross-platform pure core for Hi0 Native Fusion on Windows (`apps/win-shell`).
//!
//! Matches macOS `NativeFusionCore.swift`, `FusionBridgeCoordinator.swift`, and
//! `packages/protocol/src/native-fusion.ts`, using Windows top-left screen coordinates
//! (`x` increases right, `y` increases downward; `MONITORINFO::rcWork` excludes the taskbar).

#[path = "native_fusion_runtime.rs"]
pub mod runtime;
#[path = "native_fusion_win32.rs"]
pub mod win32;
#[path = "native_fusion_windows.rs"]
pub mod windows;

pub use runtime::{dispatch_ipc, init_runtime, FusionEvent};

use std::fs;
use std::path::{Path, PathBuf};

use serde_json::Value;

use crate::runtime::{app_data_dir, consume_show_window_once_marker, log_shell};

pub const DEFAULT_ORB_EDGE_INSET: f64 = 18.0;
pub const ORB_MIN_DIM: f64 = 128.0;
pub const ORB_MAX_WIDTH: f64 = 480.0;
pub const ORB_MAX_HEIGHT: f64 = 640.0;
/// Grace period (seconds) before reclaiming the hidden Layer-3 Home panel WebView2.
pub const FUSION_PANEL_HIDDEN_UNLOAD_DELAY_SECS: u64 = 60;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum FusionCorner {
    BottomRight,
    BottomLeft,
    TopLeft,
    TopRight,
}

impl FusionCorner {
    pub fn parse(raw: Option<&str>) -> Self {
        match raw.map(|s| s.trim().to_ascii_lowercase()).as_deref() {
            Some("bottom-left") => Self::BottomLeft,
            Some("top-left") => Self::TopLeft,
            Some("top-right") => Self::TopRight,
            _ => Self::BottomRight,
        }
    }

    pub const fn as_str(self) -> &'static str {
        match self {
            Self::BottomRight => "bottom-right",
            Self::BottomLeft => "bottom-left",
            Self::TopLeft => "top-left",
            Self::TopRight => "top-right",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum FusionWindowKind {
    Artifact,
    Browser,
    Wayland,
    Computer,
    Panel,
    Settings,
    Classic,
}

impl FusionWindowKind {
    pub fn parse(raw: Option<&str>) -> Self {
        match raw.map(|s| s.trim().to_ascii_lowercase()).as_deref() {
            Some("browser") => Self::Browser,
            Some("wayland") => Self::Wayland,
            Some("computer") => Self::Computer,
            Some("panel") => Self::Panel,
            Some("settings") => Self::Settings,
            Some("classic") => Self::Classic,
            _ => Self::Artifact,
        }
    }

    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Artifact => "artifact",
            Self::Browser => "browser",
            Self::Wayland => "wayland",
            Self::Computer => "computer",
            Self::Panel => "panel",
            Self::Settings => "settings",
            Self::Classic => "classic",
        }
    }

    pub const fn parks_on_close(self) -> bool {
        matches!(self, Self::Browser | Self::Wayland | Self::Computer)
    }

    pub const fn default_size(self) -> (f64, f64) {
        match self {
            Self::Computer => (1280.0, 800.0),
            Self::Browser => (1220.0, 820.0),
            Self::Settings => (880.0, 640.0),
            Self::Artifact => (1120.0, 760.0),
            Self::Panel => (1040.0, 700.0),
            Self::Wayland => (980.0, 660.0),
            Self::Classic => (1360.0, 880.0),
        }
    }
}

/// Screen rectangle in Windows top-left screen coordinates (`x` right, `y` downward).
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct FusionRect {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

impl FusionRect {
    pub const fn new(x: f64, y: f64, width: f64, height: f64) -> Self {
        Self {
            x,
            y,
            width,
            height,
        }
    }
}

/// 2D point in Windows top-left screen coordinates (`x` right, `y` downward).
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct FusionPoint {
    pub x: f64,
    pub y: f64,
}

impl FusionPoint {
    #[allow(dead_code)]
    pub const fn new(x: f64, y: f64) -> Self {
        Self { x, y }
    }
}

/// Native Fusion is the default mode unless `HI0_CLASSIC_WINDOW=1|true|yes` is explicitly set.
pub fn should_launch_native_fusion(env_classic: Option<&str>) -> bool {
    !matches!(
        env_classic
            .map(|s| s.trim().to_ascii_lowercase())
            .as_deref(),
        Some("1" | "true" | "yes")
    )
}

pub fn should_launch_native_fusion_from_env() -> bool {
    should_launch_native_fusion(std::env::var("HI0_CLASSIC_WINDOW").ok().as_deref())
}

pub fn show_classic_on_launch(requested_show_window: bool) -> bool {
    !should_launch_native_fusion_from_env()
        && (requested_show_window || consume_show_window_once_marker())
}

fn finite_or(v: f64, fallback: f64) -> f64 {
    if v.is_finite() {
        v
    } else {
        fallback
    }
}

pub fn clamp_orb_content_size(width: f64, height: f64) -> (f64, f64) {
    let w = finite_or(width, ORB_MIN_DIM)
        .clamp(ORB_MIN_DIM, ORB_MAX_WIDTH)
        .ceil();
    let h = finite_or(height, ORB_MIN_DIM)
        .clamp(ORB_MIN_DIM, ORB_MAX_HEIGHT)
        .ceil();
    (w, h)
}

/// Computes the Windows top-left screen frame (`x` right, `y` downward) for the floating orb
/// inside `visible_frame` (`MONITORINFO::rcWork`, already excluding the Windows taskbar).
/// Unlike macOS AppKit (bottom-left origin), top corners anchor at `visible_frame.y + edge_inset`
/// and bottom corners anchor at `visible_frame.y + visible_frame.height - h - edge_inset`.
pub fn compute_orb_panel_frame(
    visible_frame: FusionRect,
    corner: FusionCorner,
    content_w: f64,
    content_h: f64,
    edge_inset: f64,
) -> FusionRect {
    let inset = if edge_inset.is_finite() && edge_inset >= 0.0 {
        edge_inset
    } else {
        DEFAULT_ORB_EDGE_INSET
    };
    let vf_x = finite_or(visible_frame.x, 0.0);
    let vf_y = finite_or(visible_frame.y, 0.0);
    let vf_w = if visible_frame.width.is_finite() && visible_frame.width > 0.0 {
        visible_frame.width
    } else {
        1440.0
    };
    let vf_h = if visible_frame.height.is_finite() && visible_frame.height > 0.0 {
        visible_frame.height
    } else {
        900.0
    };
    let max_w = (vf_w - inset * 2.0).max(120.0);
    let max_h = (vf_h - inset * 2.0).max(120.0);
    let w = finite_or(content_w, 88.0).clamp(88.0, max_w);
    let h = finite_or(content_h, 88.0).clamp(88.0, max_h);

    let (raw_x, raw_y) = match corner {
        FusionCorner::TopLeft => (vf_x + inset, vf_y + inset),
        FusionCorner::TopRight => (vf_x + vf_w - w - inset, vf_y + inset),
        FusionCorner::BottomLeft => (vf_x + inset, vf_y + vf_h - h - inset),
        FusionCorner::BottomRight => (vf_x + vf_w - w - inset, vf_y + vf_h - h - inset),
    };
    let min_x = vf_x + 8.0;
    let max_x = (vf_x + vf_w - w - 8.0).max(min_x);
    let min_y = vf_y + 8.0;
    let max_y = (vf_y + vf_h - h - 8.0).max(min_y);
    FusionRect::new(raw_x.clamp(min_x, max_x), raw_y.clamp(min_y, max_y), w, h)
}

/// Snaps a Windows top-left screen point (`y` downward) to the nearest corner of `visible_frame`.
#[allow(dead_code)]
pub fn nearest_fusion_corner(point: FusionPoint, visible_frame: FusionRect) -> FusionCorner {
    let vals = [
        point.x,
        point.y,
        visible_frame.x,
        visible_frame.y,
        visible_frame.width,
        visible_frame.height,
    ];
    if !vals.iter().all(|v| v.is_finite()) {
        return FusionCorner::BottomRight;
    }
    let mid_x = visible_frame.x + visible_frame.width * 0.5;
    let mid_y = visible_frame.y + visible_frame.height * 0.5;
    match (point.x >= mid_x, point.y >= mid_y) {
        (true, true) => FusionCorner::BottomRight,
        (false, true) => FusionCorner::BottomLeft,
        (false, false) => FusionCorner::TopLeft,
        (true, false) => FusionCorner::TopRight,
    }
}

/// Formats Hi0 native window titles cleanly without symbol noise or technical jargon.
pub fn format_fusion_window_title(kind: FusionWindowKind, raw_title: &str, locale: &str) -> String {
    let trimmed = raw_title.trim();
    let is_zh = locale.trim().to_ascii_lowercase().starts_with("zh");
    let stripped = trimmed
        .strip_prefix("✦ ")
        .or_else(|| trimmed.strip_prefix('✦'))
        .map(str::trim)
        .unwrap_or(trimmed);

    match kind {
        FusionWindowKind::Panel => "Hi0".to_string(),
        FusionWindowKind::Settings => if is_zh { "Hi0 设置" } else { "Hi0 Settings" }.to_string(),
        FusionWindowKind::Computer => if is_zh {
            "Zero 的电脑"
        } else {
            "Zero's Computer"
        }
        .to_string(),
        FusionWindowKind::Browser => {
            let fallback = if is_zh {
                "Hi0 浏览器"
            } else {
                "Hi0 Browser"
            };
            if stripped.is_empty() || stripped == "Hi0 浏览器" || stripped == "Hi0 Browser" {
                fallback.to_string()
            } else if stripped.ends_with("— Hi0") {
                stripped.to_string()
            } else {
                format!("{stripped} — Hi0")
            }
        }
        FusionWindowKind::Artifact | FusionWindowKind::Wayland => {
            if stripped.is_empty() || stripped == "Hi0" {
                "Hi0".to_string()
            } else if stripped.ends_with("— Hi0") {
                stripped.to_string()
            } else {
                format!("{stripped} — Hi0")
            }
        }
        FusionWindowKind::Classic => {
            if stripped.is_empty() {
                "Hi0".to_string()
            } else {
                stripped.to_string()
            }
        }
    }
}

fn percent_decode_path(raw: &str) -> Option<String> {
    let bytes = raw.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            let hi = (*bytes.get(i + 1)? as char).to_digit(16)?;
            let lo = (*bytes.get(i + 2)? as char).to_digit(16)?;
            let b = ((hi << 4) | lo) as u8;
            if b == 0 {
                return None;
            }
            out.push(b);
            i += 3;
        } else if bytes[i] == 0 {
            return None;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).ok()
}

/// Validates a Hub-local path, rejecting `//`, `://`, `/api`, `/api/*`, traversal, backslashes,
/// percent-encoded `/api` bypasses, control chars, and non-`/` paths.
pub fn sanitize_local_path(raw: &str) -> Option<String> {
    let t = raw.trim();
    if t.is_empty()
        || !t.starts_with('/')
        || t.starts_with("//")
        || t.contains("://")
        || t.contains('\\')
        || t.bytes().any(|b| b < 0x20 || b == 0x7f)
    {
        return None;
    }
    let path_part = &t[..t.find(['?', '#']).unwrap_or(t.len())];
    let decoded = percent_decode_path(path_part)?;
    if decoded.contains('%') || decoded.contains('\\') {
        return None;
    }
    let mut first_seg: Option<String> = None;
    for seg in decoded.split('/').filter(|s| !s.is_empty() && *s != ".") {
        if seg == ".." {
            return None;
        }
        first_seg.get_or_insert_with(|| seg.to_ascii_lowercase());
    }
    if matches!(first_seg.as_deref(), Some("api")) {
        return None;
    }
    Some(t.to_string())
}

pub fn build_fusion_auth_url(
    host: &str,
    port: u16,
    token: &str,
    local_path: &str,
) -> Option<String> {
    let safe = sanitize_local_path(local_path)?;
    let tok = token.trim();
    if tok.is_empty() {
        return Some(format!("http://{host}:{port}{safe}"));
    }
    let (head, hash) = safe
        .find('#')
        .map(|i| (&safe[..i], &safe[i..]))
        .unwrap_or((&safe, ""));
    let sep = if head.contains('?') { '&' } else { '?' };
    Some(format!(
        "http://{host}:{port}{head}{sep}sessionToken={tok}{hash}"
    ))
}

#[derive(Debug, Clone, PartialEq)]
pub enum FusionAction {
    SetOrbBounds {
        width: f64,
        height: f64,
        corner: Option<FusionCorner>,
        immediate: bool,
    },
    SetCorner {
        corner: FusionCorner,
    },
    OpenWindow {
        window_id: String,
        kind: FusionWindowKind,
        title: String,
        url_path: String,
        width: Option<f64>,
        height: Option<f64>,
        active_ai_control: bool,
    },
    UpdateWindowState {
        window_id: String,
        title: Option<String>,
        active_ai_control: Option<bool>,
    },
    CloseOrHideWindow {
        window_id: String,
    },
    TogglePanel {
        tab: Option<String>,
    },
    HidePanel,
    OpenSettingsWindow,
    HideOrbToStandby,
    ShowOrbContextMenu {
        voice_active: bool,
        live_viewport_open: bool,
        corner: Option<FusionCorner>,
        active_task_count: u32,
    },
    OpenClassicDesktop,
    FocusOrbComposer,
    BlurOrbComposer,
}

fn pos_f64(v: &Value, k: &str) -> Option<f64> {
    v.get(k)?.as_f64().filter(|n| n.is_finite() && *n > 0.0)
}

fn non_empty(v: &Value, k: &str) -> Option<String> {
    v.get(k)?
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
}

fn opt_corner(v: &Value, k: &str) -> Option<FusionCorner> {
    v.get(k)
        .and_then(Value::as_str)
        .map(|c| FusionCorner::parse(Some(c)))
}

/// Parses a `hi0Fusion` IPC JSON message into a validated `FusionAction`.
pub fn parse_fusion_ipc_message(json: &str) -> Option<FusionAction> {
    let root: Value = serde_json::from_str(json).ok()?;
    let obj = root.as_object()?;
    if obj
        .get("type")
        .and_then(Value::as_str)
        .is_some_and(|t| t != "hi0Fusion")
    {
        return None;
    }
    let payload = obj.get("payload").filter(|v| v.is_object());
    match obj.get("action")?.as_str()? {
        "setOrbBounds" => {
            let p = payload?;
            Some(FusionAction::SetOrbBounds {
                width: pos_f64(p, "width")?,
                height: pos_f64(p, "height")?,
                corner: opt_corner(p, "corner"),
                immediate: p.get("immediate").and_then(Value::as_bool).unwrap_or(false),
            })
        }
        "setCorner" => Some(FusionAction::SetCorner {
            corner: FusionCorner::parse(Some(obj.get("corner")?.as_str()?)),
        }),
        "openWindow" => {
            let p = payload?;
            Some(FusionAction::OpenWindow {
                window_id: non_empty(p, "windowId")?,
                kind: FusionWindowKind::parse(p.get("kind").and_then(Value::as_str)),
                title: p
                    .get("title")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string(),
                url_path: sanitize_local_path(p.get("urlPath")?.as_str()?)?,
                width: pos_f64(p, "width"),
                height: pos_f64(p, "height"),
                active_ai_control: p
                    .get("activeAiControl")
                    .and_then(Value::as_bool)
                    .unwrap_or(false),
            })
        }
        "updateWindowState" => {
            let p = payload?;
            Some(FusionAction::UpdateWindowState {
                window_id: non_empty(p, "windowId")?,
                title: p.get("title").and_then(Value::as_str).map(str::to_string),
                active_ai_control: p.get("activeAiControl").and_then(Value::as_bool),
            })
        }
        "closeOrHideWindow" => Some(FusionAction::CloseOrHideWindow {
            window_id: non_empty(&root, "windowId")?,
        }),
        "togglePanel" => Some(FusionAction::TogglePanel {
            tab: non_empty(&root, "tab"),
        }),
        "hidePanel" => Some(FusionAction::HidePanel),
        "openSettingsWindow" => Some(FusionAction::OpenSettingsWindow),
        "hideOrbToStandby" => Some(FusionAction::HideOrbToStandby),
        "showOrbContextMenu" => {
            let get_b = |k| {
                payload
                    .and_then(|p| p.get(k))
                    .and_then(Value::as_bool)
                    .unwrap_or(false)
            };
            let tasks = payload
                .and_then(|p| p.get("activeTaskCount"))
                .and_then(Value::as_u64)
                .map(|n| n.min(u32::MAX as u64) as u32)
                .unwrap_or(0);
            Some(FusionAction::ShowOrbContextMenu {
                voice_active: get_b("voiceActive"),
                live_viewport_open: get_b("liveViewportOpen"),
                corner: payload.and_then(|p| opt_corner(p, "corner")),
                active_task_count: tasks,
            })
        }
        "openClassicDesktop" => Some(FusionAction::OpenClassicDesktop),
        "focusOrbComposer" => Some(FusionAction::FocusOrbComposer),
        "blurOrbComposer" => Some(FusionAction::BlurOrbComposer),
        _ => None,
    }
}

/// JS object literal matching `window.hi0Native.fusion` (`FusionNativeBridge`).
pub fn fusion_js_bridge_literal(enabled: bool, corner: FusionCorner) -> String {
    if !enabled {
        return "undefined".to_string();
    }
    let c = corner.as_str();
    format!(
        r#"{{enabled:true,corner:'{c}',setOrbBounds:function(p){{try{{window.ipc&&window.ipc.postMessage(JSON.stringify({{type:'hi0Fusion',action:'setOrbBounds',payload:p||{{}}}}));}}catch(_){{}}}},setCorner:function(n){{try{{window.ipc&&window.ipc.postMessage(JSON.stringify({{type:'hi0Fusion',action:'setCorner',corner:n}}));}}catch(_){{}}}},openWindow:function(p){{try{{window.ipc&&window.ipc.postMessage(JSON.stringify({{type:'hi0Fusion',action:'openWindow',payload:p||{{}}}}));}}catch(_){{}}}},updateWindowState:function(p){{try{{window.ipc&&window.ipc.postMessage(JSON.stringify({{type:'hi0Fusion',action:'updateWindowState',payload:p||{{}}}}));}}catch(_){{}}}},closeOrHideWindow:function(id){{try{{window.ipc&&window.ipc.postMessage(JSON.stringify({{type:'hi0Fusion',action:'closeOrHideWindow',windowId:id}}));}}catch(_){{}}}},togglePanel:function(tab){{try{{window.ipc&&window.ipc.postMessage(JSON.stringify({{type:'hi0Fusion',action:'togglePanel',tab:tab||''}}));}}catch(_){{}}}},hidePanel:function(){{try{{window.ipc&&window.ipc.postMessage(JSON.stringify({{type:'hi0Fusion',action:'hidePanel'}}));}}catch(_){{}}}},openSettingsWindow:function(){{try{{window.ipc&&window.ipc.postMessage(JSON.stringify({{type:'hi0Fusion',action:'openSettingsWindow'}}));}}catch(_){{}}}},hideOrbToStandby:function(){{try{{window.ipc&&window.ipc.postMessage(JSON.stringify({{type:'hi0Fusion',action:'hideOrbToStandby'}}));}}catch(_){{}}}},showOrbContextMenu:function(p){{try{{window.ipc&&window.ipc.postMessage(JSON.stringify({{type:'hi0Fusion',action:'showOrbContextMenu',payload:p||{{}}}}));}}catch(_){{}}}},openClassicDesktop:function(){{try{{window.ipc&&window.ipc.postMessage(JSON.stringify({{type:'hi0Fusion',action:'openClassicDesktop'}}));}}catch(_){{}}}},focusOrbComposer:function(){{try{{window.ipc&&window.ipc.postMessage(JSON.stringify({{type:'hi0Fusion',action:'focusOrbComposer'}}));}}catch(_){{}}}},blurOrbComposer:function(){{try{{window.ipc&&window.ipc.postMessage(JSON.stringify({{type:'hi0Fusion',action:'blurOrbComposer'}}));}}catch(_){{}}}}}}"#
    )
}

pub fn build_bridge_init_script(base: &str, enabled: bool, corner: FusionCorner) -> String {
    let lit = fusion_js_bridge_literal(enabled, corner);
    format!("{base}\n(function(){{if(window!==window.top||!window.hi0Native)return;window.hi0Native.fusion={lit};}})();")
}

pub fn bridge_js() -> String {
    build_bridge_init_script(
        crate::NATIVE_BRIDGE_INIT_SCRIPT,
        should_launch_native_fusion_from_env(),
        load_persisted_fusion_corner(),
    )
}

pub fn build_fusion_command_script(command: &str, extra: Option<(&str, &str)>) -> String {
    let mut map = serde_json::Map::new();
    map.insert("command".into(), Value::String(command.into()));
    if let Some((k, v)) = extra {
        map.insert(k.into(), Value::String(v.into()));
    }
    let json = serde_json::to_string(&Value::Object(map)).unwrap_or_else(|_| "{}".into());
    format!("window.dispatchEvent(new CustomEvent('hi0-fusion-command',{{detail:{json}}}));")
}

#[allow(dead_code)]
pub const fn should_unload_panel(visible: bool, hidden_secs: u64) -> bool {
    !visible && hidden_secs >= FUSION_PANEL_HIDDEN_UNLOAD_DELAY_SECS
}

pub fn fusion_corner_path() -> PathBuf {
    app_data_dir().join("fusion-corner")
}

pub fn load_persisted_fusion_corner_from(path: &Path) -> FusionCorner {
    FusionCorner::parse(fs::read_to_string(path).ok().as_deref())
}

pub fn load_persisted_fusion_corner() -> FusionCorner {
    load_persisted_fusion_corner_from(&fusion_corner_path())
}

pub fn save_fusion_corner_to(path: &Path, corner: FusionCorner) -> std::io::Result<()> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    fs::write(path, corner.as_str())
}

pub fn save_fusion_corner(corner: FusionCorner) {
    let path = fusion_corner_path();
    if let Err(err) = save_fusion_corner_to(&path, corner) {
        log_shell(&format!(
            "failed to persist fusion corner to {}: {err}",
            path.display()
        ));
    }
}

#[cfg(test)]
#[path = "tests/native_fusion.rs"]
mod tests;
