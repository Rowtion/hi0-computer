//! Windows-specific native integrations:
//! - Single-instance Named Mutex + user-scoped Named Pipe wake channel
//! - Win32 Restart Manager (`WM_QUERYENDSESSION` / `WM_ENDSESSION`) graceful shutdown subclass
//! - Win32 Job Object (`JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE | JOB_OBJECT_LIMIT_BREAKAWAY_OK`) so embedded `node.exe` never leaks while allowing detached updaters to break away
//! - Windows 11 DWM rounded corners & dark-mode titlebar hint
//! - Taskbar attention flash (`FlashWindowEx`)
//! - CSPRNG random bytes (`BCryptGenRandom`)
//! - System UI locale detection
//! - PE `VS_FIXEDFILEINFO` file version metadata lookup

use std::process::Child;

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

/// Convert an `(r, g, b, _a)` tuple into a Win32 `COLORREF` (`0x00BBGGRR`).
#[cfg_attr(not(windows), allow(dead_code))]
pub const fn rgba_to_colorref((r, g, b, _a): (u8, u8, u8, u8)) -> u32 {
    (r as u32) | ((g as u32) << 8) | ((b as u32) << 16)
}

/// Canonical Win32 `COLORREF` (`0x00BBGGRR`) matching `ThemePreference::webview_background_rgba`.
#[cfg_attr(not(windows), allow(dead_code))]
pub fn window_background_colorref(is_dark: bool) -> u32 {
    rgba_to_colorref(crate::runtime::ThemePreference::webview_background_rgba(
        is_dark,
    ))
}

#[cfg(windows)]
mod imp {
    use super::{
        classify_end_session, window_background_colorref, EndSessionAction, EndSessionReason,
        MonitorWorkArea,
    };
    use std::collections::HashMap;
    use std::ffi::OsStr;
    use std::os::windows::ffi::OsStrExt;
    use std::os::windows::io::AsRawHandle;
    use std::path::Path;
    use std::process::Child;
    use std::sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex, OnceLock,
    };
    use std::thread;
    use std::time::Duration;
    use windows_sys::Win32::Foundation::{
        CloseHandle, GetLastError, LocalFree, ERROR_ACCESS_DENIED, ERROR_ALREADY_EXISTS,
        ERROR_FILE_NOT_FOUND, ERROR_IO_PENDING, ERROR_OPERATION_ABORTED, ERROR_PIPE_BUSY,
        ERROR_PIPE_CONNECTED, ERROR_SUCCESS, GENERIC_WRITE, HANDLE, HWND, INVALID_HANDLE_VALUE,
        LPARAM, LRESULT, RECT, WAIT_OBJECT_0, WPARAM,
    };
    use windows_sys::Win32::Globalization::GetUserDefaultLocaleName;
    use windows_sys::Win32::Graphics::Dwm::{
        DwmSetWindowAttribute, DWMWA_USE_IMMERSIVE_DARK_MODE, DWMWA_WINDOW_CORNER_PREFERENCE,
        DWMWCP_ROUND,
    };
    use windows_sys::Win32::Graphics::Gdi::{
        CreateSolidBrush, DeleteObject, FillRect, GetMonitorInfoW, InvalidateRect,
        MonitorFromWindow, HBRUSH, HDC, MONITORINFO, MONITOR_DEFAULTTONEAREST,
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
        CreateFileW, FlushFileBuffers, GetFileVersionInfoSizeW, GetFileVersionInfoW, ReadFile,
        VerQueryValueW, WriteFile, FILE_ATTRIBUTE_NORMAL, FILE_FLAG_FIRST_PIPE_INSTANCE,
        FILE_FLAG_OVERLAPPED, OPEN_EXISTING, PIPE_ACCESS_INBOUND, VS_FFI_SIGNATURE,
        VS_FIXEDFILEINFO,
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
        CreateEventW, CreateMutexW, GetCurrentProcess, GetCurrentProcessId, OpenProcessToken,
        ResetEvent, SetEvent, WaitForMultipleObjects, WaitForSingleObject, INFINITE,
    };
    use windows_sys::Win32::System::IO::{CancelIoEx, GetOverlappedResult, OVERLAPPED};
    use windows_sys::Win32::UI::Shell::{DefSubclassProc, RemoveWindowSubclass, SetWindowSubclass};
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        FlashWindowEx, GetClientRect, GetForegroundWindow, MessageBoxW, ShowWindow, FLASHWINFO,
        FLASHW_TIMERNOFG, FLASHW_TRAY, IDYES, MB_ICONERROR, MB_OK, MB_YESNO, SW_SHOWNOACTIVATE,
        WM_ENDSESSION, WM_ERASEBKGND, WM_NCDESTROY, WM_QUERYENDSESSION,
    };

    use super::{
        build_single_instance_pipe_name, is_valid_wake_payload, SINGLE_INSTANCE_WAKE_PAYLOAD,
    };

    const END_SESSION_SUBCLASS_ID: usize = 0x4869_3001;
    type EndSessionCallback = Box<dyn Fn(EndSessionReason) + Send + 'static>;

    struct SubclassRegistryEntry {
        is_dark: Arc<AtomicBool>,
        state_ptr: usize,
    }

    fn subclass_registry() -> &'static Mutex<HashMap<isize, SubclassRegistryEntry>> {
        static REGISTRY: OnceLock<Mutex<HashMap<isize, SubclassRegistryEntry>>> = OnceLock::new();
        REGISTRY.get_or_init(|| Mutex::new(HashMap::new()))
    }

    struct WindowSubclassState {
        on_end_session: EndSessionCallback,
        is_dark: Arc<AtomicBool>,
        dark_brush: HBRUSH,
        light_brush: HBRUSH,
    }

    impl WindowSubclassState {
        fn new(on_end_session: EndSessionCallback, is_dark: Arc<AtomicBool>) -> Self {
            let dark_brush = unsafe { CreateSolidBrush(window_background_colorref(true)) };
            let light_brush = unsafe { CreateSolidBrush(window_background_colorref(false)) };
            Self {
                on_end_session,
                is_dark,
                dark_brush,
                light_brush,
            }
        }

        fn active_brush(&self) -> HBRUSH {
            if self.is_dark.load(Ordering::Relaxed) {
                self.dark_brush
            } else {
                self.light_brush
            }
        }
    }

    impl Drop for WindowSubclassState {
        fn drop(&mut self) {
            unsafe {
                if !self.dark_brush.is_null() {
                    let _ = DeleteObject(self.dark_brush);
                }
                if !self.light_brush.is_null() {
                    let _ = DeleteObject(self.light_brush);
                }
            }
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
            WM_ERASEBKGND => {
                if ref_data != 0 && wparam != 0 {
                    let state = &*(ref_data as *const WindowSubclassState);
                    let brush = state.active_brush();
                    if !brush.is_null() {
                        let hdc = wparam as HDC;
                        let mut rect: RECT = std::mem::zeroed();
                        if GetClientRect(hwnd, &mut rect) != 0 {
                            let _ = FillRect(hdc, &rect, brush);
                            return 1;
                        }
                    }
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
                        let state = &*(ref_data as *const WindowSubclassState);
                        (state.on_end_session)(reason);
                    }
                }
                0
            }
            WM_NCDESTROY => {
                let _ = RemoveWindowSubclass(hwnd, Some(end_session_subclass_proc), subclass_id);
                if let Ok(mut reg) = subclass_registry().lock() {
                    if reg
                        .get(&(hwnd as isize))
                        .is_some_and(|entry| entry.state_ptr == ref_data)
                    {
                        reg.remove(&(hwnd as isize));
                    }
                }
                if ref_data != 0 {
                    drop(Box::from_raw(ref_data as *mut WindowSubclassState));
                }
                DefSubclassProc(hwnd, msg, wparam, lparam)
            }
            _ => DefSubclassProc(hwnd, msg, wparam, lparam),
        }
    }

    pub fn install_end_session_handler<F>(
        hwnd: isize,
        initial_is_dark: bool,
        on_end_session: F,
    ) -> bool
    where
        F: Fn(EndSessionReason) + Send + 'static,
    {
        let hwnd_ptr = hwnd as HWND;
        if hwnd_ptr.is_null() {
            return false;
        }
        let is_dark = Arc::new(AtomicBool::new(initial_is_dark));
        let state = Box::new(WindowSubclassState::new(
            Box::new(on_end_session),
            Arc::clone(&is_dark),
        ));
        let raw_ptr = Box::into_raw(state) as usize;
        unsafe {
            let ok = SetWindowSubclass(
                hwnd_ptr,
                Some(end_session_subclass_proc),
                END_SESSION_SUBCLASS_ID,
                raw_ptr,
            );
            if ok == 0 {
                drop(Box::from_raw(raw_ptr as *mut WindowSubclassState));
                return false;
            }
            let prev_ptr = subclass_registry()
                .lock()
                .ok()
                .and_then(|mut reg| {
                    reg.insert(
                        hwnd,
                        SubclassRegistryEntry {
                            is_dark,
                            state_ptr: raw_ptr,
                        },
                    )
                })
                .map(|prev| prev.state_ptr)
                .unwrap_or(0);
            if prev_ptr != 0 && prev_ptr != raw_ptr {
                drop(Box::from_raw(prev_ptr as *mut WindowSubclassState));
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

        // Retry briefly on ERROR_ACCESS_DENIED so a fast restart (e.g. QuitForUpdate or
        // immediate relaunch) still creates the first pipe instance if the previous process is
        // finishing teardown.
        let mut pipe = INVALID_HANDLE_VALUE;
        let mut last_err = 0u32;
        for attempt in 0..20 {
            pipe = CreateNamedPipeW(
                wide_pipe.as_ptr(),
                PIPE_ACCESS_INBOUND | FILE_FLAG_FIRST_PIPE_INSTANCE | FILE_FLAG_OVERLAPPED,
                PIPE_TYPE_BYTE | PIPE_READMODE_BYTE | PIPE_WAIT | PIPE_REJECT_REMOTE_CLIENTS,
                1,
                256,
                256,
                0,
                sa_ptr,
            );
            if !pipe.is_null() && pipe != INVALID_HANDLE_VALUE {
                break;
            }
            last_err = GetLastError();
            if last_err == ERROR_ACCESS_DENIED && attempt + 1 < 20 {
                thread::sleep(Duration::from_millis(50));
            } else {
                break;
            }
        }

        if !sd.is_null() {
            LocalFree(sd.cast());
        }

        if pipe.is_null() || pipe == INVALID_HANDLE_VALUE {
            crate::runtime::log_shell(&format!(
                "failed to create single-instance wake pipe {pipe_name}: Win32 error {last_err}"
            ));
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

    struct RawHandleCopy(HANDLE);
    unsafe impl Send for RawHandleCopy {}

    enum OverlappedOutcome {
        Completed(u32),
        Shutdown,
        Error,
    }

    unsafe fn is_event_signaled(event: HANDLE) -> bool {
        WaitForSingleObject(event, 0) == WAIT_OBJECT_0
    }

    unsafe fn wait_overlapped_or_shutdown(
        pipe: HANDLE,
        ov: &mut OVERLAPPED,
        io_event: HANDLE,
        shutdown_event: HANDLE,
    ) -> OverlappedOutcome {
        let handles = [shutdown_event, io_event];
        let wait = WaitForMultipleObjects(2, handles.as_ptr(), 0, INFINITE);
        if wait == WAIT_OBJECT_0 {
            let _ = CancelIoEx(pipe, ov);
            let mut transferred = 0u32;
            // Wait for the canceled I/O to finish before `ov` (and any caller buffer) leaves scope.
            let _ = GetOverlappedResult(pipe, ov, &mut transferred, 1);
            return OverlappedOutcome::Shutdown;
        }
        if wait == WAIT_OBJECT_0 + 1 {
            let mut transferred = 0u32;
            if GetOverlappedResult(pipe, ov, &mut transferred, 0) != 0 {
                return OverlappedOutcome::Completed(transferred);
            }
            if GetLastError() == ERROR_OPERATION_ABORTED {
                return OverlappedOutcome::Shutdown;
            }
            return OverlappedOutcome::Error;
        }
        let _ = CancelIoEx(pipe, ov);
        let mut transferred = 0u32;
        let _ = GetOverlappedResult(pipe, ov, &mut transferred, 1);
        OverlappedOutcome::Error
    }

    pub struct SingleInstanceGuard {
        handle: HANDLE,
        pipe_handle: Option<HANDLE>,
        shutdown_event: Option<HANDLE>,
        listener_thread: Option<thread::JoinHandle<()>>,
    }

    impl SingleInstanceGuard {
        pub fn acquire(mutex_name: &str, wake_existing: bool) -> Option<Self> {
            unsafe {
                let wide_name = to_wide_null(mutex_name);
                let handle = CreateMutexW(std::ptr::null(), 0, wide_name.as_ptr());
                if handle.is_null() || handle == INVALID_HANDLE_VALUE {
                    return None;
                }
                let last_error = GetLastError();
                if last_error == ERROR_ALREADY_EXISTS {
                    CloseHandle(handle);
                    if wake_existing {
                        let (pipe_name, _) = current_user_wake_pipe_info();
                        send_wake_signal(&pipe_name);
                    }
                    return None;
                }
                let (pipe_name, user_sid) = current_user_wake_pipe_info();
                let pipe_handle = create_wake_pipe(&pipe_name, user_sid.as_deref());
                Some(Self {
                    handle,
                    pipe_handle,
                    shutdown_event: None,
                    listener_thread: None,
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
            let shutdown_event = unsafe { CreateEventW(std::ptr::null(), 1, 0, std::ptr::null()) };
            if shutdown_event.is_null() || shutdown_event == INVALID_HANDLE_VALUE {
                let err = unsafe { GetLastError() };
                crate::runtime::log_shell(&format!(
                    "failed to create wake listener shutdown event: Win32 error {err}"
                ));
                self.pipe_handle = Some(raw_pipe);
                return;
            }
            let io_event = unsafe { CreateEventW(std::ptr::null(), 1, 0, std::ptr::null()) };
            if io_event.is_null() || io_event == INVALID_HANDLE_VALUE {
                let err = unsafe { GetLastError() };
                crate::runtime::log_shell(&format!(
                    "failed to create wake listener I/O event: Win32 error {err}"
                ));
                unsafe {
                    CloseHandle(shutdown_event);
                }
                self.pipe_handle = Some(raw_pipe);
                return;
            }

            self.shutdown_event = Some(shutdown_event);
            let pipe = SendHandle(raw_pipe);
            let io_event = SendHandle(io_event);
            let shutdown_copy = RawHandleCopy(shutdown_event);
            let listener = thread::spawn(move || {
                let pipe = pipe;
                let io_event = io_event;
                let shutdown_copy = shutdown_copy;
                loop {
                    if terminating.load(Ordering::SeqCst)
                        || unsafe { is_event_signaled(shutdown_copy.0) }
                    {
                        break;
                    }

                    unsafe {
                        let _ = ResetEvent(io_event.raw());
                    }
                    let mut connect_ov: OVERLAPPED = unsafe { std::mem::zeroed() };
                    connect_ov.hEvent = io_event.raw();

                    let connected = unsafe {
                        if ConnectNamedPipe(pipe.raw(), &mut connect_ov) != 0 {
                            true
                        } else {
                            match GetLastError() {
                                ERROR_PIPE_CONNECTED => true,
                                ERROR_IO_PENDING => match wait_overlapped_or_shutdown(
                                    pipe.raw(),
                                    &mut connect_ov,
                                    io_event.raw(),
                                    shutdown_copy.0,
                                ) {
                                    OverlappedOutcome::Completed(_) => true,
                                    OverlappedOutcome::Shutdown => break,
                                    OverlappedOutcome::Error => false,
                                },
                                ERROR_OPERATION_ABORTED => break,
                                _ => false,
                            }
                        }
                    };

                    if terminating.load(Ordering::SeqCst)
                        || unsafe { is_event_signaled(shutdown_copy.0) }
                    {
                        if connected {
                            unsafe {
                                let _ = DisconnectNamedPipe(pipe.raw());
                            }
                        }
                        break;
                    }

                    if connected {
                        let mut buf = [0u8; 64];
                        let mut bytes_read = 0u32;
                        unsafe {
                            let _ = ResetEvent(io_event.raw());
                        }
                        let mut read_ov: OVERLAPPED = unsafe { std::mem::zeroed() };
                        read_ov.hEvent = io_event.raw();

                        let mut shutdown_requested = false;
                        let read_ok = unsafe {
                            if ReadFile(
                                pipe.raw(),
                                buf.as_mut_ptr(),
                                buf.len() as u32,
                                &mut bytes_read,
                                &mut read_ov,
                            ) != 0
                            {
                                true
                            } else {
                                match GetLastError() {
                                    ERROR_IO_PENDING => match wait_overlapped_or_shutdown(
                                        pipe.raw(),
                                        &mut read_ov,
                                        io_event.raw(),
                                        shutdown_copy.0,
                                    ) {
                                        OverlappedOutcome::Completed(n) => {
                                            bytes_read = n;
                                            true
                                        }
                                        OverlappedOutcome::Shutdown => {
                                            shutdown_requested = true;
                                            false
                                        }
                                        OverlappedOutcome::Error => false,
                                    },
                                    ERROR_OPERATION_ABORTED => {
                                        shutdown_requested = true;
                                        false
                                    }
                                    _ => false,
                                }
                            }
                        };

                        unsafe {
                            let _ = DisconnectNamedPipe(pipe.raw());
                        }
                        if shutdown_requested {
                            break;
                        }
                        if read_ok
                            && bytes_read > 0
                            && is_valid_wake_payload(&buf[..bytes_read as usize])
                            && !terminating.load(Ordering::SeqCst)
                        {
                            on_wake();
                        }
                    } else if unsafe { WaitForSingleObject(shutdown_copy.0, 50) == WAIT_OBJECT_0 } {
                        break;
                    }
                }
            });
            self.listener_thread = Some(listener);
        }
    }

    impl Drop for SingleInstanceGuard {
        fn drop(&mut self) {
            unsafe {
                if let Some(shutdown_event) = self.shutdown_event {
                    if !shutdown_event.is_null() && shutdown_event != INVALID_HANDLE_VALUE {
                        let _ = SetEvent(shutdown_event);
                    }
                }
            }
            if let Some(listener) = self.listener_thread.take() {
                let _ = listener.join();
            }
            unsafe {
                if let Some(shutdown_event) = self.shutdown_event.take() {
                    if !shutdown_event.is_null() && shutdown_event != INVALID_HANDLE_VALUE {
                        CloseHandle(shutdown_event);
                    }
                }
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
            if hwnd_ptr.is_null() {
                return;
            }
            let dark: i32 = if is_dark { 1 } else { 0 };
            let _ = DwmSetWindowAttribute(
                hwnd_ptr,
                DWMWA_USE_IMMERSIVE_DARK_MODE as u32,
                (&dark as *const i32).cast(),
                std::mem::size_of::<i32>() as u32,
            );
            let dark_flag = subclass_registry()
                .lock()
                .ok()
                .and_then(|reg| reg.get(&hwnd).map(|entry| Arc::clone(&entry.is_dark)));
            if let Some(flag) = dark_flag {
                let prev = flag.swap(is_dark, Ordering::Relaxed);
                if prev != is_dark {
                    let _ = InvalidateRect(hwnd_ptr, std::ptr::null(), 1);
                }
            }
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

    pub fn show_error_ok_dialog(title: &str, message: &str) {
        unsafe {
            let wide_title = to_wide_null(title);
            let wide_msg = to_wide_null(message);
            MessageBoxW(
                std::ptr::null_mut(),
                wide_msg.as_ptr(),
                wide_title.as_ptr(),
                MB_ICONERROR | MB_OK,
            );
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

    /// Read the PE `VS_FIXEDFILEINFO` major file version (`dwFileVersionMS >> 16`) from `path`
    /// in-process without spawning a child process. Returns `None` if the file lacks valid
    /// non-zero PE version metadata.
    pub fn read_pe_file_major_version(path: &Path) -> Option<u32> {
        let wide_path: Vec<u16> = path
            .as_os_str()
            .encode_wide()
            .chain(std::iter::once(0))
            .collect();

        unsafe {
            let mut handle: u32 = 0;
            let size = GetFileVersionInfoSizeW(wide_path.as_ptr(), &mut handle);
            if size == 0 {
                return None;
            }

            let mut buf = vec![0u8; size as usize];
            if GetFileVersionInfoW(wide_path.as_ptr(), handle, size, buf.as_mut_ptr().cast()) == 0 {
                return None;
            }

            let sub_block = [b'\\' as u16, 0];
            let mut value_ptr: *mut std::ffi::c_void = std::ptr::null_mut();
            let mut value_len: u32 = 0;
            if VerQueryValueW(
                buf.as_ptr().cast(),
                sub_block.as_ptr(),
                &mut value_ptr,
                &mut value_len,
            ) == 0
                || value_ptr.is_null()
                || (value_len as usize) < std::mem::size_of::<VS_FIXEDFILEINFO>()
            {
                return None;
            }

            let info = std::ptr::read_unaligned(value_ptr as *const VS_FIXEDFILEINFO);
            if info.dwSignature != VS_FFI_SIGNATURE as u32 {
                return None;
            }

            let major = info.dwFileVersionMS >> 16;
            if major == 0 {
                None
            } else {
                Some(major)
            }
        }
    }
}

#[cfg(not(windows))]
mod imp {
    use super::MonitorWorkArea;
    use std::fs::File;
    use std::io::Read;
    use std::path::Path;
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

    pub fn show_error_ok_dialog(_title: &str, _message: &str) {}

    pub fn show_error_yes_no_dialog(_title: &str, _message: &str) -> bool {
        false
    }

    #[allow(dead_code)]
    pub fn install_end_session_handler<F>(
        _hwnd: isize,
        _initial_is_dark: bool,
        _on_end_session: F,
    ) -> bool
    where
        F: Fn(super::EndSessionReason) + Send + 'static,
    {
        false
    }

    pub fn dpapi_protect(_plaintext: &[u8]) -> Result<Vec<u8>, String> {
        Err("DPAPI is only available on Windows".to_string())
    }

    pub fn dpapi_unprotect(_ciphertext: &[u8]) -> Result<Vec<u8>, String> {
        Err("DPAPI is only available on Windows".to_string())
    }

    #[allow(dead_code)]
    pub fn read_pe_file_major_version(_path: &Path) -> Option<u32> {
        None
    }
}

#[allow(unused_imports)]
pub use imp::{
    apply_window_chrome, detect_system_dark_mode, detect_system_locale, dpapi_protect,
    dpapi_unprotect, fill_random_bytes, get_monitor_work_area, install_end_session_handler,
    read_pe_file_major_version, request_window_attention, set_window_dark_mode,
    show_error_ok_dialog, show_error_yes_no_dialog, show_window_no_activate, JobObjectGuard,
    SingleInstanceGuard,
};

pub fn assign_child_to_job(job: &Option<JobObjectGuard>, child: &Child) {
    if let Some(guard) = job {
        guard.assign_child(child);
    }
}

#[cfg(all(test, windows))]
mod windows_tests {
    use super::SingleInstanceGuard;
    use std::sync::{atomic::AtomicBool, mpsc, Arc, Mutex};
    use std::time::{Duration, SystemTime, UNIX_EPOCH};

    // Both tests exercise the shared per-user wake pipe name, so serialize them within the process.
    static WAKE_PIPE_TEST_LOCK: Mutex<()> = Mutex::new(());

    fn unique_test_mutex_name(label: &str) -> String {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos();
        format!(
            "Local\\Hi0ComputerTestSingleInstance-{label}-{}-{nanos}",
            std::process::id()
        )
    }

    #[test]
    fn single_instance_guard_rejects_duplicate_and_wakes_primary() {
        let _guard = WAKE_PIPE_TEST_LOCK
            .lock()
            .unwrap_or_else(|err| err.into_inner());
        let mutex_name = unique_test_mutex_name("wake");

        let mut primary = SingleInstanceGuard::acquire(&mutex_name, false)
            .expect("primary instance should acquire unique mutex");

        let terminating = Arc::new(AtomicBool::new(false));
        let (tx, rx) = mpsc::channel();
        primary.start_wake_listener(Arc::clone(&terminating), move || {
            let _ = tx.send(());
        });

        assert!(
            SingleInstanceGuard::acquire(&mutex_name, false).is_none(),
            "duplicate acquire without wake should return None"
        );
        assert!(
            rx.recv_timeout(Duration::from_millis(100)).is_err(),
            "wake callback should not fire when wake_existing is false"
        );

        assert!(
            SingleInstanceGuard::acquire(&mutex_name, true).is_none(),
            "duplicate acquire with wake should return None"
        );
        assert!(
            rx.recv_timeout(Duration::from_secs(5)).is_ok(),
            "wake callback should fire when duplicate acquire requests wake"
        );

        drop(primary);
    }

    #[test]
    fn single_instance_guard_restart_recreates_wake_pipe_immediately() {
        let _guard = WAKE_PIPE_TEST_LOCK
            .lock()
            .unwrap_or_else(|err| err.into_inner());
        let mutex_name = unique_test_mutex_name("restart");

        let mut primary = SingleInstanceGuard::acquire(&mutex_name, false)
            .expect("primary instance should acquire unique mutex");
        let terminating = Arc::new(AtomicBool::new(false));
        primary.start_wake_listener(Arc::clone(&terminating), || {});

        // Dropping primary must cancel and join the wake listener and close the pipe handle
        // before releasing the mutex, without needing a dummy wake signal.
        drop(primary);

        let mut restarted = SingleInstanceGuard::acquire(&mutex_name, false)
            .expect("restarted instance should immediately re-acquire mutex");
        let restarted_terminating = Arc::new(AtomicBool::new(false));
        let (tx, rx) = mpsc::channel();
        restarted.start_wake_listener(Arc::clone(&restarted_terminating), move || {
            let _ = tx.send(());
        });

        assert!(
            SingleInstanceGuard::acquire(&mutex_name, true).is_none(),
            "duplicate acquire against restarted instance should return None"
        );
        assert!(
            rx.recv_timeout(Duration::from_secs(5)).is_ok(),
            "restarted instance should recreate the wake pipe and receive wake signals"
        );

        drop(restarted);
    }
}

#[cfg(test)]
mod tests {
    use super::{rgba_to_colorref, window_background_colorref};
    use crate::runtime::ThemePreference;

    #[test]
    fn rgba_to_colorref_encodes_bbggrr_order_and_ignores_alpha() {
        assert_eq!(rgba_to_colorref((0x12, 0x34, 0x56, 0xFF)), 0x0056_3412);
        assert_eq!(rgba_to_colorref((0x12, 0x34, 0x56, 0x00)), 0x0056_3412);
        assert_eq!(rgba_to_colorref((0xFF, 0x00, 0x00, 0x80)), 0x0000_00FF);
        assert_eq!(rgba_to_colorref((0x00, 0xFF, 0x00, 0x80)), 0x0000_FF00);
        assert_eq!(rgba_to_colorref((0x00, 0x00, 0xFF, 0x80)), 0x00FF_0000);
    }

    #[test]
    fn window_background_colorref_matches_dark_and_light_canvas_surfaces() {
        assert_eq!(
            rgba_to_colorref(ThemePreference::webview_background_rgba(true)),
            0x000A_0705
        );
        assert_eq!(
            rgba_to_colorref(ThemePreference::webview_background_rgba(false)),
            0x00FA_F9F9
        );
        assert_eq!(window_background_colorref(true), 0x000A_0705);
        assert_eq!(window_background_colorref(false), 0x00FA_F9F9);
    }
}
