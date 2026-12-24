//! Windows-specific native integrations:
//! - Single-instance Named Mutex + foreground activation of existing window
//! - Win32 Restart Manager (`WM_QUERYENDSESSION` / `WM_ENDSESSION`) graceful shutdown subclass
//! - Win32 Job Object (`JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE | JOB_OBJECT_LIMIT_BREAKAWAY_OK`) so embedded `node.exe` never leaks while allowing detached updaters to break away
//! - Windows 11 DWM rounded corners & dark-mode titlebar hint
//! - Taskbar attention flash (`FlashWindowEx`)
//! - CSPRNG random bytes (`BCryptGenRandom`)
//! - System UI locale detection

use std::process::Child;

/// Physical monitor work-area rectangle (excluding taskbar and docked appbars).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct MonitorWorkArea {
    pub x: i32,
    pub y: i32,
    pub width: u32,
    pub height: u32,
}

pub const ENDSESSION_CLOSEAPP_FLAG: usize = 0x0000_0001;
pub const ENDSESSION_CRITICAL_FLAG: usize = 0x4000_0000;
pub const ENDSESSION_LOGOFF_FLAG: usize = 0x8000_0000;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct EndSessionReason {
    pub close_app: bool,
    pub critical: bool,
    pub logoff: bool,
    pub raw_flags: usize,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum EndSessionAction {
    Ignore,
    GracefulShutdown(EndSessionReason),
}

/// Classify a Win32 `WM_ENDSESSION` message (`ending` corresponds to `wParam != 0`).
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

#[cfg(windows)]
mod imp {
    use super::{classify_end_session, EndSessionAction, EndSessionReason, MonitorWorkArea};
    use std::ffi::OsStr;
    use std::os::windows::ffi::OsStrExt;
    use std::os::windows::io::AsRawHandle;
    use std::process::Child;
    use windows_sys::Win32::Foundation::{
        CloseHandle, GetLastError, LocalFree, ERROR_ALREADY_EXISTS, ERROR_SUCCESS, HANDLE, HWND,
        INVALID_HANDLE_VALUE, LPARAM, LRESULT, WPARAM,
    };
    use windows_sys::Win32::Globalization::GetUserDefaultLocaleName;
    use windows_sys::Win32::Graphics::Dwm::{
        DwmSetWindowAttribute, DWMWA_USE_IMMERSIVE_DARK_MODE, DWMWA_WINDOW_CORNER_PREFERENCE,
        DWMWCP_ROUND,
    };
    use windows_sys::Win32::Graphics::Gdi::{
        GetMonitorInfoW, MonitorFromWindow, MONITORINFO, MONITOR_DEFAULTTONEAREST,
    };
    use windows_sys::Win32::Security::Cryptography::{
        BCryptGenRandom, CryptProtectData, CryptUnprotectData, BCRYPT_USE_SYSTEM_PREFERRED_RNG,
        CRYPTPROTECT_UI_FORBIDDEN, CRYPT_INTEGER_BLOB,
    };
    use windows_sys::Win32::System::JobObjects::{
        AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation,
        SetInformationJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
        JOB_OBJECT_LIMIT_BREAKAWAY_OK, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
    };
    use windows_sys::Win32::System::Registry::{
        RegGetValueW, HKEY_CURRENT_USER, RRF_RT_REG_DWORD,
    };
    use windows_sys::Win32::System::Threading::CreateMutexW;
    use windows_sys::Win32::UI::Shell::{
        DefSubclassProc, RemoveWindowSubclass, SetWindowSubclass,
    };
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        FindWindowW, FlashWindowEx, GetForegroundWindow, MessageBoxW, SetForegroundWindow,
        ShowWindow, FLASHWINFO, FLASHW_TIMERNOFG, FLASHW_TRAY, IDYES, MB_ICONERROR, MB_YESNO,
        SW_RESTORE, SW_SHOWNOACTIVATE, WM_ENDSESSION, WM_NCDESTROY, WM_QUERYENDSESSION,
    };

    const END_SESSION_SUBCLASS_ID: usize = 0x4869_3001;
    type EndSessionCallback = Box<dyn Fn(EndSessionReason) + Send + 'static>;

    unsafe extern "system" fn end_session_subclass_proc(
        hwnd: HWND,
        msg: u32,
        wparam: WPARAM,
        lparam: LPARAM,
        subclass_id: usize,
        ref_data: usize,
    ) -> LRESULT {
        match msg {
            WM_QUERYENDSESSION => {
                // Return TRUE (1) so Windows Restart Manager / OS shutdown proceeds to WM_ENDSESSION.
                1
            }
            WM_ENDSESSION => {
                if let EndSessionAction::GracefulShutdown(reason) =
                    classify_end_session(wparam != 0, lparam as usize)
                {
                    if ref_data != 0 {
                        let cb = &*(ref_data as *const EndSessionCallback);
                        cb(reason);
                    }
                }
                0
            }
            WM_NCDESTROY => {
                let _ = RemoveWindowSubclass(hwnd, Some(end_session_subclass_proc), subclass_id);
                if ref_data != 0 {
                    drop(Box::from_raw(ref_data as *mut EndSessionCallback));
                }
                DefSubclassProc(hwnd, msg, wparam, lparam)
            }
            _ => DefSubclassProc(hwnd, msg, wparam, lparam),
        }
    }

    pub fn install_end_session_handler<F>(hwnd: isize, on_end_session: F) -> bool
    where
        F: Fn(EndSessionReason) + Send + 'static,
    {
        let hwnd_ptr = hwnd as HWND;
        if hwnd_ptr.is_null() {
            return false;
        }
        let boxed: Box<EndSessionCallback> = Box::new(Box::new(on_end_session));
        let raw_ptr = Box::into_raw(boxed) as usize;
        unsafe {
            let ok = SetWindowSubclass(
                hwnd_ptr,
                Some(end_session_subclass_proc),
                END_SESSION_SUBCLASS_ID,
                raw_ptr,
            );
            if ok == 0 {
                drop(Box::from_raw(raw_ptr as *mut EndSessionCallback));
                return false;
            }
            true
        }
    }

    fn to_wide_null(s: &str) -> Vec<u16> {
        OsStr::new(s).encode_wide().chain(std::iter::once(0)).collect()
    }

    pub struct SingleInstanceGuard {
        handle: HANDLE,
    }

    impl SingleInstanceGuard {
        pub fn acquire(mutex_name: &str, existing_window_title: &str) -> Option<Self> {
            unsafe {
                let wide_name = to_wide_null(mutex_name);
                let handle = CreateMutexW(std::ptr::null(), 0, wide_name.as_ptr());
                if handle.is_null() || handle == INVALID_HANDLE_VALUE {
                    return None;
                }
                if GetLastError() == ERROR_ALREADY_EXISTS {
                    let wide_title = to_wide_null(existing_window_title);
                    let hwnd = FindWindowW(std::ptr::null(), wide_title.as_ptr());
                    if !hwnd.is_null() {
                        ShowWindow(hwnd, SW_RESTORE);
                        SetForegroundWindow(hwnd);
                    }
                    CloseHandle(handle);
                    return None;
                }
                Some(Self { handle })
            }
        }
    }

    impl Drop for SingleInstanceGuard {
        fn drop(&mut self) {
            unsafe {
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
            let subkey = to_wide_null(
                r"Software\Microsoft\Windows\CurrentVersion\Themes\Personalize",
            );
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
                return Err(format!("CryptProtectData failed (error {})", GetLastError()));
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
                return Err(format!("CryptUnprotectData failed (error {})", GetLastError()));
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

    pub struct SingleInstanceGuard;
    impl SingleInstanceGuard {
        pub fn acquire(_mutex_name: &str, _existing_window_title: &str) -> Option<Self> {
            Some(Self)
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
    pub fn install_end_session_handler<F>(_hwnd: isize, _on_end_session: F) -> bool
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
}

#[allow(unused_imports)]
pub use imp::{
    apply_window_chrome, detect_system_dark_mode, detect_system_locale, dpapi_protect,
    dpapi_unprotect, fill_random_bytes, get_monitor_work_area, install_end_session_handler,
    request_window_attention, set_window_dark_mode, show_error_yes_no_dialog,
    show_window_no_activate, JobObjectGuard, SingleInstanceGuard,
};

pub fn assign_child_to_job(job: &Option<JobObjectGuard>, child: &Child) {
    if let Some(guard) = job {
        guard.assign_child(child);
    }
}
