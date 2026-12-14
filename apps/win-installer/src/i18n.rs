use serde::Serialize;

#[derive(Debug, Clone, Copy, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InstallerStrings {
    pub locale: &'static str,
    pub corner_install: &'static str,
    pub corner_uninstall: &'static str,
    pub install: &'static str,
    pub install_path_label: &'static str,
    pub browse: &'static str,
    pub shortcut: &'static str,
    pub installing_title: &'static str,
    pub installing_sub: &'static str,
    pub stage_stopping: &'static str,
    pub stage_files: &'static str,
    pub stage_sandbox: &'static str,
    pub stage_shortcuts: &'static str,
    pub done_title: &'static str,
    pub reboot_sub: &'static str,
    pub done_sub: &'static str,
    pub reboot_now: &'static str,
    pub reboot_later: &'static str,
    pub launch: &'static str,
    pub uninstall_title: &'static str,
    pub uninstall_sub: &'static str,
    pub uninstalling_title: &'static str,
    pub uninstalling_sub: &'static str,
    pub uninstall_done_title: &'static str,
    pub uninstall_done_sub: &'static str,
    pub uninstall_error_title: &'static str,
    pub purge: &'static str,
    pub uninstall: &'static str,
    pub cancel: &'static str,
    pub close: &'static str,
    pub retry: &'static str,
    pub error_title: &'static str,
    pub minimize_aria: &'static str,
    pub close_aria: &'static str,
}

impl InstallerStrings {
    /// Converges strictly to `zh-Hans` and `en` per Hi0 Design System §1.
    pub fn normalize_locale(raw: Option<&str>) -> &'static str {
        let Some(input) = raw else { return "en" };
        let lower = input.trim().to_ascii_lowercase().replace('_', "-");
        if lower.starts_with("zh") {
            return "zh-Hans";
        }
        "en"
    }

    pub fn for_locale(raw: &str) -> Self {
        match Self::normalize_locale(Some(raw)) {
            "zh-Hans" => Self {
                locale: "zh-Hans",
                corner_install: "Hi0 Computer 安装程序",
                corner_uninstall: "卸载 Hi0 Computer",
                install: "安装",
                install_path_label: "安装位置",
                browse: "更改…",
                shortcut: "创建桌面快捷方式",
                installing_title: "正在安装 Hi0 Computer",
                installing_sub: "请稍候，正在后台自动完成",
                stage_stopping: "正在准备安装环境…",
                stage_files: "正在安装程序与运行组件…",
                stage_sandbox: "正在后台配置 Windows 隔离沙盒…",
                stage_shortcuts: "正在创建快捷方式…",
                done_title: "安装完成",
                reboot_sub: "已完成隔离沙盒配置，重启电脑后即可使用",
                done_sub: "已准备就绪",
                reboot_now: "立即重启",
                reboot_later: "稍后重启",
                launch: "启动 Hi0 Computer",
                uninstall_title: "卸载 Hi0 Computer",
                uninstall_sub: "将移除程序与快捷方式，保留你的 Space 工作目录",
                uninstalling_title: "正在卸载 Hi0 Computer",
                uninstalling_sub: "正在移除程序与快捷方式…",
                uninstall_done_title: "已卸载 Hi0 Computer",
                uninstall_done_sub: "你的 Space 工作目录已完整保留",
                uninstall_error_title: "卸载未能完成",
                purge: "同时清理本地缓存与日志（保留 Space 文件）",
                uninstall: "卸载",
                cancel: "取消",
                close: "关闭",
                retry: "重试",
                error_title: "安装未能完成",
                minimize_aria: "最小化",
                close_aria: "关闭",
            },
            _ => Self {
                locale: "en",
                corner_install: "Hi0 Computer Setup",
                corner_uninstall: "Uninstall Hi0 Computer",
                install: "Install",
                install_path_label: "Install location",
                browse: "Change…",
                shortcut: "Create desktop shortcut",
                installing_title: "Installing Hi0 Computer",
                installing_sub: "Completing setup in the background",
                stage_stopping: "Preparing installation…",
                stage_files: "Installing app files…",
                stage_sandbox: "Configuring Windows sandbox in the background…",
                stage_shortcuts: "Creating shortcuts…",
                done_title: "Installation Complete",
                reboot_sub: "Restart your PC to finish enabling the Windows sandbox",
                done_sub: "Ready to launch",
                reboot_now: "Restart Now",
                reboot_later: "Later",
                launch: "Launch Hi0 Computer",
                uninstall_title: "Uninstall Hi0 Computer",
                uninstall_sub: "Removes the app and shortcuts while keeping your Space files",
                uninstalling_title: "Uninstalling Hi0 Computer",
                uninstalling_sub: "Removing application files and shortcuts…",
                uninstall_done_title: "Hi0 Computer Uninstalled",
                uninstall_done_sub: "Your Space files have been preserved",
                uninstall_error_title: "Uninstall Failed",
                purge: "Also clear local cache and logs (keeps Space files)",
                uninstall: "Uninstall",
                cancel: "Cancel",
                close: "Close",
                retry: "Retry",
                error_title: "Installation Failed",
                minimize_aria: "Minimize",
                close_aria: "Close",
            },
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalizes_strictly_to_zh_hans_and_en() {
        assert_eq!(InstallerStrings::normalize_locale(Some("zh-CN")), "zh-Hans");
        assert_eq!(InstallerStrings::normalize_locale(Some("zh_SG")), "zh-Hans");
        assert_eq!(InstallerStrings::normalize_locale(Some("zh-TW")), "zh-Hans");
        assert_eq!(InstallerStrings::normalize_locale(Some("zh-Hant")), "zh-Hans");
        assert_eq!(InstallerStrings::normalize_locale(Some("ja-JP")), "en");
        assert_eq!(InstallerStrings::normalize_locale(Some("ko-KR")), "en");
        assert_eq!(InstallerStrings::normalize_locale(Some("fr-FR")), "en");
        assert_eq!(InstallerStrings::normalize_locale(Some("de-DE")), "en");
        assert_eq!(InstallerStrings::normalize_locale(Some("es-ES")), "en");
        assert_eq!(InstallerStrings::normalize_locale(Some("it-IT")), "en");
        assert_eq!(InstallerStrings::normalize_locale(Some("pt-BR")), "en");
        assert_eq!(InstallerStrings::normalize_locale(Some("ru-RU")), "en");
        assert_eq!(InstallerStrings::normalize_locale(Some("en-US")), "en");
        assert_eq!(InstallerStrings::normalize_locale(None), "en");

        let zh = InstallerStrings::for_locale("zh-CN");
        let en = InstallerStrings::for_locale("ja-JP");
        assert_eq!(zh.locale, "zh-Hans");
        assert_eq!(en.locale, "en");
        assert!(!zh.install_path_label.is_empty());
        assert!(!en.install_path_label.is_empty());
        assert!(!zh.uninstall_error_title.is_empty());
        assert!(!en.uninstall_error_title.is_empty());
    }
}
