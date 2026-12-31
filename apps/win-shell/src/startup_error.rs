#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum StartupErrorWebViewAction {
    Skip,
    LoadHtml,
    Rebuild,
}

pub(crate) fn should_reveal_window(webview_present: bool, webview_invalidated: bool) -> bool {
    webview_present && !webview_invalidated
}

pub(crate) fn plan_startup_error_webview_action(
    webview_present: bool,
    webview_invalidated: bool,
    webview_recovery_blocked: bool,
    is_window_visible: bool,
    user_hid_window: bool,
) -> StartupErrorWebViewAction {
    if webview_recovery_blocked {
        StartupErrorWebViewAction::Skip
    } else if webview_present && !webview_invalidated {
        StartupErrorWebViewAction::LoadHtml
    } else if user_hid_window && !is_window_visible {
        StartupErrorWebViewAction::Skip
    } else {
        StartupErrorWebViewAction::Rebuild
    }
}

pub(crate) fn should_reveal_startup_error_window(
    webview_present: bool,
    webview_invalidated: bool,
    webview_recovery_blocked: bool,
    user_hid_window: bool,
) -> bool {
    should_reveal_window(webview_present, webview_invalidated)
        && !webview_recovery_blocked
        && !user_hid_window
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn startup_error_skips_webview_when_recovery_blocked() {
        // Blocked recovery skips rebuild or in-place load regardless of WebView/window state.
        assert_eq!(
            plan_startup_error_webview_action(false, true, true, false, true),
            StartupErrorWebViewAction::Skip
        );
        assert_eq!(
            plan_startup_error_webview_action(false, false, true, true, false),
            StartupErrorWebViewAction::Skip
        );
        assert_eq!(
            plan_startup_error_webview_action(true, false, true, true, false),
            StartupErrorWebViewAction::Skip
        );
        assert!(!should_reveal_startup_error_window(
            true, false, true, false
        ));
        assert!(!should_reveal_startup_error_window(false, true, true, true));
    }

    #[test]
    fn startup_error_respects_hidden_user_window() {
        // Hidden user window with absent or invalidated WebView skips rebuilding in background.
        assert_eq!(
            plan_startup_error_webview_action(false, false, false, false, true),
            StartupErrorWebViewAction::Skip
        );
        assert_eq!(
            plan_startup_error_webview_action(true, true, false, false, true),
            StartupErrorWebViewAction::Skip
        );
        // Healthy WebView during hide-unload grace period loads error HTML in place without revealing.
        assert_eq!(
            plan_startup_error_webview_action(true, false, false, false, true),
            StartupErrorWebViewAction::LoadHtml
        );
        assert!(!should_reveal_startup_error_window(
            true, false, false, true
        ));
    }

    #[test]
    fn startup_error_loads_in_place_for_healthy_webview_and_reveals_when_not_hidden() {
        assert_eq!(
            plan_startup_error_webview_action(true, false, false, true, false),
            StartupErrorWebViewAction::LoadHtml
        );
        assert_eq!(
            plan_startup_error_webview_action(true, false, false, false, false),
            StartupErrorWebViewAction::LoadHtml
        );
        assert!(should_reveal_startup_error_window(
            true, false, false, false
        ));
    }

    #[test]
    fn startup_error_rebuilds_and_reveals_for_normal_unhidden_startup_failure() {
        // Absent or invalidated WebView during normal startup rebuilds and reveals once ready.
        assert_eq!(
            plan_startup_error_webview_action(false, false, false, true, false),
            StartupErrorWebViewAction::Rebuild
        );
        assert_eq!(
            plan_startup_error_webview_action(false, false, false, false, false),
            StartupErrorWebViewAction::Rebuild
        );
        assert_eq!(
            plan_startup_error_webview_action(true, true, false, true, false),
            StartupErrorWebViewAction::Rebuild
        );
        // Before rebuild succeeds, reveal stays suppressed.
        assert!(!should_reveal_startup_error_window(
            false, false, false, false
        ));
        assert!(!should_reveal_startup_error_window(
            true, true, false, false
        ));
        // After rebuild succeeds, reveal is permitted.
        assert!(should_reveal_startup_error_window(
            true, false, false, false
        ));
    }
}
