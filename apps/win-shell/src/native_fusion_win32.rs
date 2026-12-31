//! Low-level Win32 primitives for Hi0 Native Fusion:
//! - Global hotkeys (`RegisterHotKey` for `Ctrl+Alt+Space` and `Ctrl+Alt+K`) via `WM_HOTKEY`
//! - Borderless transparent always-on-top non-activating orb window styling
//! - Native Win32 orb popup context menu (`CreatePopupMenu` / `TrackPopupMenu`)

use crate::native_fusion::FusionCorner;
use crate::UserEvent;
use tao::event_loop::EventLoopProxy;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[cfg_attr(not(windows), allow(dead_code))]
pub enum FusionHotkeyKind {
    VoiceWake,
    TogglePanel,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[cfg_attr(not(windows), allow(dead_code))]
pub enum OrbMenuChoice {
    ToggleVoice,
    QuickComposer,
    ToggleViewport,
    OpenPanel,
    Corner(FusionCorner),
    HideStandby,
    OpenBrowser,
    OpenClassic,
    OpenSettings,
}

#[cfg(windows)]
mod imp {
    use super::{FusionHotkeyKind, OrbMenuChoice};
    use crate::native_fusion::runtime::FusionEvent;
    use crate::native_fusion::FusionCorner;
    use crate::runtime::log_shell;
    use crate::UserEvent;
    use std::ffi::OsStr;
    use std::os::windows::ffi::OsStrExt;
    use tao::event_loop::EventLoopProxy;
    use windows_sys::Win32::Foundation::{HWND, LPARAM, LRESULT, POINT, WPARAM};
    use windows_sys::Win32::UI::Input::KeyboardAndMouse::{
        RegisterHotKey, UnregisterHotKey, MOD_ALT, MOD_CONTROL, MOD_NOREPEAT, VK_SPACE,
    };
    use windows_sys::Win32::UI::Shell::{DefSubclassProc, RemoveWindowSubclass, SetWindowSubclass};
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        AppendMenuW, CreatePopupMenu, DestroyMenu, GetCursorPos, GetWindowLongPtrW, PostMessageW,
        SetForegroundWindow, SetWindowLongPtrW, SetWindowPos, ShowWindow, TrackPopupMenu,
        GWL_EXSTYLE, HWND_TOPMOST, MF_CHECKED, MF_POPUP, MF_SEPARATOR, MF_STRING, SWP_FRAMECHANGED,
        SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOSIZE, SWP_NOZORDER, SWP_SHOWWINDOW, SW_SHOWNOACTIVATE,
        TPM_RETURNCMD, TPM_RIGHTBUTTON, WM_HOTKEY, WM_NCDESTROY, WM_NULL, WS_EX_NOACTIVATE,
        WS_EX_TOOLWINDOW,
    };

    const HOTKEY_SUBCLASS_ID: usize = 0x4869_3002;
    const HOTKEY_ID_VOICE: i32 = 0x4830_0001;
    const HOTKEY_ID_PANEL: i32 = 0x4830_0002;
    const VK_KEY_K: u32 = b'K' as u32;

    struct HotkeySubclassState {
        proxy: EventLoopProxy<UserEvent>,
    }

    unsafe extern "system" fn hotkey_subclass_proc(
        hwnd: HWND,
        msg: u32,
        wparam: WPARAM,
        lparam: LPARAM,
        subclass_id: usize,
        ref_data: usize,
    ) -> LRESULT {
        match msg {
            WM_HOTKEY if ref_data != 0 => {
                let state = &*(ref_data as *const HotkeySubclassState);
                let kind = match wparam as i32 {
                    HOTKEY_ID_VOICE => Some(FusionHotkeyKind::VoiceWake),
                    HOTKEY_ID_PANEL => Some(FusionHotkeyKind::TogglePanel),
                    _ => None,
                };
                if let Some(kind) = kind {
                    let _ = state
                        .proxy
                        .send_event(UserEvent::Fusion(FusionEvent::Hotkey(kind)));
                }
                0
            }
            WM_NCDESTROY => {
                if RemoveWindowSubclass(hwnd, Some(hotkey_subclass_proc), subclass_id) != 0
                    && ref_data != 0
                {
                    drop(Box::from_raw(ref_data as *mut HotkeySubclassState));
                }
                DefSubclassProc(hwnd, msg, wparam, lparam)
            }
            _ => DefSubclassProc(hwnd, msg, wparam, lparam),
        }
    }

    pub struct FusionHotkeysGuard {
        hwnd: isize,
        state_ptr: usize,
        voice_registered: bool,
        panel_registered: bool,
    }

    impl FusionHotkeysGuard {
        pub fn install(hwnd: isize, proxy: EventLoopProxy<UserEvent>) -> Option<Self> {
            let hwnd_ptr = hwnd as HWND;
            if hwnd_ptr.is_null() {
                return None;
            }
            let state_ptr = Box::into_raw(Box::new(HotkeySubclassState { proxy })) as usize;
            unsafe {
                if SetWindowSubclass(
                    hwnd_ptr,
                    Some(hotkey_subclass_proc),
                    HOTKEY_SUBCLASS_ID,
                    state_ptr,
                ) == 0
                {
                    drop(Box::from_raw(state_ptr as *mut HotkeySubclassState));
                    return None;
                }
                let mods = MOD_CONTROL | MOD_ALT | MOD_NOREPEAT;
                let voice_registered =
                    RegisterHotKey(hwnd_ptr, HOTKEY_ID_VOICE, mods, VK_SPACE as u32) != 0;
                let panel_registered =
                    RegisterHotKey(hwnd_ptr, HOTKEY_ID_PANEL, mods, VK_KEY_K) != 0;
                if !voice_registered {
                    log_shell("fusion warning: failed to register Ctrl+Alt+Space hotkey");
                }
                if !panel_registered {
                    log_shell("fusion warning: failed to register Ctrl+Alt+K hotkey");
                }
                Some(Self {
                    hwnd,
                    state_ptr,
                    voice_registered,
                    panel_registered,
                })
            }
        }
    }

    impl Drop for FusionHotkeysGuard {
        fn drop(&mut self) {
            let hwnd_ptr = self.hwnd as HWND;
            if hwnd_ptr.is_null() {
                return;
            }
            unsafe {
                if self.voice_registered {
                    let _ = UnregisterHotKey(hwnd_ptr, HOTKEY_ID_VOICE);
                }
                if self.panel_registered {
                    let _ = UnregisterHotKey(hwnd_ptr, HOTKEY_ID_PANEL);
                }
                if RemoveWindowSubclass(hwnd_ptr, Some(hotkey_subclass_proc), HOTKEY_SUBCLASS_ID)
                    != 0
                    && self.state_ptr != 0
                {
                    drop(Box::from_raw(self.state_ptr as *mut HotkeySubclassState));
                    self.state_ptr = 0;
                }
            }
        }
    }

    pub fn configure_orb_window(hwnd: isize) {
        let hwnd_ptr = hwnd as HWND;
        if hwnd_ptr.is_null() {
            return;
        }
        unsafe {
            let ex = GetWindowLongPtrW(hwnd_ptr, GWL_EXSTYLE);
            SetWindowLongPtrW(
                hwnd_ptr,
                GWL_EXSTYLE,
                ex | (WS_EX_TOOLWINDOW as isize) | (WS_EX_NOACTIVATE as isize),
            );
            let _ = SetWindowPos(
                hwnd_ptr,
                HWND_TOPMOST,
                0,
                0,
                0,
                0,
                SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE | SWP_FRAMECHANGED,
            );
        }
    }

    pub fn set_orb_focusable(hwnd: isize, focusable: bool) {
        let hwnd_ptr = hwnd as HWND;
        if hwnd_ptr.is_null() {
            return;
        }
        unsafe {
            let ex = GetWindowLongPtrW(hwnd_ptr, GWL_EXSTYLE);
            let next = if focusable {
                ex & !(WS_EX_NOACTIVATE as isize)
            } else {
                ex | (WS_EX_NOACTIVATE as isize)
            };
            SetWindowLongPtrW(hwnd_ptr, GWL_EXSTYLE, next);
            let _ = SetWindowPos(
                hwnd_ptr,
                std::ptr::null_mut(),
                0,
                0,
                0,
                0,
                SWP_NOMOVE | SWP_NOSIZE | SWP_NOZORDER | SWP_FRAMECHANGED,
            );
            if focusable {
                let _ = SetForegroundWindow(hwnd_ptr);
            }
        }
    }

    pub fn show_orb_no_activate(hwnd: isize) {
        let hwnd_ptr = hwnd as HWND;
        if hwnd_ptr.is_null() {
            return;
        }
        unsafe {
            ShowWindow(hwnd_ptr, SW_SHOWNOACTIVATE);
            let _ = SetWindowPos(
                hwnd_ptr,
                HWND_TOPMOST,
                0,
                0,
                0,
                0,
                SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE | SWP_SHOWWINDOW,
            );
        }
    }

    fn to_wide(s: &str) -> Vec<u16> {
        OsStr::new(s)
            .encode_wide()
            .chain(std::iter::once(0))
            .collect()
    }

    pub fn show_orb_context_menu(
        hwnd: isize,
        corner: FusionCorner,
        voice_active: bool,
        live_viewport_open: bool,
        active_task_count: u32,
        locale: &str,
    ) -> Option<OrbMenuChoice> {
        let hwnd_ptr = hwnd as HWND;
        if hwnd_ptr.is_null() {
            return None;
        }
        let zh = locale.to_ascii_lowercase().starts_with("zh");
        unsafe {
            let menu = CreatePopupMenu();
            if menu.is_null() {
                return None;
            }
            let add = |m, flags, id: usize, s: &str| {
                let _ = AppendMenuW(m, flags, id, to_wide(s).as_ptr());
            };
            let pick = |z: &'static str, e: &'static str| if zh { z } else { e };
            let voice = if voice_active {
                pick("结束语音对话  Ctrl+Alt+Space", "Stop Voice  Ctrl+Alt+Space")
            } else {
                pick(
                    "开始语音对话  Ctrl+Alt+Space",
                    "Start Voice  Ctrl+Alt+Space",
                )
            };
            let vp = if live_viewport_open {
                pick("收起实时活跃窗", "Collapse Live Viewport")
            } else {
                pick("展开实时活跃窗", "Show Live Viewport")
            };
            let panel = if active_task_count > 0 && zh {
                format!("打开 Hi0 主窗口（{active_task_count} 个进行中）  Ctrl+Alt+K")
            } else if active_task_count > 0 {
                format!("Open Hi0 Home ({active_task_count} running)  Ctrl+Alt+K")
            } else {
                pick("打开 Hi0 主窗口  Ctrl+Alt+K", "Open Hi0 Home  Ctrl+Alt+K").into()
            };
            add(menu, MF_STRING, 1, voice);
            add(
                menu,
                MF_STRING,
                2,
                pick("打字下达指令...", "Quick Text Command..."),
            );
            add(menu, MF_STRING, 3, vp);
            add(menu, MF_STRING, 4, &panel);
            let _ = AppendMenuW(menu, MF_SEPARATOR, 0, std::ptr::null());
            let cm = CreatePopupMenu();
            if !cm.is_null() {
                for (id, opt, z, e) in [
                    (
                        11usize,
                        FusionCorner::BottomRight,
                        "右下角（推荐）",
                        "Bottom Right",
                    ),
                    (12, FusionCorner::BottomLeft, "左下角", "Bottom Left"),
                    (13, FusionCorner::TopLeft, "左上角", "Top Left"),
                    (14, FusionCorner::TopRight, "右上角", "Top Right"),
                ] {
                    let fl = if opt == corner {
                        MF_STRING | MF_CHECKED
                    } else {
                        MF_STRING
                    };
                    add(cm, fl, id, pick(z, e));
                }
                add(menu, MF_POPUP, cm as usize, pick("停靠位置", "Dock Corner"));
            }
            add(
                menu,
                MF_STRING,
                5,
                pick("待机隐藏灵球", "Hide Orb to Standby"),
            );
            let _ = AppendMenuW(menu, MF_SEPARATOR, 0, std::ptr::null());
            add(
                menu,
                MF_STRING,
                6,
                pick("打开 ✦ Hi0 隔离浏览器", "Open ✦ Hi0 Browser"),
            );
            add(
                menu,
                MF_STRING,
                7,
                pick("打开经典桌面窗口", "Open Classic Desktop"),
            );
            add(menu, MF_STRING, 8, pick("设置...", "Settings..."));

            let mut pt = POINT { x: 0, y: 0 };
            let _ = GetCursorPos(&mut pt);
            let _ = SetForegroundWindow(hwnd_ptr);
            let cmd = TrackPopupMenu(
                menu,
                TPM_RETURNCMD | TPM_RIGHTBUTTON,
                pt.x,
                pt.y,
                0,
                hwnd_ptr,
                std::ptr::null(),
            );
            let _ = PostMessageW(hwnd_ptr, WM_NULL, 0, 0);
            let _ = DestroyMenu(menu);
            match cmd {
                1 => Some(OrbMenuChoice::ToggleVoice),
                2 => Some(OrbMenuChoice::QuickComposer),
                3 => Some(OrbMenuChoice::ToggleViewport),
                4 => Some(OrbMenuChoice::OpenPanel),
                5 => Some(OrbMenuChoice::HideStandby),
                6 => Some(OrbMenuChoice::OpenBrowser),
                7 => Some(OrbMenuChoice::OpenClassic),
                8 => Some(OrbMenuChoice::OpenSettings),
                11 => Some(OrbMenuChoice::Corner(FusionCorner::BottomRight)),
                12 => Some(OrbMenuChoice::Corner(FusionCorner::BottomLeft)),
                13 => Some(OrbMenuChoice::Corner(FusionCorner::TopLeft)),
                14 => Some(OrbMenuChoice::Corner(FusionCorner::TopRight)),
                _ => None,
            }
        }
    }
}

#[cfg(not(windows))]
mod imp {
    use super::OrbMenuChoice;
    use crate::native_fusion::FusionCorner;
    use crate::UserEvent;
    use tao::event_loop::EventLoopProxy;

    pub struct FusionHotkeysGuard;
    impl FusionHotkeysGuard {
        #[allow(dead_code)]
        pub fn install(_hwnd: isize, _proxy: EventLoopProxy<UserEvent>) -> Option<Self> {
            None
        }
    }
    #[allow(dead_code)]
    pub fn configure_orb_window(_hwnd: isize) {}
    #[allow(dead_code)]
    pub fn set_orb_focusable(_hwnd: isize, _focusable: bool) {}
    #[allow(dead_code)]
    pub fn show_orb_no_activate(_hwnd: isize) {}
    pub fn show_orb_context_menu(
        _hwnd: isize,
        _corner: FusionCorner,
        _voice_active: bool,
        _live_viewport_open: bool,
        _active_task_count: u32,
        _locale: &str,
    ) -> Option<OrbMenuChoice> {
        None
    }
}

#[allow(unused_imports)]
pub use imp::{
    configure_orb_window, set_orb_focusable, show_orb_context_menu, show_orb_no_activate,
    FusionHotkeysGuard,
};

#[allow(dead_code)]
pub fn install_fusion_hotkeys(
    hwnd: isize,
    proxy: EventLoopProxy<UserEvent>,
) -> Option<FusionHotkeysGuard> {
    FusionHotkeysGuard::install(hwnd, proxy)
}
