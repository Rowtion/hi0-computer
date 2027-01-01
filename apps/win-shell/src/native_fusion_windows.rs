//! Layer 2 & Layer 3 Native Fusion window manager and shared Fusion WebView2 builder.
//!
//! Manages the `✦ Hi0` Home window (`/?fusion=panel&tab=works` with 60s hidden WebView2 unload),
//! dedicated `✦ Hi0 Settings` (`/?fusion=settings`), and Layer 2 windows (`artifact`, `browser`,
//! `wayland`) with park-on-close preservation for browser and Wayland surfaces.

use std::collections::HashMap;
use std::sync::{
    atomic::{AtomicBool, AtomicU64, Ordering},
    Arc, Mutex,
};
use std::thread;
use std::time::Duration;

use tao::dpi::LogicalSize;
use tao::event_loop::{EventLoopProxy, EventLoopWindowTarget};
use tao::window::{Window, WindowBuilder, WindowId};
use wry::{NewWindowResponse, WebViewBuilder};

#[cfg(windows)]
use tao::platform::windows::WindowExtWindows;

use crate::native_fusion::runtime::{dispatch_ipc, FusionEvent};
use crate::native_fusion::{
    build_bridge_init_script, build_fusion_auth_url, build_fusion_command_script,
    format_fusion_window_title, FusionCorner, FusionWindowKind,
    FUSION_PANEL_HIDDEN_UNLOAD_DELAY_SECS,
};
use crate::runtime::{log_shell, open_url_in_browser, ThemePreference};
#[cfg(windows)]
use crate::win32::{apply_window_chrome, set_window_dark_mode};
use crate::{
    attach_webview2_crash_handler, attach_webview2_permission_handler,
    classify_main_frame_navigation, classify_new_window_request, is_trusted_hub_ipc_sender_uri,
    HubState, IpcMessage, MainFrameNavPolicy, NewWindowPolicy, UserEvent, WebViewFactory,
    NATIVE_BRIDGE_INIT_SCRIPT,
};

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ManagedWindowSlot {
    Panel,
    Native(String),
}

struct FusionNativeWindow {
    kind: FusionWindowKind,
    raw_title: String,
    url_path: String,
    window: Window,
    webview: Option<wry::WebView>,
    visible: bool,
}

pub fn build_fusion_webview(
    factory: &mut WebViewFactory,
    window: &Window,
    enabled: bool,
    corner: FusionCorner,
    is_dark: bool,
    transparent: bool,
    url: &str,
) -> Result<wry::WebView, wry::Error> {
    let ipc_proxy = factory.proxy.clone();
    let ipc_hub = Arc::clone(&factory.hub_state);
    let nav_hub = Arc::clone(&factory.hub_state);
    let popup_hub = Arc::clone(&factory.hub_state);
    let init_script = build_bridge_init_script(NATIVE_BRIDGE_INIT_SCRIPT, enabled, corner);
    let bg = if transparent {
        (0, 0, 0, 0)
    } else {
        ThemePreference::webview_background_rgba(is_dark)
    };

    let wv = WebViewBuilder::new_with_web_context(&mut factory.web_context)
        .with_autoplay(true)
        .with_transparent(transparent)
        .with_background_color(bg)
        .with_initialization_script_for_main_only(init_script, true)
        .with_devtools(cfg!(debug_assertions))
        .with_navigation_handler(move |uri: String| {
            let (port, displayed) = {
                let g = nav_hub.lock().unwrap();
                (g.port, g.is_hub_displayed())
            };
            match classify_main_frame_navigation(&uri, port, displayed) {
                MainFrameNavPolicy::Allow => true,
                MainFrameNavPolicy::OpenExternal => {
                    open_url_in_browser(&uri);
                    false
                }
                MainFrameNavPolicy::Block => false,
            }
        })
        .with_new_window_req_handler(move |uri: String, _| {
            let port = popup_hub.lock().unwrap().port;
            if classify_new_window_request(&uri, port) == NewWindowPolicy::OpenExternal {
                open_url_in_browser(&uri);
            }
            NewWindowResponse::Deny
        })
        .with_ipc_handler(move |req| {
            let port = ipc_hub.lock().unwrap().port;
            let sender_uri = req.uri().to_string();
            if !is_trusted_hub_ipc_sender_uri(&sender_uri, port) {
                return;
            }
            if let Ok(msg) = serde_json::from_str::<IpcMessage>(req.body()) {
                let _ = ipc_proxy.send_event(UserEvent::Ipc(msg));
            } else {
                dispatch_ipc(req.body(), &sender_uri, port, &ipc_proxy);
            }
        })
        .with_url(url)
        .build(window)?;
    attach_webview2_crash_handler(&wv, factory.proxy.clone(), Arc::clone(&factory.terminating));
    attach_webview2_permission_handler(&wv, Arc::clone(&factory.hub_state));
    Ok(wv)
}

pub struct FusionWindowManager {
    panel_window: Option<Window>,
    panel_webview: Option<wry::WebView>,
    panel_visible: bool,
    panel_tab: String,
    panel_unload_gen: Arc<AtomicU64>,
    native_windows: HashMap<String, FusionNativeWindow>,
    slots: HashMap<WindowId, ManagedWindowSlot>,
    proxy: EventLoopProxy<UserEvent>,
    hub_state: Arc<Mutex<HubState>>,
    terminating: Arc<AtomicBool>,
    locale_ref: Arc<Mutex<&'static str>>,
}

impl FusionWindowManager {
    pub fn new(factory: &WebViewFactory, locale_ref: Arc<Mutex<&'static str>>) -> Self {
        Self {
            panel_window: None,
            panel_webview: None,
            panel_visible: false,
            panel_tab: "works".to_string(),
            panel_unload_gen: Arc::new(AtomicU64::new(0)),
            native_windows: HashMap::new(),
            slots: HashMap::new(),
            proxy: factory.proxy.clone(),
            hub_state: Arc::clone(&factory.hub_state),
            terminating: Arc::clone(&factory.terminating),
            locale_ref,
        }
    }

    pub fn has_visible_windows(&self) -> bool {
        self.panel_visible || self.native_windows.values().any(|w| w.visible)
    }

    fn hub_auth_url(&self, local_path: &str) -> Option<String> {
        let (port, token) = {
            let g = self.hub_state.lock().unwrap();
            (g.port, g.session_token.clone())
        };
        build_fusion_auth_url("127.0.0.1", port, &token, local_path)
    }

    pub fn toggle_panel(
        &mut self,
        tab: Option<&str>,
        target: &EventLoopWindowTarget<UserEvent>,
        factory: &mut WebViewFactory,
        corner: FusionCorner,
        is_dark: bool,
    ) {
        let next = tab
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("works");
        if self.panel_visible {
            if tab.is_none() || next == self.panel_tab {
                self.hide_panel();
                return;
            }
            self.panel_tab = next.to_string();
            if let Some(ref wv) = self.panel_webview {
                let _ = wv.evaluate_script(&build_fusion_command_script(
                    "set-panel-tab",
                    Some(("tab", next)),
                ));
            }
            if let Some(ref win) = self.panel_window {
                win.set_focus();
            }
            return;
        }
        self.open_panel(next, target, factory, corner, is_dark);
    }

    pub fn open_panel(
        &mut self,
        tab: &str,
        target: &EventLoopWindowTarget<UserEvent>,
        factory: &mut WebViewFactory,
        corner: FusionCorner,
        is_dark: bool,
    ) {
        self.panel_unload_gen.fetch_add(1, Ordering::SeqCst);
        self.panel_tab = tab.to_string();
        if self.panel_window.is_none() {
            match WindowBuilder::new()
                .with_title("✦ Hi0")
                .with_inner_size(LogicalSize::new(1040.0, 680.0))
                .with_min_inner_size(LogicalSize::new(780.0, 520.0))
                .with_visible(false)
                .build(target)
            {
                Ok(win) => {
                    #[cfg(windows)]
                    apply_window_chrome(win.hwnd(), is_dark);
                    self.slots.insert(win.id(), ManagedWindowSlot::Panel);
                    self.panel_window = Some(win);
                }
                Err(err) => {
                    log_shell(&format!("fusion failed to create Home panel window: {err}"));
                    return;
                }
            }
        }
        if self.panel_webview.is_none() {
            let path = format!("/?fusion=panel&tab={tab}");
            if let (Some(ref win), Some(url)) = (&self.panel_window, self.hub_auth_url(&path)) {
                match build_fusion_webview(factory, win, true, corner, is_dark, false, &url) {
                    Ok(wv) => self.panel_webview = Some(wv),
                    Err(err) => log_shell(&format!("fusion failed to build Home WebView2: {err}")),
                }
            }
        } else if let Some(ref wv) = self.panel_webview {
            let _ = wv.evaluate_script(&build_fusion_command_script(
                "set-panel-tab",
                Some(("tab", tab)),
            ));
        }
        if let Some(ref win) = self.panel_window {
            win.set_minimized(false);
            win.set_visible(true);
            win.set_focus();
            self.panel_visible = true;
        }
    }

    pub fn hide_panel(&mut self) {
        if let Some(ref win) = self.panel_window {
            win.set_visible(false);
        }
        self.panel_visible = false;
        let gen_id = self
            .panel_unload_gen
            .fetch_add(1, Ordering::SeqCst)
            .wrapping_add(1);
        let (gen_ref, terminating, proxy) = (
            Arc::clone(&self.panel_unload_gen),
            Arc::clone(&self.terminating),
            self.proxy.clone(),
        );
        thread::spawn(move || {
            for _ in 0..FUSION_PANEL_HIDDEN_UNLOAD_DELAY_SECS {
                if terminating.load(Ordering::SeqCst) || gen_ref.load(Ordering::SeqCst) != gen_id {
                    return;
                }
                thread::sleep(Duration::from_secs(1));
            }
            if !terminating.load(Ordering::SeqCst) && gen_ref.load(Ordering::SeqCst) == gen_id {
                let _ = proxy.send_event(UserEvent::Fusion(FusionEvent::UnloadPanel(gen_id)));
            }
        });
    }

    pub fn handle_unload_panel(&mut self, generation: u64) {
        if !self.panel_visible && self.panel_unload_gen.load(Ordering::SeqCst) == generation {
            self.panel_webview = None;
            log_shell("fusion unloaded idle Home panel WebView2 after 60s grace");
        }
    }

    #[allow(clippy::too_many_arguments)]
    pub fn open_native_window(
        &mut self,
        window_id: &str,
        kind: FusionWindowKind,
        raw_title: &str,
        url_path: &str,
        width: Option<f64>,
        height: Option<f64>,
        target: &EventLoopWindowTarget<UserEvent>,
        factory: &mut WebViewFactory,
        corner: FusionCorner,
        is_dark: bool,
    ) {
        let key = if kind == FusionWindowKind::Settings {
            "settings"
        } else if kind == FusionWindowKind::Computer {
            "computer"
        } else {
            window_id.trim()
        }
        .to_string();
        if key.is_empty() {
            return;
        }
        let formatted =
            format_fusion_window_title(kind, raw_title, *self.locale_ref.lock().unwrap());
        let Some(auth_url) = self.hub_auth_url(url_path) else {
            return;
        };

        if self.native_windows.contains_key(&key) {
            let rebuilt = if self
                .native_windows
                .get(&key)
                .is_some_and(|e| e.webview.is_none())
            {
                self.native_windows.get(&key).and_then(|e| {
                    build_fusion_webview(
                        factory, &e.window, true, corner, is_dark, false, &auth_url,
                    )
                    .ok()
                })
            } else {
                None
            };
            if let Some(entry) = self.native_windows.get_mut(&key) {
                entry.raw_title = raw_title.to_string();
                entry.window.set_title(&formatted);
                if let Some(wv) = rebuilt {
                    entry.webview = Some(wv);
                    entry.url_path = url_path.to_string();
                } else if entry.url_path != url_path {
                    entry.url_path = url_path.to_string();
                    if let Some(ref wv) = entry.webview {
                        let _ = wv.load_url(&auth_url);
                    }
                }
                entry.window.set_minimized(false);
                entry.window.set_visible(true);
                entry.window.set_focus();
                entry.visible = true;
            }
            return;
        }

        let (def_w, def_h) = kind.default_size();
        let Ok(win) = WindowBuilder::new()
            .with_title(&formatted)
            .with_inner_size(LogicalSize::new(
                width.unwrap_or(def_w).clamp(540.0, 1800.0),
                height.unwrap_or(def_h).clamp(400.0, 1200.0),
            ))
            .with_min_inner_size(LogicalSize::new(520.0, 380.0))
            .with_visible(false)
            .build(target)
        else {
            return;
        };
        #[cfg(windows)]
        apply_window_chrome(win.hwnd(), is_dark);
        let Ok(wv) = build_fusion_webview(factory, &win, true, corner, is_dark, false, &auth_url)
        else {
            return;
        };
        self.slots
            .insert(win.id(), ManagedWindowSlot::Native(key.clone()));
        win.set_visible(true);
        win.set_focus();
        self.native_windows.insert(
            key,
            FusionNativeWindow {
                kind,
                raw_title: raw_title.to_string(),
                url_path: url_path.to_string(),
                window: win,
                webview: Some(wv),
                visible: true,
            },
        );
    }

    pub fn update_title(&mut self, window_id: &str, title: &str) {
        if let Some(entry) = self.native_windows.get_mut(window_id) {
            if !title.trim().is_empty() {
                entry.raw_title = title.to_string();
                let loc = *self.locale_ref.lock().unwrap();
                entry.window.set_title(&format_fusion_window_title(
                    entry.kind,
                    &entry.raw_title,
                    loc,
                ));
            }
        }
    }

    pub fn park_or_release(&mut self, key: &str) {
        if key == "panel" {
            self.hide_panel();
            return;
        }
        if let Some(entry) = self.native_windows.get_mut(key) {
            entry.window.set_visible(false);
            entry.visible = false;
            if entry.kind.parks_on_close() {
                log_shell(&format!(
                    "fusion parked native window id={key} kind={}",
                    entry.kind.as_str()
                ));
            } else {
                entry.webview = None;
            }
        }
    }

    pub fn handle_window_close(&mut self, window_id: WindowId) -> bool {
        match self.slots.get(&window_id).cloned() {
            Some(ManagedWindowSlot::Panel) => {
                self.hide_panel();
                true
            }
            Some(ManagedWindowSlot::Native(key)) => {
                self.park_or_release(&key);
                true
            }
            None => false,
        }
    }

    pub fn apply_theme(&self, is_dark: bool) {
        let bg = ThemePreference::webview_background_rgba(is_dark);
        #[cfg(windows)]
        if let Some(ref win) = self.panel_window {
            set_window_dark_mode(win.hwnd(), is_dark);
        }
        if let Some(ref wv) = self.panel_webview {
            let _ = wv.set_background_color(bg);
        }
        for entry in self.native_windows.values() {
            #[cfg(windows)]
            set_window_dark_mode(entry.window.hwnd(), is_dark);
            if let Some(ref wv) = entry.webview {
                let _ = wv.set_background_color(bg);
            }
        }
    }

    pub fn refresh_titles(&self) {
        let loc = *self.locale_ref.lock().unwrap();
        for entry in self.native_windows.values() {
            entry.window.set_title(&format_fusion_window_title(
                entry.kind,
                &entry.raw_title,
                loc,
            ));
        }
    }

    pub fn teardown(&mut self) {
        self.panel_unload_gen.fetch_add(1, Ordering::SeqCst);
        self.panel_webview = None;
        self.panel_window = None;
        self.native_windows.clear();
        self.slots.clear();
    }
}
