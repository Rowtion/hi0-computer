#[derive(Debug, Clone, Copy)]
pub struct ShellStrings {
    pub open_space: &'static str,
    pub hide_window: &'static str,
    pub runtime_running: &'static str,
    pub runtime_starting: &'static str,
    pub boot_starting: &'static str,
    pub open_in_browser: &'static str,
    pub open_logs: &'static str,
    pub reload: &'static str,
    pub quit_hi0: &'static str,
    pub retry: &'static str,
    pub minimize_aria: &'static str,
    pub close_aria: &'static str,
}

impl ShellStrings {
    pub fn for_locale(locale: &str) -> Self {
        match locale {
            "zh-Hans" => Self {
                open_space: "打开 Hi0 窗口",
                hide_window: "隐藏窗口",
                runtime_running: "后台运行中",
                runtime_starting: "正在启动后台服务…",
                boot_starting: "正在启动本地服务…",
                open_in_browser: "在浏览器中打开",
                open_logs: "打开日志目录",
                reload: "重新加载",
                quit_hi0: "退出 Hi0 Computer",
                retry: "重试启动",
                minimize_aria: "最小化",
                close_aria: "关闭",
            },
            _ => Self {
                open_space: "Open Hi0 Window",
                hide_window: "Hide Window",
                runtime_running: "Running in Background",
                runtime_starting: "Starting Background Service…",
                boot_starting: "Starting local service…",
                open_in_browser: "Open in Browser",
                open_logs: "Open Logs Folder",
                reload: "Reload",
                quit_hi0: "Quit Hi0 Computer",
                retry: "Retry",
                minimize_aria: "Minimize",
                close_aria: "Close",
            },
        }
    }

    pub fn normalize_locale(raw: Option<&str>) -> &'static str {
        let Some(raw) = raw else { return "en" };
        let trimmed = raw.trim().replace('_', "-").to_lowercase();
        if trimmed.starts_with("zh") {
            return "zh-Hans";
        }
        "en"
    }
}

#[cfg(test)]
mod tests {
    use super::ShellStrings;

    #[test]
    fn normalizes_locales_strictly_to_zh_hans_and_en() {
        assert_eq!(ShellStrings::normalize_locale(Some("zh_CN")), "zh-Hans");
        assert_eq!(ShellStrings::normalize_locale(Some("zh-Hans")), "zh-Hans");
        assert_eq!(ShellStrings::normalize_locale(Some("zh-TW")), "zh-Hans");
        assert_eq!(ShellStrings::normalize_locale(Some("zh-Hant")), "zh-Hans");
        assert_eq!(ShellStrings::normalize_locale(Some("ja-JP")), "en");
        assert_eq!(ShellStrings::normalize_locale(Some("pt-PT")), "en");
        assert_eq!(ShellStrings::normalize_locale(Some("en-US")), "en");
        assert_eq!(ShellStrings::normalize_locale(None), "en");
    }

    #[test]
    fn avoids_runtime_jargon_in_tray_status() {
        let zh = ShellStrings::for_locale("zh-Hans");
        assert_eq!(zh.runtime_running, "后台运行中");
        assert!(!zh.runtime_running.contains("Runtime"));
        assert!(!zh.runtime_starting.contains("Runtime"));

        let en = ShellStrings::for_locale("en");
        assert_eq!(en.runtime_running, "Running in Background");
        assert!(!en.runtime_running.contains("Runtime"));
        assert!(!en.runtime_starting.contains("Runtime"));
    }
}
