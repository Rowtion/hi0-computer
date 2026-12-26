//! Shared types and OS helpers used by both the `Hi0` desktop shell and `hi0-updater`.

use std::env;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

#[cfg(windows)]
pub const CREATE_NO_WINDOW: u32 = 0x0800_0000;
#[cfg(windows)]
pub const CREATE_NEW_PROCESS_GROUP: u32 = 0x0000_0200;

/// Handoff manifest exchanged between `Hi0.exe` and `hi0-updater.exe` during in-place upgrades.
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

/// Resolve the Hi0 local application data directory (`%LOCALAPPDATA%\Hi0`) with fallbacks.
pub fn app_data_dir() -> PathBuf {
    if let Ok(local_app_data) = env::var("LOCALAPPDATA") {
        let trimmed = local_app_data.trim();
        if !trimmed.is_empty() {
            return PathBuf::from(trimmed).join("Hi0");
        }
    }
    if let Ok(home) = env::var("USERPROFILE").or_else(|_| env::var("HOME")) {
        let trimmed = home.trim();
        if !trimmed.is_empty() {
            return PathBuf::from(trimmed)
                .join("AppData")
                .join("Local")
                .join("Hi0");
        }
    }
    env::temp_dir().join("Hi0")
}

/// Resolve `%SystemRoot%` (`C:\Windows`) so system tools are never searched via PATH/CWD.
pub fn system_root_dir() -> PathBuf {
    for key in ["SystemRoot", "WINDIR"] {
        if let Ok(val) = env::var(key) {
            let trimmed = val.trim();
            if !trimmed.is_empty() {
                return PathBuf::from(trimmed);
            }
        }
    }
    PathBuf::from(r"C:\Windows")
}

/// Encode a Rust `&str` as a NUL-terminated UTF-16 buffer for Win32 `*W` APIs.
#[cfg(windows)]
pub fn to_wide_null(s: &str) -> Vec<u16> {
    use std::ffi::OsStr;
    use std::os::windows::ffi::OsStrExt;
    OsStr::new(s)
        .encode_wide()
        .chain(std::iter::once(0))
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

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
    fn round_trips_update_handoff_manifest_and_defaults_optional_fields() {
        let manifest = UpdateHandoffManifest {
            staged_exe_path: r"C:\stage\Hi0-0.4.1-setup.exe".into(),
            staging_root_dir: r"C:\stage".into(),
            target_install_dir: r"C:\Program Files\Hi0".into(),
            shell_pid: Some(4242),
            created_at: Some(1_700_000_000_000),
        };
        let json = serde_json::to_string(&manifest).unwrap();
        assert!(json.contains("\"stagedExePath\""));
        assert!(json.contains("\"stagingRootDir\""));
        assert!(json.contains("\"targetInstallDir\""));
        assert!(json.contains("\"shellPid\":4242"));
        assert!(json.contains("\"createdAt\":1700000000000"));

        let decoded: UpdateHandoffManifest = serde_json::from_str(&json).unwrap();
        assert_eq!(decoded, manifest);

        let minimal_json = r#"{
            "stagedExePath": "C:\\stage\\Hi0-0.4.1-setup.exe",
            "stagingRootDir": "C:\\stage",
            "targetInstallDir": "C:\\Program Files\\Hi0"
        }"#;
        let minimal: UpdateHandoffManifest = serde_json::from_str(minimal_json).unwrap();
        assert_eq!(minimal.shell_pid, None);
        assert_eq!(minimal.created_at, None);
    }

    #[cfg(windows)]
    #[test]
    fn encodes_utf16_with_trailing_null() {
        let wide = to_wide_null("Hi0");
        assert_eq!(wide, vec!['H' as u16, 'i' as u16, '0' as u16, 0]);
        assert_eq!(to_wide_null(""), vec![0]);
    }
}
