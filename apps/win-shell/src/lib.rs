//! Shared update handoff schema and lightweight Windows platform helpers for
//! both `Hi0.exe` and `hi0-updater.exe`.
//!
//! Intentionally avoids GUI and WebView2 dependencies (`tao`, `wry`, `tray-icon`,
//! `rfd`, `image`, `webview2-com`) so `hi0-updater.exe` stays small under LTO.

pub mod handoff {
    use serde::{Deserialize, Serialize};

    /// Update handoff manifest exchanged between `Hi0.exe` and `hi0-updater.exe`.
    #[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub struct UpdateHandoffManifest {
        pub staged_exe_path: String,
        pub staging_root_dir: String,
        pub target_install_dir: String,
        #[serde(default)]
        pub shell_pid: Option<u32>,
        #[serde(default)]
        pub created_at: Option<u64>,
    }
}

pub mod platform {
    use std::env;
    use std::path::{Path, PathBuf};

    /// Win32 process creation flag: run console child process without creating a window.
    pub const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    /// Win32 process creation flag: start child process in its own process group.
    pub const CREATE_NEW_PROCESS_GROUP: u32 = 0x0000_0200;

    /// Strip Windows verbatim prefix (`\\?\` or `\\?\UNC\`) so paths are accepted by
    /// `ShellExecuteExW`, Inno Setup `/DIR="..."`, and `cmd.exe`.
    pub fn strip_win_verbatim_prefix(path: &Path) -> PathBuf {
        let raw = path.to_string_lossy();
        if let Some(unc_rest) = raw.strip_prefix(r"\\?\UNC\") {
            return PathBuf::from(format!(r"\\{unc_rest}"));
        }
        if let Some(rest) = raw.strip_prefix(r"\\?\") {
            return PathBuf::from(rest);
        }
        path.to_path_buf()
    }

    /// Resolve the Hi0 local app data directory from explicit environment values and a fallback
    /// temp directory, trimming whitespace consistently.
    pub fn resolve_app_data_dir(
        local_app_data: Option<&str>,
        home_dir: Option<&str>,
        temp_dir: &Path,
    ) -> PathBuf {
        if let Some(raw) = local_app_data {
            let trimmed = raw.trim();
            if !trimmed.is_empty() {
                return PathBuf::from(trimmed).join("Hi0");
            }
        }
        if let Some(raw) = home_dir {
            let trimmed = raw.trim();
            if !trimmed.is_empty() {
                return PathBuf::from(trimmed)
                    .join("AppData")
                    .join("Local")
                    .join("Hi0");
            }
        }
        temp_dir.join("Hi0")
    }

    /// Resolve `%LOCALAPPDATA%\Hi0` with fallbacks to `%USERPROFILE%`/`$HOME` and `temp_dir`.
    pub fn app_data_dir() -> PathBuf {
        let local_app_data = env::var("LOCALAPPDATA").ok();
        let home_dir = env::var("USERPROFILE").or_else(|_| env::var("HOME")).ok();
        resolve_app_data_dir(
            local_app_data.as_deref(),
            home_dir.as_deref(),
            &env::temp_dir(),
        )
    }

    /// Resolve `%LOCALAPPDATA%\Hi0\logs` using the shared [`app_data_dir`] fallback chain.
    pub fn log_dir() -> PathBuf {
        app_data_dir().join("logs")
    }

    /// Resolve `%SystemRoot%` from explicit environment values, falling back to `C:\Windows`.
    pub fn resolve_system_root_dir(system_root: Option<&str>, windir: Option<&str>) -> PathBuf {
        for candidate in [system_root, windir].into_iter().flatten() {
            let trimmed = candidate.trim();
            if !trimmed.is_empty() {
                return PathBuf::from(trimmed);
            }
        }
        PathBuf::from(r"C:\Windows")
    }

    /// Resolve `%SystemRoot%` (`C:\Windows`) so system tools are never searched via PATH/CWD.
    pub fn system_root_dir() -> PathBuf {
        let system_root = env::var("SystemRoot").ok();
        let windir = env::var("WINDIR").ok();
        resolve_system_root_dir(system_root.as_deref(), windir.as_deref())
    }

    /// Encode a UTF-8 string as a null-terminated UTF-16 buffer for Win32 `*W` APIs.
    pub fn to_wide_null(s: &str) -> Vec<u16> {
        s.encode_utf16().chain(std::iter::once(0)).collect()
    }
}

pub use handoff::UpdateHandoffManifest;
pub use platform::{
    app_data_dir, log_dir, resolve_app_data_dir, resolve_system_root_dir,
    strip_win_verbatim_prefix, system_root_dir, to_wide_null, CREATE_NEW_PROCESS_GROUP,
    CREATE_NO_WINDOW,
};

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::{Path, PathBuf};

    #[test]
    fn update_handoff_manifest_round_trips_camel_case_json() {
        let original = UpdateHandoffManifest {
            staged_exe_path: r"C:\stage\Hi0-0.4.1-setup.exe".to_string(),
            staging_root_dir: r"C:\stage\hi0-win-update-stage-abc".to_string(),
            target_install_dir: r"C:\Program Files\Hi0".to_string(),
            shell_pid: Some(4242),
            created_at: Some(1_700_000_000_000),
        };

        let json = serde_json::to_string(&original).expect("serialize UpdateHandoffManifest");
        assert!(json.contains("\"stagedExePath\""));
        assert!(json.contains("\"stagingRootDir\""));
        assert!(json.contains("\"targetInstallDir\""));
        assert!(json.contains("\"shellPid\":4242"));
        assert!(json.contains("\"createdAt\":1700000000000"));

        let decoded: UpdateHandoffManifest =
            serde_json::from_str(&json).expect("deserialize UpdateHandoffManifest");
        assert_eq!(decoded, original);
    }

    #[test]
    fn update_handoff_manifest_defaults_optional_fields_when_omitted() {
        let raw = r#"{
            "stagedExePath": "C:\\stage\\Hi0-0.4.1-setup.exe",
            "stagingRootDir": "C:\\stage\\hi0-win-update-stage-abc",
            "targetInstallDir": "C:\\Program Files\\Hi0"
        }"#;

        let decoded: UpdateHandoffManifest =
            serde_json::from_str(raw).expect("deserialize manifest without optional fields");
        assert_eq!(decoded.shell_pid, None);
        assert_eq!(decoded.created_at, None);
        assert_eq!(decoded.staged_exe_path, r"C:\stage\Hi0-0.4.1-setup.exe");
    }

    #[test]
    fn strips_windows_verbatim_prefixes() {
        assert_eq!(
            strip_win_verbatim_prefix(Path::new(r"\\?\C:\Users\alice\AppData\Local\Hi0")),
            PathBuf::from(r"C:\Users\alice\AppData\Local\Hi0")
        );
        assert_eq!(
            strip_win_verbatim_prefix(Path::new(r"\\?\UNC\server\share\Hi0")),
            PathBuf::from(r"\\server\share\Hi0")
        );
        assert_eq!(
            strip_win_verbatim_prefix(Path::new(r"C:\Program Files\Hi0")),
            PathBuf::from(r"C:\Program Files\Hi0")
        );
    }

    #[test]
    fn resolves_app_data_and_log_dir_with_consistent_trimming_and_fallbacks() {
        let temp = Path::new(r"C:\Temp");

        let from_local = resolve_app_data_dir(
            Some(r"  C:\Users\alice\AppData\Local  "),
            Some(r"C:\Users\ignored"),
            temp,
        );
        assert_eq!(
            from_local,
            PathBuf::from(r"C:\Users\alice\AppData\Local").join("Hi0")
        );
        assert_eq!(
            from_local.join("logs"),
            PathBuf::from(r"C:\Users\alice\AppData\Local")
                .join("Hi0")
                .join("logs")
        );

        let from_home = resolve_app_data_dir(Some("   "), Some(r"  C:\Users\alice  "), temp);
        assert_eq!(
            from_home,
            PathBuf::from(r"C:\Users\alice")
                .join("AppData")
                .join("Local")
                .join("Hi0")
        );

        let from_temp = resolve_app_data_dir(None, Some("  "), temp);
        assert_eq!(from_temp, temp.join("Hi0"));

        assert_eq!(log_dir(), app_data_dir().join("logs"));
    }

    #[test]
    fn resolves_system_root_dir_with_fallbacks() {
        assert_eq!(
            resolve_system_root_dir(Some(r"  D:\Windows  "), Some(r"E:\Win")),
            PathBuf::from(r"D:\Windows")
        );
        assert_eq!(
            resolve_system_root_dir(Some("   "), Some(r"  E:\Win  ")),
            PathBuf::from(r"E:\Win")
        );
        assert_eq!(
            resolve_system_root_dir(None, Some("")),
            PathBuf::from(r"C:\Windows")
        );
    }

    #[test]
    fn encodes_wide_null_utf16_strings() {
        assert_eq!(to_wide_null(""), vec![0]);
        assert_eq!(
            to_wide_null("open"),
            vec![b'o' as u16, b'p' as u16, b'e' as u16, b'n' as u16, 0]
        );
        let wide_unicode = to_wide_null("Hi0-测试");
        assert_eq!(wide_unicode.last().copied(), Some(0));
        assert_eq!(
            String::from_utf16(&wide_unicode[..wide_unicode.len() - 1]).unwrap(),
            "Hi0-测试"
        );
    }
}
