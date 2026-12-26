//! Windows-specific native integrations:
//! - Single-instance Named Mutex + user-scoped Named Pipe wake channel
//! - Win32 Restart Manager (`WM_QUERYENDSESSION` / `WM_ENDSESSION`) graceful shutdown subclass
//! - Win32 Job Object (`JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE | JOB_OBJECT_LIMIT_BREAKAWAY_OK`) so embedded `node.exe` never leaks while allowing detached updaters to break away
//! - Windows 11 DWM rounded corners & dark-mode titlebar hint
//! - Taskbar attention flash (`FlashWindowEx`)
//! - CSPRNG random bytes (`BCryptGenRandom`)
//! - System UI locale detection

use serde::Deserialize;
use std::process::Child;
use std::sync::Mutex;

/// Logical CSS height (px) of the frameless top titlebar drag strip.
#[cfg_attr(not(windows), allow(dead_code))]
pub const TITLEBAR_DRAG_STRIP_LOGICAL_HEIGHT: f64 = 36.0;

/// Logical CSS width (px) reserved on the right for Windows caption controls
/// (minimize, maximize, close).
#[cfg_attr(not(windows), allow(dead_code))]
pub const WINDOWS_CAPTION_CONTROLS_LOGICAL_WIDTH: f64 = 138.0;

/// Maximum number of interactive exclusion rectangles accepted from the WebView.
pub const MAX_TITLEBAR_EXCLUSION_RECTS: usize = 64;

/// Interactive DOM control rectangle in logical CSS pixels (top-left client origin)
/// that must be excluded from native titlebar `HTCAPTION` hit-testing.
#[derive(Debug, Clone, Copy, PartialEq, Deserialize)]
pub struct TitlebarExclusionRect {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

/// Sanitize a list of logical exclusion rectangles received from the WebView.
pub fn sanitize_titlebar_exclusions(
    rects: Vec<TitlebarExclusionRect>,
) -> Vec<TitlebarExclusionRect> {
    rects
        .into_iter()
        .filter(|r| {
            r.x.is_finite()
                && r.y.is_finite()
                && r.width.is_finite()
                && r.height.is_finite()
                && r.width > 0.0
                && r.height > 0.0
        })
        .take(MAX_TITLEBAR_EXCLUSION_RECTS)
        .collect()
}

/// Shared hit-testing state synchronized between the `tao` event loop, the host
/// window's `WM_NCHITTEST` subclass, and WebView2 child window subclasses.
pub struct TitlebarHitTestState {
    inner: Mutex<TitlebarHitTestInner>,
}

struct TitlebarHitTestInner {
    scale_factor: f64,
    is_fullscreen: bool,
    exclusions: Vec<TitlebarExclusionRect>,
}

impl TitlebarHitTestState {
    pub fn new(scale_factor: f64) -> Self {
        let valid_scale = if scale_factor.is_finite() && scale_factor > 0.0 {
            scale_factor
        } else {
            1.0
        };
        Self {
            inner: Mutex::new(TitlebarHitTestInner {
                scale_factor: valid_scale,
                is_fullscreen: false,
                exclusions: Vec::new(),
            }),
        }
    }

    pub fn set_scale_factor(&self, scale_factor: f64) {
        if !scale_factor.is_finite() || scale_factor <= 0.0 {
            return;
        }
        if let Ok(mut g) = self.inner.lock() {
            g.scale_factor = scale_factor;
        }
    }

    pub fn set_fullscreen(&self, is_fullscreen: bool) {
        if let Ok(mut g) = self.inner.lock() {
            g.is_fullscreen = is_fullscreen;
        }
    }

    pub fn set_exclusions(&self, rects: Vec<TitlebarExclusionRect>) {
        let sanitized = sanitize_titlebar_exclusions(rects);
        if let Ok(mut g) = self.inner.lock() {
            g.exclusions = sanitized;
        }
    }

    pub fn clear_exclusions(&self) {
        if let Ok(mut g) = self.inner.lock() {
            g.exclusions.clear();
        }
    }

    #[cfg_attr(not(windows), allow(dead_code))]
    pub fn should_hit_test_drag(
        &self,
        client_x: i32,
        client_y: i32,
        client_width: i32,
        client_height: i32,
    ) -> bool {
        let Ok(g) = self.inner.lock() else {
            return false;
        };
        should_hit_test_titlebar_drag_physical(
            client_x,
            client_y,
            client_width,
            client_height,
            g.scale_factor,
            g.is_fullscreen,
            &g.exclusions,
        )
    }
}

/// Extract signed 16-bit screen `(x, y)` coordinates from a Win32 `WM_NCHITTEST` `lParam`.
#[cfg_attr(not(windows), allow(dead_code))]
pub fn unpack_nchittest_screen_point(lparam: isize) -> (i32, i32) {
    let raw = lparam as u32;
    let x = (raw & 0xFFFF) as i16 as i32;
    let y = ((raw >> 16) & 0xFFFF) as i16 as i32;
    (x, y)
}

/// Pure physical-pixel hit-test predicate for the Windows frameless top drag strip.
///
/// Returns `true` when `(client_x, client_y)` lies inside the DPI-scaled top 36 logical px
/// drag strip, outside the right-hand 138 logical px Windows caption controls, and outside
/// every registered interactive exclusion rectangle.
#[cfg_attr(not(windows), allow(dead_code))]
pub fn should_hit_test_titlebar_drag_physical(
    client_x: i32,
    client_y: i32,
    client_width: i32,
    client_height: i32,
    scale_factor: f64,
    is_fullscreen: bool,
    exclusions: &[TitlebarExclusionRect],
) -> bool {
    if is_fullscreen || client_width <= 0 || client_height <= 0 {
        return false;
    }
    let scale = if scale_factor.is_finite() && scale_factor > 0.0 {
        scale_factor
    } else {
        1.0
    };
    let strip_height_px = (TITLEBAR_DRAG_STRIP_LOGICAL_HEIGHT * scale).round() as i32;
    if client_y < 0 || client_y >= strip_height_px || client_y >= client_height {
        return false;
    }
    let caption_width_px = (WINDOWS_CAPTION_CONTROLS_LOGICAL_WIDTH * scale).round() as i32;
    let drag_right_px = client_width.saturating_sub(caption_width_px);
    if client_x < 0 || client_x >= drag_right_px {
        return false;
    }
    for rect in exclusions {
        let left = (rect.x * scale).floor() as i32;
        let top = (rect.y * scale).floor() as i32;
        let right = ((rect.x + rect.width) * scale).ceil() as i32;
        let bottom = ((rect.y + rect.height) * scale).ceil() as i32;
        if client_x >= left && client_x < right && client_y >= top && client_y < bottom {
            return false;
        }
    }
    true
}

/// Physical monitor work-area rectangle (excluding taskbar and docked appbars).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct MonitorWorkArea {
    pub x: i32,
    pub y: i32,
    pub width: u32,
    pub height: u32,
}

#[cfg_attr(not(windows), allow(dead_code))]
pub const ENDSESSION_CLOSEAPP_FLAG: usize = 0x0000_0001;
#[cfg_attr(not(windows), allow(dead_code))]
pub const ENDSESSION_CRITICAL_FLAG: usize = 0x4000_0000;
#[cfg_attr(not(windows), allow(dead_code))]
pub const ENDSESSION_LOGOFF_FLAG: usize = 0x8000_0000;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct EndSessionReason {
    pub close_app: bool,
    pub critical: bool,
    pub logoff: bool,
    pub raw_flags: usize,
}

#[cfg_attr(not(windows), allow(dead_code))]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum EndSessionAction {
    Ignore,
    GracefulShutdown(EndSessionReason),
}

/// Classify a Win32 `WM_ENDSESSION` message (`ending` corresponds to `wParam != 0`).
#[cfg_attr(not(windows), allow(dead_code))]
pub fn classify_end_session(ending: bool, lparam_flags: usize) -> EndSessionAction {
    if !ending {
        return EndSessionAction::Ignore;
    }
    EndSessionAction::GracefulShutdown(EndSessionReason {
        close_app: (lparam_flags & ENDSESSION_CLOSEAPP_FLAG) != 0,
        critical: (lparam_flags & ENDSESSION_CRITICAL_FLAG) != 0,
        logoff: (lparam_flags & ENDSESSION_LOGOFF_FLAG) != 0,
        raw_flags: lparam_flags,
    })
}

#[cfg_attr(not(windows), allow(dead_code))]
const SINGLE_INSTANCE_WAKE_PAYLOAD: &[u8] = b"WAKE\n";

/// Build a Windows Named Pipe path scoped to both the current Terminal Services session ID
/// and the current user identity (SID string or sanitized username) so unrelated user sessions
/// cannot wake each other.
#[cfg_attr(not(windows), allow(dead_code))]
pub fn build_single_instance_pipe_name(session_id: u32, user_identity: &str) -> String {
    let sanitized: String = user_identity
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '_')
        .take(96)
        .collect();
    let ident = if sanitized.is_empty() {
        "user".to_string()
    } else {
        sanitized
    };
    format!(r"\\.\pipe\Hi0ComputerWake-s{session_id}-{ident}")
}

/// Validate a wake payload read from the single-instance Named Pipe.
#[cfg_attr(not(windows), allow(dead_code))]
pub fn is_valid_wake_payload(bytes: &[u8]) -> bool {
    let trimmed = std::str::from_utf8(bytes).map(str::trim).unwrap_or("");
    trimmed == "WAKE"
}

#[cfg(windows)]
mod imp {
    use super::{
        classify_end_session, unpack_nchittest_screen_point, EndSessionAction, EndSessionReason,
        MonitorWorkArea, TitlebarHitTestState,
    };
    use std::ffi::OsStr;
    use std::os::windows::ffi::OsStrExt;
    use std::os::windows::io::AsRawHandle;
    use std::process::Child;
    use std::sync::{
        atomic::{AtomicBool, Ordering},
        Arc,
    };
    use std::thread;
    use std::time::Duration;
    use windows_sys::core::BOOL;
    use windows_sys::Win32::Foundation::{
        CloseHandle, GetLastError, LocalFree, ERROR_ALREADY_EXISTS, ERROR_FILE_NOT_FOUND,
        ERROR_PIPE_BUSY, ERROR_PIPE_CONNECTED, ERROR_SUCCESS, GENERIC_WRITE, HANDLE, HWND,
        INVALID_HANDLE_VALUE, LPARAM, LRESULT, POINT, RECT, WPARAM,
    };
    use windows_sys::Win32::Globalization::GetUserDefaultLocaleName;
    use windows_sys::Win32::Graphics::Dwm::{
        DwmSetWindowAttribute, DWMWA_USE_IMMERSIVE_DARK_MODE, DWMWA_WINDOW_CORNER_PREFERENCE,
        DWMWCP_ROUND,
    };
    use windows_sys::Win32::Graphics::Gdi::{
        GetMonitorInfoW, MonitorFromWindow, ScreenToClient, MONITORINFO, MONITOR_DEFAULTTONEAREST,
    };
    use windows_sys::Win32::Security::Authorization::{
        ConvertSidToStringSidW, ConvertStringSecurityDescriptorToSecurityDescriptorW,
        SDDL_REVISION_1,
    };
    use windows_sys::Win32::Security::Cryptography::{
        BCryptGenRandom, CryptProtectData, CryptUnprotectData, BCRYPT_USE_SYSTEM_PREFERRED_RNG,
        CRYPTPROTECT_UI_FORBIDDEN, CRYPT_INTEGER_BLOB,
    };
    use windows_sys::Win32::Security::{
        GetTokenInformation, TokenUser, PSECURITY_DESCRIPTOR, SECURITY_ATTRIBUTES, TOKEN_QUERY,
        TOKEN_USER,
    };
    use windows_sys::Win32::Storage::FileSystem::{
        CreateFileW, FlushFileBuffers, ReadFile, WriteFile, FILE_ATTRIBUTE_NORMAL,
        FILE_FLAG_FIRST_PIPE_INSTANCE, OPEN_EXISTING, PIPE_ACCESS_INBOUND,
    };
    use windows_sys::Win32::System::JobObjects::{
        AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation,
        SetInformationJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
        JOB_OBJECT_LIMIT_BREAKAWAY_OK, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
    };
    use windows_sys::Win32::System::Pipes::{
        ConnectNamedPipe, CreateNamedPipeW, DisconnectNamedPipe, WaitNamedPipeW,
        PIPE_READMODE_BYTE, PIPE_REJECT_REMOTE_CLIENTS, PIPE_TYPE_BYTE, PIPE_WAIT,
    };
    use windows_sys::Win32::System::Registry::{RegGetValueW, HKEY_CURRENT_USER, RRF_RT_REG_DWORD};
    use windows_sys::Win32::System::RemoteDesktop::ProcessIdToSessionId;
    use windows_sys::Win32::System::Threading::{
        CreateMutexW, GetCurrentProcess, GetCurrentProcessId, OpenProcessToken,
    };
    use windows_sys::Win32::UI::Shell::{
        DefSubclassProc, GetWindowSubclass, RemoveWindowSubclass, SetWindowSubclass,
    };
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        EnumChildWindows, FlashWindowEx, GetClientRect, GetForegroundWindow, MessageBoxW,
        ShowWindow, FLASHWINFO, FLASHW_TIMERNOFG, FLASHW_TRAY, HTCAPTION, HTCLIENT, HTTRANSPARENT,
        IDYES, MB_ICONERROR, MB_YESNO, SW_SHOWNOACTIVATE, WM_ACTIVATE, WM_CREATE, WM_ENDSESSION,
        WM_NCDESTROY, WM_NCHITTEST, WM_PARENTNOTIFY, WM_QUERYENDSESSION,
    };

    use super::{
        build_single_instance_pipe_name, is_valid_wake_payload, SINGLE_INSTANCE_WAKE_PAYLOAD,
    };

    const END_SESSION_SUBCLASS_ID: usize = 0x4869_3001;
    const WEBVIEW_CHILD_NCHITTEST_SUBCLASS_ID: usize = 0x4869_3002;
    type EndSessionCallback = Box<dyn Fn(EndSessionReason) + Send + 'static>;

    struct HostWindowSubclassContext {
        on_end_session: EndSessionCallback,
        titlebar_state: Arc<TitlebarHitTestState>,
    }

    struct ChildHitTestContext {
        host_hwnd: HWND,
        titlebar_state: Arc<TitlebarHitTestState>,
    }

    unsafe fn should_hit_test_drag_for_host_hwnd(
        host_hwnd: HWND,
        lparam: LPARAM,
        state: &TitlebarHitTestState,
    ) -> bool {
        let mut client_rect = RECT {
            left: 0,
            top: 0,
            right: 0,
            bottom: 0,
        };
        if GetClientRect(host_hwnd, &mut client_rect) == 0 {
            return false;
        }
        let (screen_x, screen_y) = unpack_nchittest_screen_point(lparam);
        let mut pt = POINT {
            x: screen_x,
            y: screen_y,
        };
        if ScreenToClient(host_hwnd, &mut pt) == 0 {
            return false;
        }
        let width = client_rect.right.saturating_sub(client_rect.left);
        let height = client_rect.bottom.saturating_sub(client_rect.top);
        state.should_hit_test_drag(pt.x, pt.y, width, height)
    }

    unsafe extern "system" fn webview_child_nchittest_subclass_proc(
        hwnd: HWND,
        msg: u32,
        wparam: WPARAM,
        lparam: LPARAM,
        subclass_id: usize,
        ref_data: usize,
    ) -> LRESULT {
        match msg {
            WM_NCHITTEST => {
                if ref_data != 0 {
                    let ctx = &*(ref_data as *const ChildHitTestContext);
                    if should_hit_test_drag_for_host_hwnd(
                        ctx.host_hwnd,
                        lparam,
                        &ctx.titlebar_state,
                    ) {
                        // Delegate hit-testing up to the host HWND so it can return HTCAPTION
                        // (or preserve tao's top resize border).
                        return HTTRANSPARENT as LRESULT;
                    }
                }
                DefSubclassProc(hwnd, msg, wparam, lparam)
            }
            WM_NCDESTROY => {
                let _ = RemoveWindowSubclass(
                    hwnd,
                    Some(webview_child_nchittest_subclass_proc),
                    subclass_id,
                );
                if ref_data != 0 {
                    drop(Box::from_raw(ref_data as *mut ChildHitTestContext));
                }
                DefSubclassProc(hwnd, msg, wparam, lparam)
            }
            _ => DefSubclassProc(hwnd, msg, wparam, lparam),
        }
    }

    struct EnumChildSyncParam<'a> {
        host_hwnd: HWND,
        titlebar_state: &'a Arc<TitlebarHitTestState>,
    }

    unsafe extern "system" fn enum_child_install_nchittest_proc(
        child_hwnd: HWND,
        lparam: LPARAM,
    ) -> BOOL {
        if child_hwnd.is_null() || lparam == 0 {
            return 1;
        }
        let param = &*(lparam as *const EnumChildSyncParam<'_>);
        let mut existing_ref: usize = 0;
        let already_installed = GetWindowSubclass(
            child_hwnd,
            Some(webview_child_nchittest_subclass_proc),
            WEBVIEW_CHILD_NCHITTEST_SUBCLASS_ID,
            &mut existing_ref,
        ) != 0;
        if !already_installed {
            let ctx = Box::new(ChildHitTestContext {
                host_hwnd: param.host_hwnd,
                titlebar_state: Arc::clone(param.titlebar_state),
            });
            let raw_ptr = Box::into_raw(ctx) as usize;
            let ok = SetWindowSubclass(
                child_hwnd,
                Some(webview_child_nchittest_subclass_proc),
                WEBVIEW_CHILD_NCHITTEST_SUBCLASS_ID,
                raw_ptr,
            );
            if ok == 0 {
                drop(Box::from_raw(raw_ptr as *mut ChildHitTestContext));
            }
        }
        1
    }

    unsafe fn sync_webview_child_nchittest_subclasses_hwnd(
        host_hwnd: HWND,
        titlebar_state: &Arc<TitlebarHitTestState>,
    ) {
        if host_hwnd.is_null() {
            return;
        }
        let param = EnumChildSyncParam {
            host_hwnd,
            titlebar_state,
        };
        let _ = EnumChildWindows(
            host_hwnd,
            Some(enum_child_install_nchittest_proc),
            (&param as *const EnumChildSyncParam<'_>) as LPARAM,
        );
    }

    pub fn sync_webview_child_nchittest_subclasses(
        hwnd: isize,
        titlebar_state: &Arc<TitlebarHitTestState>,
    ) {
        let host_hwnd = hwnd as HWND;
        unsafe {
            sync_webview_child_nchittest_subclasses_hwnd(host_hwnd, titlebar_state);
        }
    }

    unsafe extern "system" fn end_session_subclass_proc(
        hwnd: HWND,
        msg: u32,
        wparam: WPARAM,
        lparam: LPARAM,
        subclass_id: usize,
        ref_data: usize,
    ) -> LRESULT {
        match msg {
            WM_NCHITTEST => {
                // Preserve tao's frameless resize borders (HTTOP/HTLEFT/HTRIGHT/corners) first.
                let base = DefSubclassProc(hwnd, msg, wparam, lparam);
                if base == HTCLIENT as LRESULT && ref_data != 0 {
                    let ctx = &*(ref_data as *const HostWindowSubclassContext);
                    if should_hit_test_drag_for_host_hwnd(hwnd, lparam, &ctx.titlebar_state) {
                        return HTCAPTION as LRESULT;
                    }
                }
                base
            }
            WM_PARENTNOTIFY => {
                if ((wparam as u32) & 0xFFFF) == WM_CREATE && ref_data != 0 {
                    let ctx = &*(ref_data as *const HostWindowSubclassContext);
                    sync_webview_child_nchittest_subclasses_hwnd(hwnd, &ctx.titlebar_state);
                }
                DefSubclassProc(hwnd, msg, wparam, lparam)
            }
            WM_ACTIVATE => {
                if ref_data != 0 {
                    let ctx = &*(ref_data as *const HostWindowSubclassContext);
                    sync_webview_child_nchittest_subclasses_hwnd(hwnd, &ctx.titlebar_state);
                }
                DefSubclassProc(hwnd, msg, wparam, lparam)
            }
            WM_QUERYENDSESSION => {
                // Return TRUE (1) so Windows Restart Manager / OS shutdown proceeds to WM_ENDSESSION.
                1
            }
            WM_ENDSESSION => {
                if let EndSessionAction::GracefulShutdown(reason) =
                    classify_end_session(wparam != 0, lparam as usize)
                {
                    if ref_data != 0 {
                        let ctx = &*(ref_data as *const HostWindowSubclassContext);
                        (ctx.on_end_session)(reason);
                    }
                }
                0
            }
            WM_NCDESTROY => {
                let _ = RemoveWindowSubclass(hwnd, Some(end_session_subclass_proc), subclass_id);
                if ref_data != 0 {
                    drop(Box::from_raw(ref_data as *mut HostWindowSubclassContext));
                }
                DefSubclassProc(hwnd, msg, wparam, lparam)
            }
            _ => DefSubclassProc(hwnd, msg, wparam, lparam),
        }
    }

    pub fn install_end_session_handler<F>(
        hwnd: isize,
        titlebar_state: Arc<TitlebarHitTestState>,
        on_end_session: F,
    ) -> bool
    where
        F: Fn(EndSessionReason) + Send + 'static,
    {
        let hwnd_ptr = hwnd as HWND;
        if hwnd_ptr.is_null() {
            return false;
        }
        let ctx = Box::new(HostWindowSubclassContext {
            on_end_session: Box::new(on_end_session),
            titlebar_state,
        });
        let raw_ptr = Box::into_raw(ctx) as usize;
        unsafe {
            let ok = SetWindowSubclass(
                hwnd_ptr,
                Some(end_session_subclass_proc),
                END_SESSION_SUBCLASS_ID,
                raw_ptr,
            );
            if ok == 0 {
                drop(Box::from_raw(raw_ptr as *mut HostWindowSubclassContext));
                return false;
            }
            true
        }
    }

    fn to_wide_null(s: &str) -> Vec<u16> {
        OsStr::new(s)
            .encode_wide()
            .chain(std::iter::once(0))
            .collect()
    }

    fn current_session_id() -> u32 {
        let mut session_id = 0u32;
        unsafe {
            let pid = GetCurrentProcessId();
            let _ = ProcessIdToSessionId(pid, &mut session_id);
        }
        session_id
    }

    fn current_user_sid_string() -> Option<String> {
        unsafe {
            let mut token: HANDLE = std::ptr::null_mut();
            if OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token) == 0
                || token.is_null()
            {
                return None;
            }
            let mut needed = 0u32;
            let _ = GetTokenInformation(token, TokenUser, std::ptr::null_mut(), 0, &mut needed);
            if needed == 0 {
                CloseHandle(token);
                return None;
            }
            let mut buf = vec![0u8; needed as usize];
            let ok = GetTokenInformation(
                token,
                TokenUser,
                buf.as_mut_ptr().cast(),
                needed,
                &mut needed,
            );
            CloseHandle(token);
            if ok == 0 {
                return None;
            }
            let token_user = &*(buf.as_ptr() as *const TOKEN_USER);
            let mut wide_sid: *mut u16 = std::ptr::null_mut();
            if ConvertSidToStringSidW(token_user.User.Sid, &mut wide_sid) == 0 || wide_sid.is_null()
            {
                return None;
            }
            let mut len = 0usize;
            while *wide_sid.add(len) != 0 {
                len += 1;
            }
            let sid = String::from_utf16_lossy(std::slice::from_raw_parts(wide_sid, len));
            LocalFree(wide_sid.cast());
            if sid.is_empty() {
                None
            } else {
                Some(sid)
            }
        }
    }

    fn current_user_wake_pipe_info() -> (String, Option<String>) {
        let session_id = current_session_id();
        let user_sid = current_user_sid_string();
        let identity = user_sid
            .clone()
            .or_else(|| std::env::var("USERNAME").ok())
            .unwrap_or_else(|| "user".to_string());
        let pipe_name = build_single_instance_pipe_name(session_id, &identity);
        (pipe_name, user_sid)
    }

    unsafe fn create_wake_pipe(pipe_name: &str, user_sid: Option<&str>) -> Option<HANDLE> {
        let wide_pipe = to_wide_null(pipe_name);
        let mut sd: PSECURITY_DESCRIPTOR = std::ptr::null_mut();
        let mut sa = SECURITY_ATTRIBUTES {
            nLength: std::mem::size_of::<SECURITY_ATTRIBUTES>() as u32,
            lpSecurityDescriptor: std::ptr::null_mut(),
            bInheritHandle: 0,
        };
        let sa_ptr = if let Some(sid) = user_sid {
            let sddl = to_wide_null(&format!("D:(A;;GA;;;{sid})"));
            if ConvertStringSecurityDescriptorToSecurityDescriptorW(
                sddl.as_ptr(),
                SDDL_REVISION_1,
                &mut sd,
                std::ptr::null_mut(),
            ) != 0
                && !sd.is_null()
            {
                sa.lpSecurityDescriptor = sd;
                &sa as *const SECURITY_ATTRIBUTES
            } else {
                std::ptr::null()
            }
        } else {
            std::ptr::null()
        };

        let pipe = CreateNamedPipeW(
            wide_pipe.as_ptr(),
            PIPE_ACCESS_INBOUND | FILE_FLAG_FIRST_PIPE_INSTANCE,
            PIPE_TYPE_BYTE | PIPE_READMODE_BYTE | PIPE_WAIT | PIPE_REJECT_REMOTE_CLIENTS,
            1,
            256,
            256,
            0,
            sa_ptr,
        );

        if !sd.is_null() {
            LocalFree(sd.cast());
        }

        if pipe.is_null() || pipe == INVALID_HANDLE_VALUE {
            None
        } else {
            Some(pipe)
        }
    }

    unsafe fn send_wake_signal(pipe_name: &str) {
        let wide_pipe = to_wide_null(pipe_name);
        // Retry briefly so an early second-instance launch that races with primary startup
        // still delivers its wake signal once the pipe is created or becomes available.
        for _ in 0..20 {
            let handle = CreateFileW(
                wide_pipe.as_ptr(),
                GENERIC_WRITE,
                0,
                std::ptr::null(),
                OPEN_EXISTING,
                FILE_ATTRIBUTE_NORMAL,
                std::ptr::null_mut(),
            );
            if !handle.is_null() && handle != INVALID_HANDLE_VALUE {
                let mut written = 0u32;
                let _ = WriteFile(
                    handle,
                    SINGLE_INSTANCE_WAKE_PAYLOAD.as_ptr(),
                    SINGLE_INSTANCE_WAKE_PAYLOAD.len() as u32,
                    &mut written,
                    std::ptr::null_mut(),
                );
                let _ = FlushFileBuffers(handle);
                CloseHandle(handle);
                return;
            }
            let err = GetLastError();
            if err == ERROR_PIPE_BUSY {
                let _ = WaitNamedPipeW(wide_pipe.as_ptr(), 200);
            } else if err == ERROR_FILE_NOT_FOUND {
                thread::sleep(Duration::from_millis(100));
            } else {
                return;
            }
        }
    }

    struct SendHandle(HANDLE);
    unsafe impl Send for SendHandle {}

    impl SendHandle {
        fn raw(&self) -> HANDLE {
            self.0
        }
    }

    impl Drop for SendHandle {
        fn drop(&mut self) {
            unsafe {
                if !self.0.is_null() && self.0 != INVALID_HANDLE_VALUE {
                    CloseHandle(self.0);
                }
            }
        }
    }

    pub struct SingleInstanceGuard {
        handle: HANDLE,
        pipe_handle: Option<HANDLE>,
    }

    impl SingleInstanceGuard {
        pub fn acquire(mutex_name: &str, wake_existing: bool) -> Option<Self> {
            unsafe {
                let wide_name = to_wide_null(mutex_name);
                let handle = CreateMutexW(std::ptr::null(), 0, wide_name.as_ptr());
                if handle.is_null() || handle == INVALID_HANDLE_VALUE {
                    return None;
                }
                let (pipe_name, user_sid) = current_user_wake_pipe_info();
                if GetLastError() == ERROR_ALREADY_EXISTS {
                    CloseHandle(handle);
                    if wake_existing {
                        send_wake_signal(&pipe_name);
                    }
                    return None;
                }
                let pipe_handle = create_wake_pipe(&pipe_name, user_sid.as_deref());
                Some(Self {
                    handle,
                    pipe_handle,
                })
            }
        }

        pub fn start_wake_listener<F>(&mut self, terminating: Arc<AtomicBool>, on_wake: F)
        where
            F: Fn() + Send + 'static,
        {
            let Some(raw_pipe) = self.pipe_handle.take() else {
                return;
            };
            let pipe = SendHandle(raw_pipe);
            thread::spawn(move || {
                let pipe = pipe;
                loop {
                    if terminating.load(Ordering::SeqCst) {
                        break;
                    }
                    let connected = unsafe {
                        ConnectNamedPipe(pipe.raw(), std::ptr::null_mut()) != 0
                            || GetLastError() == ERROR_PIPE_CONNECTED
                    };
                    if terminating.load(Ordering::SeqCst) {
                        unsafe {
                            let _ = DisconnectNamedPipe(pipe.raw());
                        }
                        break;
                    }
                    if connected {
                        let mut buf = [0u8; 64];
                        let mut bytes_read = 0u32;
                        let ok = unsafe {
                            ReadFile(
                                pipe.raw(),
                                buf.as_mut_ptr(),
                                buf.len() as u32,
                                &mut bytes_read,
                                std::ptr::null_mut(),
                            )
                        };
                        unsafe {
                            let _ = DisconnectNamedPipe(pipe.raw());
                        }
                        if ok != 0
                            && bytes_read > 0
                            && is_valid_wake_payload(&buf[..bytes_read as usize])
                        {
                            on_wake();
                        }
                    } else {
                        thread::sleep(Duration::from_millis(50));
                    }
                }
            });
        }
    }

    impl Drop for SingleInstanceGuard {
        fn drop(&mut self) {
            unsafe {
                if let Some(pipe) = self.pipe_handle.take() {
                    if !pipe.is_null() && pipe != INVALID_HANDLE_VALUE {
                        CloseHandle(pipe);
                    }
                }
                if !self.handle.is_null() && self.handle != INVALID_HANDLE_VALUE {
                    CloseHandle(self.handle);
                }
            }
        }
    }

    pub struct JobObjectGuard {
        handle: HANDLE,
    }

    // Win32 kernel Job Object handles are process-wide and safe to send across threads
    // when access is synchronized (held inside Mutex<HubState>).
    unsafe impl Send for JobObjectGuard {}

    impl JobObjectGuard {
        pub fn new() -> Option<Self> {
            unsafe {
                let handle = CreateJobObjectW(std::ptr::null(), std::ptr::null());
                if handle.is_null() || handle == INVALID_HANDLE_VALUE {
                    return None;
                }
                let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = std::mem::zeroed();
                info.BasicLimitInformation.LimitFlags =
                    JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE | JOB_OBJECT_LIMIT_BREAKAWAY_OK;
                let ok = SetInformationJobObject(
                    handle,
                    JobObjectExtendedLimitInformation,
                    (&info as *const JOBOBJECT_EXTENDED_LIMIT_INFORMATION).cast(),
                    std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
                );
                if ok == 0 {
                    CloseHandle(handle);
                    return None;
                }
                Some(Self { handle })
            }
        }

        pub fn assign_child(&self, child: &Child) {
            unsafe {
                let raw = child.as_raw_handle() as HANDLE;
                let _ = AssignProcessToJobObject(self.handle, raw);
            }
        }
    }

    impl Drop for JobObjectGuard {
        fn drop(&mut self) {
            unsafe {
                if !self.handle.is_null() && self.handle != INVALID_HANDLE_VALUE {
                    CloseHandle(self.handle);
                }
            }
        }
    }

    pub fn set_window_dark_mode(hwnd: isize, is_dark: bool) {
        unsafe {
            let hwnd_ptr = hwnd as HWND;
            let dark: i32 = if is_dark { 1 } else { 0 };
            let _ = DwmSetWindowAttribute(
                hwnd_ptr,
                DWMWA_USE_IMMERSIVE_DARK_MODE as u32,
                (&dark as *const i32).cast(),
                std::mem::size_of::<i32>() as u32,
            );
        }
    }

    pub fn apply_window_chrome(hwnd: isize, is_dark: bool) {
        set_window_dark_mode(hwnd, is_dark);
        unsafe {
            let hwnd_ptr = hwnd as HWND;
            let corner = DWMWCP_ROUND;
            let _ = DwmSetWindowAttribute(
                hwnd_ptr,
                DWMWA_WINDOW_CORNER_PREFERENCE as u32,
                (&corner as *const i32).cast(),
                std::mem::size_of::<i32>() as u32,
            );
        }
    }

    pub fn get_monitor_work_area(hwnd: isize) -> Option<MonitorWorkArea> {
        unsafe {
            let hwnd_ptr = hwnd as HWND;
            if hwnd_ptr.is_null() {
                return None;
            }
            let monitor = MonitorFromWindow(hwnd_ptr, MONITOR_DEFAULTTONEAREST);
            if monitor.is_null() {
                return None;
            }
            let mut info: MONITORINFO = std::mem::zeroed();
            info.cbSize = std::mem::size_of::<MONITORINFO>() as u32;
            if GetMonitorInfoW(monitor, &mut info) == 0 {
                return None;
            }
            let width = info.rcWork.right.saturating_sub(info.rcWork.left);
            let height = info.rcWork.bottom.saturating_sub(info.rcWork.top);
            if width <= 0 || height <= 0 {
                return None;
            }
            Some(MonitorWorkArea {
                x: info.rcWork.left,
                y: info.rcWork.top,
                width: width as u32,
                height: height as u32,
            })
        }
    }

    pub fn show_window_no_activate(hwnd: isize) {
        unsafe {
            let hwnd_ptr = hwnd as HWND;
            if hwnd_ptr.is_null() {
                return;
            }
            ShowWindow(hwnd_ptr, SW_SHOWNOACTIVATE);
        }
    }

    pub fn request_window_attention(hwnd: isize) {
        unsafe {
            let hwnd_ptr = hwnd as HWND;
            if hwnd_ptr.is_null() || GetForegroundWindow() == hwnd_ptr {
                return;
            }
            let info = FLASHWINFO {
                cbSize: std::mem::size_of::<FLASHWINFO>() as u32,
                hwnd: hwnd_ptr,
                dwFlags: FLASHW_TRAY | FLASHW_TIMERNOFG,
                uCount: 3,
                dwTimeout: 0,
            };
            let _ = FlashWindowEx(&info);
        }
    }

    pub fn fill_random_bytes(buf: &mut [u8]) -> bool {
        unsafe {
            BCryptGenRandom(
                std::ptr::null_mut(),
                buf.as_mut_ptr(),
                buf.len() as u32,
                BCRYPT_USE_SYSTEM_PREFERRED_RNG,
            ) == 0
        }
    }

    pub fn detect_system_locale() -> String {
        unsafe {
            let mut buf = [0u16; 85];
            let len = GetUserDefaultLocaleName(buf.as_mut_ptr(), buf.len() as i32);
            if len > 1 {
                return String::from_utf16_lossy(&buf[..(len as usize - 1)]);
            }
        }
        "en-US".to_string()
    }

    pub fn detect_system_dark_mode() -> bool {
        unsafe {
            let subkey =
                to_wide_null(r"Software\Microsoft\Windows\CurrentVersion\Themes\Personalize");
            let value_name = to_wide_null("AppsUseLightTheme");
            let mut value: u32 = 1;
            let mut data_size: u32 = std::mem::size_of::<u32>() as u32;
            let status = RegGetValueW(
                HKEY_CURRENT_USER,
                subkey.as_ptr(),
                value_name.as_ptr(),
                RRF_RT_REG_DWORD,
                std::ptr::null_mut(),
                (&mut value as *mut u32).cast(),
                &mut data_size,
            );
            status == ERROR_SUCCESS && value == 0
        }
    }

    pub fn show_error_yes_no_dialog(title: &str, message: &str) -> bool {
        unsafe {
            let wide_title = to_wide_null(title);
            let wide_msg = to_wide_null(message);
            let res = MessageBoxW(
                std::ptr::null_mut(),
                wide_msg.as_ptr(),
                wide_title.as_ptr(),
                MB_ICONERROR | MB_YESNO,
            );
            res == IDYES
        }
    }

    pub fn dpapi_protect(plaintext: &[u8]) -> Result<Vec<u8>, String> {
        unsafe {
            let mut in_buf = plaintext.to_vec();
            let in_blob = CRYPT_INTEGER_BLOB {
                cbData: in_buf.len() as u32,
                pbData: in_buf.as_mut_ptr(),
            };
            let mut out_blob = CRYPT_INTEGER_BLOB {
                cbData: 0,
                pbData: std::ptr::null_mut(),
            };
            let ok = CryptProtectData(
                &in_blob,
                std::ptr::null(),
                std::ptr::null(),
                std::ptr::null_mut(),
                std::ptr::null(),
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut out_blob,
            );
            if ok == 0 || out_blob.pbData.is_null() {
                return Err(format!(
                    "CryptProtectData failed (error {})",
                    GetLastError()
                ));
            }
            let slice = std::slice::from_raw_parts(out_blob.pbData, out_blob.cbData as usize);
            let protected = slice.to_vec();
            LocalFree(out_blob.pbData as _);
            Ok(protected)
        }
    }

    pub fn dpapi_unprotect(ciphertext: &[u8]) -> Result<Vec<u8>, String> {
        unsafe {
            let mut in_buf = ciphertext.to_vec();
            let in_blob = CRYPT_INTEGER_BLOB {
                cbData: in_buf.len() as u32,
                pbData: in_buf.as_mut_ptr(),
            };
            let mut out_blob = CRYPT_INTEGER_BLOB {
                cbData: 0,
                pbData: std::ptr::null_mut(),
            };
            let ok = CryptUnprotectData(
                &in_blob,
                std::ptr::null_mut(),
                std::ptr::null(),
                std::ptr::null_mut(),
                std::ptr::null(),
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut out_blob,
            );
            if ok == 0 || out_blob.pbData.is_null() {
                return Err(format!(
                    "CryptUnprotectData failed (error {})",
                    GetLastError()
                ));
            }
            let slice = std::slice::from_raw_parts(out_blob.pbData, out_blob.cbData as usize);
            let plaintext = slice.to_vec();
            LocalFree(out_blob.pbData as _);
            Ok(plaintext)
        }
    }
}

#[cfg(not(windows))]
mod imp {
    use super::MonitorWorkArea;
    use std::fs::File;
    use std::io::Read;
    use std::process::Child;
    use std::sync::{atomic::AtomicBool, Arc};

    pub struct SingleInstanceGuard;
    impl SingleInstanceGuard {
        pub fn acquire(_mutex_name: &str, _wake_existing: bool) -> Option<Self> {
            Some(Self)
        }

        pub fn start_wake_listener<F>(&mut self, _terminating: Arc<AtomicBool>, _on_wake: F)
        where
            F: Fn() + Send + 'static,
        {
        }
    }

    pub struct JobObjectGuard;
    impl JobObjectGuard {
        pub fn new() -> Option<Self> {
            Some(Self)
        }
        pub fn assign_child(&self, _child: &Child) {}
    }

    #[allow(dead_code)]
    pub fn set_window_dark_mode(_hwnd: isize, _is_dark: bool) {}

    #[allow(dead_code)]
    pub fn apply_window_chrome(_hwnd: isize, _is_dark: bool) {}

    #[allow(dead_code)]
    pub fn get_monitor_work_area(_hwnd: isize) -> Option<MonitorWorkArea> {
        None
    }

    #[allow(dead_code)]
    pub fn show_window_no_activate(_hwnd: isize) {}

    #[allow(dead_code)]
    pub fn request_window_attention(_hwnd: isize) {}

    pub fn fill_random_bytes(buf: &mut [u8]) -> bool {
        if let Ok(mut f) = File::open("/dev/urandom") {
            return f.read_exact(buf).is_ok();
        }
        false
    }

    pub fn detect_system_locale() -> String {
        std::env::var("LANG").unwrap_or_else(|_| "en-US".to_string())
    }

    pub fn detect_system_dark_mode() -> bool {
        false
    }

    pub fn show_error_yes_no_dialog(_title: &str, _message: &str) -> bool {
        false
    }

    #[allow(dead_code)]
    pub fn install_end_session_handler<F>(
        _hwnd: isize,
        _titlebar_state: Arc<super::TitlebarHitTestState>,
        _on_end_session: F,
    ) -> bool
    where
        F: Fn(super::EndSessionReason) + Send + 'static,
    {
        false
    }

    #[allow(dead_code)]
    pub fn sync_webview_child_nchittest_subclasses(
        _hwnd: isize,
        _titlebar_state: &Arc<super::TitlebarHitTestState>,
    ) {
    }

    pub fn dpapi_protect(_plaintext: &[u8]) -> Result<Vec<u8>, String> {
        Err("DPAPI is only available on Windows".to_string())
    }

    pub fn dpapi_unprotect(_ciphertext: &[u8]) -> Result<Vec<u8>, String> {
        Err("DPAPI is only available on Windows".to_string())
    }
}

#[allow(unused_imports)]
pub use imp::{
    apply_window_chrome, detect_system_dark_mode, detect_system_locale, dpapi_protect,
    dpapi_unprotect, fill_random_bytes, get_monitor_work_area, install_end_session_handler,
    request_window_attention, set_window_dark_mode, show_error_yes_no_dialog,
    show_window_no_activate, sync_webview_child_nchittest_subclasses, JobObjectGuard,
    SingleInstanceGuard,
};

pub fn assign_child_to_job(job: &Option<JobObjectGuard>, child: &Child) {
    if let Some(guard) = job {
        guard.assign_child(child);
    }
}
