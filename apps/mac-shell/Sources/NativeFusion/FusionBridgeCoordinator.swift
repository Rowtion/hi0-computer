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
    private var appActivityObservers: [NSObjectProtocol] = []
    private var isVoiceActive: Bool = false
    private let isHubReady: () -> Bool
    private let isClassicWindowVisible: () -> Bool
    private let onOpenClassicDesktop: () -> Void
    private let onWakeWordStateChanged: (Bool) -> Void
    private let onWindowVisibilityChanged: () -> Void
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

    var hasVisibleNativeWindows: Bool {
        windowManager.hasAnyOpenNativeWindow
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
        isClassicWindowVisible: @escaping () -> Bool = { false },
        onOpenClassicDesktop: @escaping () -> Void,
        onWakeWordStateChanged: @escaping (Bool) -> Void = { _ in },
        onWindowVisibilityChanged: @escaping () -> Void = {},
        onQuit: @escaping () -> Void,
        onLog: @escaping (String) -> Void
    ) {
        self.isHubReady = isHubReady
        self.isClassicWindowVisible = isClassicWindowVisible
        self.onOpenClassicDesktop = onOpenClassicDesktop
        self.onWakeWordStateChanged = onWakeWordStateChanged
        self.onWindowVisibilityChanged = onWindowVisibilityChanged
        self.onLog = onLog

        var visibilityCallback: () -> Void = {}
        let wm = FusionWindowManager(
            actions: FusionWindowHostActions(
                makeConfiguration: makeConfiguration,
                buildAuthURL: buildAuthURL,
                navigationDelegate: navigationDelegate,
                uiDelegate: uiDelegate,
                currentLocale: currentLocale,
                currentAppearance: currentAppearance,
                scriptMessageHandlerNames: scriptMessageHandlerNames,
                onWindowVisibilityChanged: { visibilityCallback() },
                onLog: onLog
            )
        )
        self.windowManager = wm

        self.orbController = FusionOrbPanelController(
            actions: FusionOrbHostActions(
                makeConfiguration: makeConfiguration,
                buildAuthURL: buildAuthURL,
                navigationDelegate: navigationDelegate,
                uiDelegate: uiDelegate,
                currentLocale: currentLocale,
                onOpenPanel: { tab in wm.openPanel(tab: tab) },
                onOpenComputer: {
                    let isZh = currentLocale().lowercased().hasPrefix("zh")
                    wm.openWindow(
                        windowId: "computer",
                        kind: .computer,
                        title: isZh ? "Zero 的电脑" : "Zero's Computer",
                        urlPath: "/?fusion=computer",
                        width: 1280,
                        height: 800
                    )
                },
                onOpenSettings: { wm.openSettingsWindow() },
                onQuit: onQuit,
                onLog: onLog
            )
        )
        super.init()
        visibilityCallback = { [weak self] in
            self?.syncActivationPolicy()
            self?.syncOrbAutoHideForComputerWindow()
            self?.onWindowVisibilityChanged()
        }

        let nc = NotificationCenter.default
        for name in [NSApplication.didBecomeActiveNotification, NSApplication.didResignActiveNotification] {
            let token = nc.addObserver(forName: name, object: nil, queue: .main) { [weak self] _ in
                self?.syncOrbAutoHideForComputerWindow()
            }
            appActivityObservers.append(token)
        }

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
                self.windowManager.syncWakeWordState(enabled)
                self.onWakeWordStateChanged(enabled)
            },
            onLog: onLog
        )
        self.wakeWordController = wakeController
    }

    deinit {
        removeAppActivityObservers()
    }

    private func removeAppActivityObservers() {
        for token in appActivityObservers {
            NotificationCenter.default.removeObserver(token)
        }
        appActivityObservers.removeAll()
    }

    private func syncOrbAutoHideForComputerWindow() {
        guard isHubReady() else { return }
        let shouldAutoHide = shouldAutoHideOrbForActiveComputerWindow(
            isComputerWindowKey: windowManager.isComputerWindowKey,
            isVoiceActive: isVoiceActive,
            isOrbInUserStandby: orbController.isInStandby
        )
        orbController.setAutoHiddenForComputerWindow(shouldAutoHide, hubReady: true)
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

    func syncActivationPolicy() {
        let wantRegular = shouldUseRegularActivationPolicyForFusion(
            hasVisibleNativeWindows: windowManager.hasAnyOpenNativeWindow,
            hasVisibleClassicWindow: isClassicWindowVisible(),
            isAccessoryUIElement: isLSUIElementBundle()
        )
        let target: NSApplication.ActivationPolicy = wantRegular ? .regular : .accessory
        if NSApp.activationPolicy() != target {
            NSApp.setActivationPolicy(target)
        }
    }

    func startOnHubReady() {
        installHotkeys()
        orbController.startAndShow(hubReady: true)
        syncActivationPolicy()
        syncOrbAutoHideForComputerWindow()
        wakeWordController?.startIfPreviouslyEnabled()
    }

    func handleAppReopen() {
        guard isHubReady() else { return }
        if !orbController.isVisible && !orbController.isAutoHiddenForComputer {
            orbController.showFromStandby(hubReady: true, toggleVoiceAfterWake: false)
        }
        windowManager.openPanel(tab: "works")
    }

    func toggleOrbVisibility() {
        orbController.toggleVisibility(hubReady: isHubReady())
    }

    func toggleVoiceFromMenu() {
        guard isHubReady() else { return }
        orbController.showFromStandby(hubReady: true, toggleVoiceAfterWake: true)
    }

    func setWakeWordEnabled(_ enabled: Bool, userInitiated: Bool = true) {
        wakeWordController?.setEnabled(enabled, userInitiated: userInitiated)
    }

    func setVoiceActive(_ active: Bool) {
        isVoiceActive = active
        wakeWordController?.setVoiceActive(active)
        syncOrbAutoHideForComputerWindow()
    }

    func openPanel(tab: String = "works") {
        guard isHubReady() else { return }
        windowManager.openPanel(tab: tab)
    }

    func openSettingsWindow() {
        guard isHubReady() else { return }
        windowManager.openSettingsWindow()
    }

    func openComputerWindow(isZh: Bool) {
        guard isHubReady() else { return }
        windowManager.openWindow(
            windowId: "computer",
            kind: .computer,
            title: isZh ? "Zero 的电脑" : "Zero's Computer",
            urlPath: "/?fusion=computer",
            width: 1280,
            height: 800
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
        removeAppActivityObservers()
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
            let activeTaskCount = (payload?["activeTaskCount"] as? NSNumber)?.intValue ?? 0
            orbController.presentContextMenu(
                voiceActive: voiceActive,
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
