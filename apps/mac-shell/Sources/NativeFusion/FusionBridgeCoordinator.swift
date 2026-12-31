import Cocoa
import WebKit

/// Thin coordinator connecting AppDelegate to Layer 1 (Corner Orb NSPanel),
/// Layer 2 (Native NSWindows), Layer 3 (On-Demand Panel), Carbon Global Hotkeys,
/// and the opt-in on-device offline wake-word controller.
final class FusionBridgeCoordinator: NSObject {
    private let orbController: FusionOrbPanelController
    private let windowManager: FusionWindowManager
    private var wakeWordController: FusionWakeWordController?
    private var hotkeys: FusionGlobalHotkeys?
    private let isHubReady: () -> Bool
    private let onOpenClassicDesktop: () -> Void
    private let onWakeWordStateChanged: (Bool) -> Void
    private let onLog: (String) -> Void

    var currentCorner: FusionCorner {
        orbController.corner
    }

    var isOrbVisible: Bool {
        orbController.isVisible
    }

    var isWakeWordEnabled: Bool {
        wakeWordController?.isEnabled == true
    }

    var hasAnyVisibleSurface: Bool {
        orbController.isVisible || windowManager.hasVisibleNativeWindows
    }

    init(
        makeConfiguration: @escaping () -> WKWebViewConfiguration,
        buildAuthURL: @escaping (String) -> URL,
        navigationDelegate: WKNavigationDelegate,
        uiDelegate: WKUIDelegate,
        currentLocale: @escaping () -> String,
        currentAppearance: @escaping () -> NSAppearance?,
        scriptMessageHandlerNames: [String],
        isHubReady: @escaping () -> Bool,
        onOpenClassicDesktop: @escaping () -> Void,
        onWakeWordStateChanged: @escaping (Bool) -> Void = { _ in },
        onQuit: @escaping () -> Void,
        onLog: @escaping (String) -> Void
    ) {
        self.isHubReady = isHubReady
        self.onOpenClassicDesktop = onOpenClassicDesktop
        self.onWakeWordStateChanged = onWakeWordStateChanged
        self.onLog = onLog

        let wm = FusionWindowManager(
            actions: FusionWindowHostActions(
                makeConfiguration: makeConfiguration,
                buildAuthURL: buildAuthURL,
                navigationDelegate: navigationDelegate,
                uiDelegate: uiDelegate,
                currentLocale: currentLocale,
                currentAppearance: currentAppearance,
                scriptMessageHandlerNames: scriptMessageHandlerNames,
                onLog: onLog
            )
        )
        self.windowManager = wm

        var wakeWordRef: (() -> FusionWakeWordController?) = { nil }
        self.orbController = FusionOrbPanelController(
            actions: FusionOrbHostActions(
                makeConfiguration: makeConfiguration,
                buildAuthURL: buildAuthURL,
                navigationDelegate: navigationDelegate,
                uiDelegate: uiDelegate,
                currentLocale: currentLocale,
                isWakeWordEnabled: { wakeWordRef()?.isEnabled == true },
                onToggleWakeWord: { wakeWordRef()?.toggle(userInitiated: true) },
                onOpenPanel: { tab in wm.openPanel(tab: tab) },
                onOpenBrowserWindow: {
                    wm.openWindow(
                        windowId: "browser",
                        kind: .browser,
                        title: currentLocale().lowercased().hasPrefix("zh") ? "隔离浏览器" : "Isolated Browser",
                        urlPath: "/?fusion=browser",
                        width: 1220,
                        height: 820
                    )
                },
                onOpenClassicDesktop: onOpenClassicDesktop,
                onOpenSettings: { wm.openSettingsWindow() },
                onQuit: onQuit,
                onLog: onLog
            )
        )
        super.init()

        let wakeController = FusionWakeWordController(
            currentLocale: currentLocale,
            onWakeDetected: { [weak self] phrase in
                guard let self, self.isHubReady() else { return }
                self.onLog("offline wake-word triggered phrase=\"\(phrase)\"")
                self.orbController.showFromStandby(hubReady: true, toggleVoiceAfterWake: true)
            },
            onStateChanged: { [weak self] enabled in
                guard let self else { return }
                self.orbController.dispatchCommand([
                    "command": "set-wake-word",
                    "enabled": enabled,
                ])
                self.onWakeWordStateChanged(enabled)
            },
            onLog: onLog
        )
        self.wakeWordController = wakeController
        wakeWordRef = { [weak self] in self?.wakeWordController }
    }

    func installHotkeys() {
        guard hotkeys == nil else { return }
        hotkeys = FusionGlobalHotkeys(
            onVoiceWake: { [weak self] in
                guard let self, self.isHubReady() else { return }
                self.onLog("global hotkey ⌃⌥Space triggered voice wake")
                self.orbController.showFromStandby(hubReady: true, toggleVoiceAfterWake: true)
            },
            onTogglePanel: { [weak self] in
                guard let self, self.isHubReady() else { return }
                self.onLog("global hotkey ⌃⌥K triggered panel toggle")
                self.windowManager.togglePanel(tab: nil)
            }
        )
    }

    func startOnHubReady() {
        installHotkeys()
        if NSApp.activationPolicy() != .regular {
            NSApp.setActivationPolicy(.regular)
        }
        orbController.startAndShow(hubReady: true)
        wakeWordController?.startIfPreviouslyEnabled()
    }

    func handleAppReopen() {
        guard isHubReady() else { return }
        if !orbController.isVisible {
            orbController.showFromStandby(hubReady: true, toggleVoiceAfterWake: false)
            return
        }
        if !windowManager.hasVisibleNativeWindows {
            windowManager.openPanel(tab: "works")
        }
    }

    func toggleOrbVisibility() {
        orbController.toggleVisibility(hubReady: isHubReady())
    }

    func toggleVoiceFromMenu() {
        guard isHubReady() else { return }
        orbController.showFromStandby(hubReady: true, toggleVoiceAfterWake: true)
    }

    func toggleWakeWordFromMenu() {
        wakeWordController?.toggle(userInitiated: true)
    }

    func setWakeWordEnabled(_ enabled: Bool, userInitiated: Bool = true) {
        wakeWordController?.setEnabled(enabled, userInitiated: userInitiated)
    }

    func setVoiceActive(_ active: Bool) {
        wakeWordController?.setVoiceActive(active)
    }

    func openPanel(tab: String = "works") {
        guard isHubReady() else { return }
        windowManager.openPanel(tab: tab)
    }

    func openSettingsWindow() {
        guard isHubReady() else { return }
        windowManager.openSettingsWindow()
    }

    func openBrowserWindow(locale: String) {
        guard isHubReady() else { return }
        let title = locale.lowercased().hasPrefix("zh") ? "隔离浏览器" : "Isolated Browser"
        windowManager.openWindow(
            windowId: "browser",
            kind: .browser,
            title: title,
            urlPath: "/?fusion=browser",
            width: 1220,
            height: 820
        )
    }

    func reloadOrb() {
        orbController.reload(hubReady: isHubReady())
    }

    func applyAppearance(_ appearance: NSAppearance?) {
        orbController.applyAppearance(appearance)
        windowManager.applyAppearance(appearance)
    }

    func refreshLocalizedTitles() {
        windowManager.refreshLocalizedTitles()
    }

    func teardown(scriptMessageHandlerNames: [String]) {
        wakeWordController?.stop()
        wakeWordController = nil
        hotkeys?.unregister()
        hotkeys = nil
        orbController.teardown(scriptMessageHandlerNames: scriptMessageHandlerNames)
        windowManager.teardownAll()
    }

    /// Handles validated messages arriving on the `hi0Fusion` WKScriptMessageHandler channel.
    func handleScriptMessage(_ body: Any) {
        guard let dict = body as? [String: Any],
              let action = dict["action"] as? String else {
            return
        }
        switch action {
        case "setOrbBounds":
            if let payload = dict["payload"] as? [String: Any],
               let w = (payload["width"] as? NSNumber)?.doubleValue,
               let h = (payload["height"] as? NSNumber)?.doubleValue {
                let cornerOverride = (payload["corner"] as? String).map { FusionCorner.parse($0) }
                let immediate = (payload["immediate"] as? Bool) ?? false
                orbController.updateBounds(
                    width: w,
                    height: h,
                    cornerOverride: cornerOverride,
                    immediate: immediate
                )
            }
        case "setCorner":
            if let raw = dict["corner"] as? String {
                orbController.setCorner(FusionCorner.parse(raw), notifyWeb: false)
            }
        case "focusOrbComposer":
            orbController.focusComposer()
        case "blurOrbComposer":
            orbController.blurComposer()
        case "startOrbCornerDrag", "startOrbDrag":
            orbController.beginOrbCornerDrag()
        case "setWakeWordEnabled":
            let payload = dict["payload"] as? [String: Any]
            if let enabled = (dict["enabled"] as? Bool) ?? (payload?["enabled"] as? Bool) {
                setWakeWordEnabled(enabled, userInitiated: true)
            }
        case "setVoiceActive":
            let payload = dict["payload"] as? [String: Any]
            if let active = (dict["active"] as? Bool) ?? (payload?["active"] as? Bool) {
                setVoiceActive(active)
            }
        case "openWindow":
            guard let payload = dict["payload"] as? [String: Any],
                  let windowId = payload["windowId"] as? String,
                  let rawPath = payload["urlPath"] as? String else {
                return
            }
            let safePath = Self.sanitizeLocalPath(rawPath)
            guard let safePath else {
                onLog("fusion blocked unsafe openWindow urlPath=\(rawPath.prefix(120))")
                return
            }
            let kind = FusionWindowKind.parse(payload["kind"] as? String)
            if kind == .classic {
                onOpenClassicDesktop()
                return
            }
            let title = (payload["title"] as? String) ?? ""
            let width = (payload["width"] as? NSNumber)?.doubleValue
            let height = (payload["height"] as? NSNumber)?.doubleValue
            windowManager.openWindow(
                windowId: windowId,
                kind: kind,
                title: title,
                urlPath: safePath,
                width: width,
                height: height
            )
        case "updateWindowState":
            if let payload = dict["payload"] as? [String: Any],
               let windowId = payload["windowId"] as? String {
                windowManager.updateWindowState(windowId: windowId, title: payload["title"] as? String)
            }
        case "closeOrHideWindow":
            if let windowId = dict["windowId"] as? String {
                windowManager.closeOrHideWindow(windowId: windowId)
            }
        case "togglePanel":
            let rawTab = (dict["tab"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
            let tab = (rawTab?.isEmpty == false) ? rawTab : nil
            windowManager.togglePanel(tab: tab)
        case "hidePanel":
            windowManager.hidePanel()
        case "openSettingsWindow":
            windowManager.openSettingsWindow()
        case "hideOrbToStandby":
            orbController.hideToStandby()
        case "showOrbContextMenu":
            let payload = dict["payload"] as? [String: Any]
            let voiceActive = (payload?["voiceActive"] as? Bool) ?? false
            let liveViewportOpen = (payload?["liveViewportOpen"] as? Bool) ?? false
            let activeTaskCount = (payload?["activeTaskCount"] as? NSNumber)?.intValue ?? 0
            orbController.presentContextMenu(
                voiceActive: voiceActive,
                liveViewportOpen: liveViewportOpen,
                activeTaskCount: activeTaskCount
            )
        case "openClassicDesktop":
            onOpenClassicDesktop()
        default:
            break
        }
    }

    static func sanitizeLocalPath(_ raw: String) -> String? {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard trimmed.hasPrefix("/"), !trimmed.hasPrefix("//"), !trimmed.contains("://") else {
            return nil
        }
        let lowered = trimmed.lowercased()
        if lowered.hasPrefix("/api/") || lowered == "/api" {
            return nil
        }
        return trimmed
    }

    static func jsBridgeLiteral(
        enabled: Bool,
        corner: FusionCorner,
        wakeWordEnabled: Bool = false
    ) -> String {
        guard enabled else { return "undefined" }
        let wakeLiteral = wakeWordEnabled ? "true" : "false"
        return """
        {
          enabled: true,
          corner: '\(corner.rawValue)',
          wakeWordEnabled: \(wakeLiteral),
          setOrbBounds: function(payload) {
            try { window.webkit.messageHandlers.hi0Fusion.postMessage({ action: 'setOrbBounds', payload: payload || {} }); } catch (_) {}
          },
          setCorner: function(nextCorner) {
            try { window.webkit.messageHandlers.hi0Fusion.postMessage({ action: 'setCorner', corner: nextCorner }); } catch (_) {}
          },
          focusOrbComposer: function() {
            try { window.webkit.messageHandlers.hi0Fusion.postMessage({ action: 'focusOrbComposer' }); } catch (_) {}
          },
          blurOrbComposer: function() {
            try { window.webkit.messageHandlers.hi0Fusion.postMessage({ action: 'blurOrbComposer' }); } catch (_) {}
          },
          startOrbCornerDrag: function() {
            try { window.webkit.messageHandlers.hi0Fusion.postMessage({ action: 'startOrbCornerDrag' }); } catch (_) {}
          },
          startOrbDrag: function() {
            try { window.webkit.messageHandlers.hi0Fusion.postMessage({ action: 'startOrbDrag' }); } catch (_) {}
          },
          setWakeWordEnabled: function(enabled) {
            try { window.webkit.messageHandlers.hi0Fusion.postMessage({ action: 'setWakeWordEnabled', enabled: Boolean(enabled) }); } catch (_) {}
          },
          setVoiceActive: function(active) {
            try { window.webkit.messageHandlers.hi0Fusion.postMessage({ action: 'setVoiceActive', active: Boolean(active) }); } catch (_) {}
          },
          openWindow: function(payload) {
            try { window.webkit.messageHandlers.hi0Fusion.postMessage({ action: 'openWindow', payload: payload || {} }); } catch (_) {}
          },
          updateWindowState: function(payload) {
            try { window.webkit.messageHandlers.hi0Fusion.postMessage({ action: 'updateWindowState', payload: payload || {} }); } catch (_) {}
          },
          closeOrHideWindow: function(windowId) {
            try { window.webkit.messageHandlers.hi0Fusion.postMessage({ action: 'closeOrHideWindow', windowId: windowId }); } catch (_) {}
          },
          togglePanel: function(tab) {
            try { window.webkit.messageHandlers.hi0Fusion.postMessage({ action: 'togglePanel', tab: tab || '' }); } catch (_) {}
          },
          hidePanel: function() {
            try { window.webkit.messageHandlers.hi0Fusion.postMessage({ action: 'hidePanel' }); } catch (_) {}
          },
          openSettingsWindow: function() {
            try { window.webkit.messageHandlers.hi0Fusion.postMessage({ action: 'openSettingsWindow' }); } catch (_) {}
          },
          hideOrbToStandby: function() {
            try { window.webkit.messageHandlers.hi0Fusion.postMessage({ action: 'hideOrbToStandby' }); } catch (_) {}
          },
          showOrbContextMenu: function(payload) {
            try { window.webkit.messageHandlers.hi0Fusion.postMessage({ action: 'showOrbContextMenu', payload: payload || {} }); } catch (_) {}
          },
          openClassicDesktop: function() {
            try { window.webkit.messageHandlers.hi0Fusion.postMessage({ action: 'openClassicDesktop' }); } catch (_) {}
          }
        }
        """
    }
}
