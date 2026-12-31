/// Tracks window minimize transitions and the last applied WebView2 controller
/// visibility so minimize/restore events toggle `ICoreWebView2Controller::SetIsVisible`
/// without spamming redundant COM calls during normal resize drags.
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub(crate) struct WebViewVisibilityTracker {
    last_minimized: bool,
    last_applied_visible: Option<bool>,
}

impl WebViewVisibilityTracker {
    pub(crate) fn new() -> Self {
        Self::default()
    }

    fn plan_update(&mut self, desired_visible: bool, has_webview: bool) -> Option<bool> {
        if !has_webview {
            self.last_applied_visible = None;
            return None;
        }
        if self.last_applied_visible == Some(desired_visible) {
            return None;
        }
        self.last_applied_visible = Some(desired_visible);
        Some(desired_visible)
    }

    /// Called when the user clicks the frameless titlebar minimize button (`IpcMessage::Minimize`).
    pub(crate) fn on_minimize_requested(&mut self, has_webview: bool) -> Option<bool> {
        self.last_minimized = true;
        self.plan_update(false, has_webview)
    }

    /// Called on `WindowEvent::Resized(_)`.
    ///
    /// - Entering minimized state hides the WebView2 controller once.
    /// - Leaving minimized state reveals the WebView2 controller when the window is visible
    ///   and eligible to reveal (including non-activating restores that do not emit `Focused(true)`).
    /// - Normal resize drags while visible emit `None` to avoid spamming `SetIsVisible`.
    pub(crate) fn on_resized(
        &mut self,
        is_minimized: bool,
        is_window_visible: bool,
        has_webview: bool,
        can_reveal: bool,
    ) -> Option<bool> {
        let was_minimized = self.last_minimized;
        self.last_minimized = is_minimized;

        if is_minimized {
            return self.plan_update(false, has_webview);
        }

        if was_minimized && is_window_visible && can_reveal {
            return self.plan_update(true, has_webview);
        }

        None
    }

    /// Called on `WindowEvent::Focused(true)`.
    ///
    /// Guards against revealing WebView2 if the OS emits focus while the window is still minimized.
    pub(crate) fn on_focused(
        &mut self,
        is_minimized: bool,
        has_webview: bool,
        can_reveal: bool,
    ) -> Option<bool> {
        if is_minimized {
            self.last_minimized = true;
            return None;
        }
        self.last_minimized = false;
        if can_reveal {
            self.plan_update(true, has_webview)
        } else {
            None
        }
    }

    /// Called when hiding the window to the system tray or unloading a hidden WebView2 controller.
    pub(crate) fn on_hide(&mut self, has_webview: bool) -> Option<bool> {
        self.plan_update(false, has_webview)
    }

    /// Called on explicit reveal/restore paths (tray restore, wake, hub ready, error reveal, reload).
    pub(crate) fn on_reveal(&mut self, has_webview: bool) -> Option<bool> {
        self.last_minimized = false;
        self.plan_update(true, has_webview)
    }

    /// Resets cached controller visibility after the WebView2 controller is dropped.
    pub(crate) fn on_webview_unloaded(&mut self) {
        self.last_applied_visible = None;
    }
}

#[cfg(test)]
mod tests {
    use super::WebViewVisibilityTracker;

    #[test]
    fn titlebar_minimize_hides_once_and_deduplicates_os_resized_event() {
        let mut tracker = WebViewVisibilityTracker::new();

        // Frameless titlebar minimize button hides WebView2 immediately.
        assert_eq!(tracker.on_minimize_requested(true), Some(false));
        // Subsequent OS WM_SIZE(SIZE_MINIMIZED) does not call SetIsVisible(false) again.
        assert_eq!(tracker.on_resized(true, true, true, true), None);
        // Repeated minimized resize events remain deduplicated.
        assert_eq!(tracker.on_resized(true, true, true, true), None);
    }

    #[test]
    fn os_minimize_and_non_activating_restore_toggle_visibility_without_focus() {
        let mut tracker = WebViewVisibilityTracker::new();

        // Minimize via taskbar, Win+Down, or Win+D (only WindowEvent::Resized fires).
        assert_eq!(tracker.on_resized(true, true, true, true), Some(false));
        // Non-activating restore via Resized (no WindowEvent::Focused(true)).
        assert_eq!(tracker.on_resized(false, true, true, true), Some(true));
        // Subsequent normal resize drags emit nothing.
        assert_eq!(tracker.on_resized(false, true, true, true), None);
    }

    #[test]
    fn normal_resize_drags_while_visible_never_call_set_is_visible() {
        let mut tracker = WebViewVisibilityTracker::new();

        // Freshly launched visible window resized repeatedly before any minimize/focus.
        assert_eq!(tracker.on_resized(false, true, true, true), None);
        assert_eq!(tracker.on_resized(false, true, true, true), None);
        assert_eq!(tracker.on_resized(false, true, true, true), None);
    }

    #[test]
    fn focus_while_minimized_does_not_reveal_webview() {
        let mut tracker = WebViewVisibilityTracker::new();

        assert_eq!(tracker.on_resized(true, true, true, true), Some(false));
        // Spurious Focused(true) while still minimized must not reveal WebView2.
        assert_eq!(tracker.on_focused(true, true, true), None);
        // Actual unminimize via Resized still reveals WebView2.
        assert_eq!(tracker.on_resized(false, true, true, true), Some(true));
    }

    #[test]
    fn focus_then_resize_restore_deduplicates_reveal() {
        let mut tracker = WebViewVisibilityTracker::new();

        assert_eq!(tracker.on_minimize_requested(true), Some(false));
        // If Focused(true) arrives before Resized with is_minimized=false, reveal once.
        assert_eq!(tracker.on_focused(false, true, true), Some(true));
        // Following Resized(is_minimized=false) and repeat Focused(true) are deduplicated.
        assert_eq!(tracker.on_resized(false, true, true, true), None);
        assert_eq!(tracker.on_focused(false, true, true), None);
    }

    #[test]
    fn resize_then_focus_restore_deduplicates_reveal() {
        let mut tracker = WebViewVisibilityTracker::new();

        assert_eq!(tracker.on_resized(true, true, true, true), Some(false));
        // Resized arrives first and reveals WebView2.
        assert_eq!(tracker.on_resized(false, true, true, true), Some(true));
        // Subsequent Focused(true) is deduplicated.
        assert_eq!(tracker.on_focused(false, true, true), None);
    }

    #[test]
    fn unminimize_while_hidden_to_tray_or_invalidated_does_not_reveal() {
        let mut tracker = WebViewVisibilityTracker::new();

        // Minimize, then hide to tray (is_window_visible = false).
        assert_eq!(tracker.on_resized(true, true, true, true), Some(false));
        assert_eq!(tracker.on_hide(true), None);
        // Unminimizing while hidden to tray must keep WebView2 hidden.
        assert_eq!(tracker.on_resized(false, false, true, true), None);

        // Unminimizing while webview is invalidated (can_reveal = false) must not reveal.
        assert_eq!(tracker.on_resized(true, true, true, false), None);
        assert_eq!(tracker.on_resized(false, true, true, false), None);
        assert_eq!(tracker.on_focused(false, true, false), None);
    }

    #[test]
    fn hide_to_tray_unload_and_restore_lifecycle() {
        let mut tracker = WebViewVisibilityTracker::new();

        // Hide to tray hides WebView2.
        assert_eq!(tracker.on_hide(true), Some(false));
        // 60s grace timer fires UnloadHiddenWebView: already hidden, then controller dropped.
        assert_eq!(tracker.on_hide(true), None);
        tracker.on_webview_unloaded();

        // Restore rebuilds WebView2 and explicitly reveals it.
        assert_eq!(tracker.on_reveal(true), Some(true));
        // Following Resized after tray restore is a no-op.
        assert_eq!(tracker.on_resized(false, true, true, true), None);
    }

    #[test]
    fn tray_restore_from_minimized_reveals_once_and_deduplicates_resize() {
        let mut tracker = WebViewVisibilityTracker::new();

        assert_eq!(tracker.on_minimize_requested(true), Some(false));
        // User clicks tray "Open Space" -> restore_and_focus_window calls on_reveal.
        assert_eq!(tracker.on_reveal(true), Some(true));
        // window.set_minimized(false) triggers Resized(is_minimized=false) -> no-op.
        assert_eq!(tracker.on_resized(false, true, true, true), None);
    }

    #[test]
    fn missing_webview_never_emits_visibility_calls() {
        let mut tracker = WebViewVisibilityTracker::new();

        assert_eq!(tracker.on_minimize_requested(false), None);
        assert_eq!(tracker.on_resized(true, true, false, false), None);
        assert_eq!(tracker.on_resized(false, true, false, false), None);
        assert_eq!(tracker.on_focused(false, true, false), None);
        assert_eq!(tracker.on_hide(false), None);
        assert_eq!(tracker.on_reveal(false), None);
    }
}
