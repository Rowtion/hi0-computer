//! Native Fusion Layer 1 coordinator for Windows (`apps/win-shell`).
//!
//! Owns the transparent borderless corner orb (`/?fusion=orb`), Win32 global hotkeys,
//! IPC action dispatch, and delegates Layer 2/3 windows to `FusionWindowManager`.

use std::sync::{Arc, Mutex};

use tao::dpi::{LogicalSize, PhysicalPosition, PhysicalSize};
use tao::event::WindowEvent;
use tao::event_loop::{EventLoopProxy, EventLoopWindowTarget};
use tao::window::{Window, WindowBuilder, WindowId};

#[cfg(windows)]
use tao::platform::windows::{WindowBuilderExtWindows, WindowExtWindows};

#[cfg(windows)]
use crate::native_fusion::win32::{
    configure_orb_window, install_fusion_hotkeys, set_orb_focusable, show_orb_no_activate,
};
use crate::native_fusion::win32::{
    show_orb_context_menu, FusionHotkeyKind, FusionHotkeysGuard, OrbMenuChoice,
};
use crate::native_fusion::windows::{build_fusion_webview, FusionWindowManager};
use crate::native_fusion::{
    build_fusion_auth_url, build_fusion_command_script, clamp_orb_content_size,
    compute_orb_panel_frame, load_persisted_fusion_corner, parse_fusion_ipc_message,
    save_fusion_corner, should_launch_native_fusion_from_env, FusionAction, FusionCorner,
    FusionRect, FusionWindowKind, DEFAULT_ORB_EDGE_INSET,
};
use crate::runtime::log_shell;
#[cfg(windows)]
use crate::win32::get_monitor_work_area;
use crate::{is_trusted_hub_ipc_sender_uri, HubState, UserEvent, WebViewFactory};

#[derive(Debug)]
pub enum FusionEvent {
    Action(FusionAction),
    #[cfg_attr(not(windows), allow(dead_code))]
    Hotkey(FusionHotkeyKind),
    UnloadPanel(u64),
}

pub fn init_runtime(
    factory: &WebViewFactory,
    locale_ref: &Arc<Mutex<&'static str>>,
    initial_is_dark: bool,
) -> FusionRuntime {
    FusionRuntime::new(factory, Arc::clone(locale_ref), initial_is_dark)
}

pub fn dispatch_ipc(body: &str, sender_uri: &str, port: u16, proxy: &EventLoopProxy<UserEvent>) {
    if is_trusted_hub_ipc_sender_uri(sender_uri, port) {
        if let Some(act) = parse_fusion_ipc_message(body) {
            let _ = proxy.send_event(UserEvent::Fusion(FusionEvent::Action(act)));
        }
    }
}

pub struct FusionRuntime {
    enabled: bool,
    is_dark: bool,
    corner: FusionCorner,
    orb_size_logical: (f64, f64),
    orb_window: Option<Window>,
    orb_webview: Option<wry::WebView>,
    orb_visible: bool,
    windows: FusionWindowManager,
    hotkeys: Option<FusionHotkeysGuard>,
    proxy: EventLoopProxy<UserEvent>,
    hub_state: Arc<Mutex<HubState>>,
    locale_ref: Arc<Mutex<&'static str>>,
}

impl FusionRuntime {
    pub fn new(
        factory: &WebViewFactory,
        locale_ref: Arc<Mutex<&'static str>>,
        initial_is_dark: bool,
    ) -> Self {
        Self {
            enabled: should_launch_native_fusion_from_env(),
            is_dark: initial_is_dark,
            corner: load_persisted_fusion_corner(),
            orb_size_logical: (132.0, 132.0),
            orb_window: None,
            orb_webview: None,
            orb_visible: false,
            windows: FusionWindowManager::new(factory, Arc::clone(&locale_ref)),
            hotkeys: None,
            proxy: factory.proxy.clone(),
            hub_state: Arc::clone(&factory.hub_state),
            locale_ref,
        }
    }

    fn hub_auth_url(&self, local_path: &str) -> Option<String> {
        let (port, token) = {
            let g = self.hub_state.lock().unwrap();
            (g.port, g.session_token.clone())
        };
        build_fusion_auth_url("127.0.0.1", port, &token, local_path)
    }

    fn work_area_for(window: &Window) -> (FusionRect, f64) {
        let monitor = window
            .current_monitor()
            .or_else(|| window.primary_monitor());
        let scale = monitor
            .as_ref()
            .map(|m| m.scale_factor())
            .unwrap_or_else(|| window.scale_factor())
            .max(0.5);
        #[cfg(windows)]
        if let Some(wa) = get_monitor_work_area(window.hwnd()) {
            return (
                FusionRect::new(wa.x as f64, wa.y as f64, wa.width as f64, wa.height as f64),
                scale,
            );
        }
        if let Some(m) = monitor {
            let (p, s) = (m.position(), m.size());
            return (
                FusionRect::new(p.x as f64, p.y as f64, s.width as f64, s.height as f64),
                scale,
            );
        }
        (FusionRect::new(0.0, 0.0, 1440.0, 900.0), scale)
    }

    fn position_orb(&self) {
        let Some(ref win) = self.orb_window else {
            return;
        };
        let (work_px, scale) = Self::work_area_for(win);
        let frame = compute_orb_panel_frame(
            work_px,
            self.corner,
            self.orb_size_logical.0 * scale,
            self.orb_size_logical.1 * scale,
            DEFAULT_ORB_EDGE_INSET * scale,
        );
        win.set_inner_size(PhysicalSize::new(
            frame.width.round().max(1.0) as u32,
            frame.height.round().max(1.0) as u32,
        ));
        win.set_outer_position(PhysicalPosition::new(
            frame.x.round() as i32,
            frame.y.round() as i32,
        ));
    }

    fn ensure_orb(
        &mut self,
        target: &EventLoopWindowTarget<UserEvent>,
        factory: &mut WebViewFactory,
    ) {
        if self.orb_window.is_none() {
            let builder = WindowBuilder::new()
                .with_title("✦ Hi0")
                .with_inner_size(LogicalSize::new(
                    self.orb_size_logical.0,
                    self.orb_size_logical.1,
                ))
                .with_decorations(false)
                .with_transparent(true)
                .with_always_on_top(true)
                .with_resizable(false)
                .with_visible(false);
            #[cfg(windows)]
            let builder = builder
                .with_skip_taskbar(true)
                .with_undecorated_shadow(false);
            match builder.build(target) {
                Ok(win) => {
                    #[cfg(windows)]
                    configure_orb_window(win.hwnd());
                    self.orb_window = Some(win);
                }
                Err(err) => {
                    log_shell(&format!("fusion failed to create orb window: {err}"));
                    return;
                }
            }
        }
        if self.orb_webview.is_none() {
            let path = format!("/?fusion=orb&corner={}", self.corner.as_str());
            if let (Some(ref win), Some(url)) = (&self.orb_window, self.hub_auth_url(&path)) {
                match build_fusion_webview(
                    factory,
                    win,
                    self.enabled,
                    self.corner,
                    self.is_dark,
                    true,
                    &url,
                ) {
                    Ok(wv) => self.orb_webview = Some(wv),
                    Err(err) => log_shell(&format!("fusion failed to build orb WebView2: {err}")),
                }
            }
        }
    }

    fn start_orb(
        &mut self,
        target: &EventLoopWindowTarget<UserEvent>,
        factory: &mut WebViewFactory,
    ) {
        self.ensure_orb(target, factory);
        if let Some(ref win) = self.orb_window {
            self.position_orb();
            win.set_visible(true);
            #[cfg(windows)]
            show_orb_no_activate(win.hwnd());
            self.orb_visible = true;
            #[cfg(windows)]
            if self.hotkeys.is_none() {
                self.hotkeys = install_fusion_hotkeys(win.hwnd(), self.proxy.clone());
            }
        }
    }

    pub fn on_hub_ready(
        &mut self,
        target: &EventLoopWindowTarget<UserEvent>,
        factory: &mut WebViewFactory,
    ) -> bool {
        if !self.enabled {
            return false;
        }
        self.start_orb(target, factory);
        true
    }

    pub fn try_wake(
        &mut self,
        target: &EventLoopWindowTarget<UserEvent>,
        factory: &mut WebViewFactory,
    ) -> bool {
        if !self.enabled {
            return false;
        }
        if !self.orb_visible {
            self.start_orb(target, factory);
        } else if !self.windows.has_visible_windows() {
            self.windows
                .open_panel("works", target, factory, self.corner, self.is_dark);
        }
        true
    }

    pub fn on_window_event(&mut self, window_id: WindowId, event: &WindowEvent<'_>) {
        if !matches!(event, WindowEvent::CloseRequested) {
            return;
        }
        if self
            .orb_window
            .as_ref()
            .is_some_and(|w| w.id() == window_id)
        {
            if let Some(ref win) = self.orb_window {
                win.set_visible(false);
            }
            self.orb_visible = false;
            return;
        }
        let _ = self.windows.handle_window_close(window_id);
    }

    pub fn on_event(
        &mut self,
        event: FusionEvent,
        target: &EventLoopWindowTarget<UserEvent>,
        factory: &mut WebViewFactory,
    ) {
        match event {
            FusionEvent::Action(act) => {
                if self.handle_action(act, target, factory) {
                    let _ = self
                        .proxy
                        .send_event(UserEvent::TrayMenu("open_classic".into()));
                }
            }
            FusionEvent::Hotkey(kind) => self.handle_hotkey(kind, target, factory),
            FusionEvent::UnloadPanel(gen_id) => self.windows.handle_unload_panel(gen_id),
        }
    }

    fn dispatch_orb_cmd(&self, cmd: &str, extra: Option<(&str, &str)>) {
        if let Some(ref wv) = self.orb_webview {
            let _ = wv.evaluate_script(&build_fusion_command_script(cmd, extra));
        }
    }

    fn handle_hotkey(
        &mut self,
        kind: FusionHotkeyKind,
        target: &EventLoopWindowTarget<UserEvent>,
        factory: &mut WebViewFactory,
    ) {
        if !self.enabled {
            return;
        }
        match kind {
            FusionHotkeyKind::VoiceWake => {
                self.start_orb(target, factory);
                self.dispatch_orb_cmd("toggle-voice", None);
            }
            FusionHotkeyKind::TogglePanel => {
                self.windows
                    .toggle_panel(None, target, factory, self.corner, self.is_dark);
            }
        }
    }

    fn handle_action(
        &mut self,
        action: FusionAction,
        target: &EventLoopWindowTarget<UserEvent>,
        factory: &mut WebViewFactory,
    ) -> bool {
        match action {
            FusionAction::SetOrbBounds {
                width,
                height,
                corner,
                ..
            } => {
                if let Some(c) = corner.filter(|&c| c != self.corner) {
                    self.corner = c;
                    save_fusion_corner(c);
                }
                self.orb_size_logical = clamp_orb_content_size(width, height);
                self.position_orb();
            }
            FusionAction::SetCorner { corner } => {
                self.corner = corner;
                save_fusion_corner(corner);
                self.position_orb();
            }
            FusionAction::OpenWindow {
                window_id,
                kind,
                title,
                url_path,
                width,
                height,
                ..
            } => {
                if kind == FusionWindowKind::Classic {
                    return true;
                }
                if kind == FusionWindowKind::Panel {
                    self.windows
                        .open_panel("works", target, factory, self.corner, self.is_dark);
                    return false;
                }
                self.windows.open_native_window(
                    &window_id,
                    kind,
                    &title,
                    &url_path,
                    width,
                    height,
                    target,
                    factory,
                    self.corner,
                    self.is_dark,
                );
            }
            FusionAction::UpdateWindowState {
                window_id,
                title: Some(t),
                ..
            } => {
                self.windows.update_title(&window_id, &t);
            }
            FusionAction::UpdateWindowState { .. } => {}
            FusionAction::CloseOrHideWindow { window_id } => {
                self.windows.park_or_release(&window_id)
            }
            FusionAction::TogglePanel { tab } => {
                self.windows.toggle_panel(
                    tab.as_deref(),
                    target,
                    factory,
                    self.corner,
                    self.is_dark,
                );
            }
            FusionAction::HidePanel => self.windows.hide_panel(),
            FusionAction::OpenSettingsWindow => self.windows.open_native_window(
                "settings",
                FusionWindowKind::Settings,
                "",
                "/?fusion=settings",
                Some(760.0),
                Some(640.0),
                target,
                factory,
                self.corner,
                self.is_dark,
            ),
            FusionAction::HideOrbToStandby => {
                if let Some(ref win) = self.orb_window {
                    win.set_visible(false);
                }
                self.orb_visible = false;
            }
            FusionAction::ShowOrbContextMenu {
                voice_active,
                live_viewport_open,
                active_task_count,
                ..
            } => {
                let loc = *self.locale_ref.lock().unwrap();
                #[cfg(windows)]
                let hwnd = self.orb_window.as_ref().map(|w| w.hwnd()).unwrap_or(0);
                #[cfg(not(windows))]
                let hwnd = 0isize;
                if let Some(choice) = show_orb_context_menu(
                    hwnd,
                    self.corner,
                    voice_active,
                    live_viewport_open,
                    active_task_count,
                    loc,
                ) {
                    return self.apply_menu_choice(choice, target, factory);
                }
            }
            FusionAction::OpenClassicDesktop => return true,
            FusionAction::FocusOrbComposer => {
                if let Some(ref win) = self.orb_window {
                    #[cfg(windows)]
                    set_orb_focusable(win.hwnd(), true);
                    win.set_focus();
                }
            }
            FusionAction::BlurOrbComposer =>
            {
                #[cfg(windows)]
                if let Some(ref win) = self.orb_window {
                    set_orb_focusable(win.hwnd(), false);
                }
            }
        }
        false
    }

    fn apply_menu_choice(
        &mut self,
        choice: OrbMenuChoice,
        target: &EventLoopWindowTarget<UserEvent>,
        factory: &mut WebViewFactory,
    ) -> bool {
        match choice {
            OrbMenuChoice::ToggleVoice => self.dispatch_orb_cmd("toggle-voice", None),
            OrbMenuChoice::QuickComposer => {
                if let Some(ref win) = self.orb_window {
                    #[cfg(windows)]
                    set_orb_focusable(win.hwnd(), true);
                    win.set_focus();
                }
                self.dispatch_orb_cmd("open-composer", None);
            }
            OrbMenuChoice::ToggleViewport => self.dispatch_orb_cmd("toggle-viewport", None),
            OrbMenuChoice::OpenPanel => {
                self.windows
                    .open_panel("works", target, factory, self.corner, self.is_dark)
            }
            OrbMenuChoice::Corner(c) => {
                self.corner = c;
                save_fusion_corner(c);
                self.position_orb();
                self.dispatch_orb_cmd("set-corner", Some(("corner", c.as_str())));
            }
            OrbMenuChoice::HideStandby => {
                if let Some(ref win) = self.orb_window {
                    win.set_visible(false);
                }
                self.orb_visible = false;
            }
            OrbMenuChoice::OpenBrowser => self.windows.open_native_window(
                "browser",
                FusionWindowKind::Browser,
                "",
                "/?fusion=browser",
                Some(1220.0),
                Some(820.0),
                target,
                factory,
                self.corner,
                self.is_dark,
            ),
            OrbMenuChoice::OpenClassic => return true,
            OrbMenuChoice::OpenSettings => self.windows.open_native_window(
                "settings",
                FusionWindowKind::Settings,
                "",
                "/?fusion=settings",
                Some(760.0),
                Some(640.0),
                target,
                factory,
                self.corner,
                self.is_dark,
            ),
        }
        false
    }

    pub fn apply_theme(&mut self, is_dark: bool) {
        self.is_dark = is_dark;
        self.windows.apply_theme(is_dark);
    }

    pub fn refresh_titles(&self) {
        self.windows.refresh_titles();
    }

    pub fn teardown(&mut self) {
        self.hotkeys = None;
        self.orb_webview = None;
        self.orb_window = None;
        self.windows.teardown();
    }
}

impl Drop for FusionRuntime {
    fn drop(&mut self) {
        self.teardown();
    }
}
