import Carbon
import Cocoa
import WebKit

/// Global macOS hotkeys using Carbon `RegisterEventHotKey`, which requires ZERO Accessibility
/// and ZERO Input Monitoring / Screen Recording privacy permissions.
final class FusionGlobalHotkeys {
    private static let signature: OSType = 0x4849_3046 // 'HI0F'
    private static let voiceHotkeyId: UInt32 = 1
    private static let panelHotkeyId: UInt32 = 2

    private var eventHandler: EventHandlerRef?
    private var voiceHotKeyRef: EventHotKeyRef?
    private var panelHotKeyRef: EventHotKeyRef?

    private let onVoiceWake: () -> Void
    private let onTogglePanel: () -> Void

    init(onVoiceWake: @escaping () -> Void, onTogglePanel: @escaping () -> Void) {
        self.onVoiceWake = onVoiceWake
        self.onTogglePanel = onTogglePanel
        register()
    }

    deinit {
        unregister()
    }

    private func register() {
        var eventType = EventTypeSpec(
            eventClass: OSType(kEventClassKeyboard),
            eventKind: UInt32(kEventHotKeyPressed)
        )
        let selfPtr = Unmanaged.passUnretained(self).toOpaque()
        let status = InstallEventHandler(
            GetApplicationEventTarget(),
            { _, event, userData -> OSStatus in
                guard let event, let userData else { return OSStatus(eventNotHandledErr) }
                let instance = Unmanaged<FusionGlobalHotkeys>.fromOpaque(userData).takeUnretainedValue()
                var hotKeyID = EventHotKeyID()
                let err = GetEventParameter(
                    event,
                    EventParamName(kEventParamDirectObject),
                    EventParamType(typeEventHotKeyID),
                    nil,
                    MemoryLayout<EventHotKeyID>.size,
                    nil,
                    &hotKeyID
                )
                guard err == noErr, hotKeyID.signature == FusionGlobalHotkeys.signature else {
                    return OSStatus(eventNotHandledErr)
                }
                DispatchQueue.main.async {
                    switch hotKeyID.id {
                    case FusionGlobalHotkeys.voiceHotkeyId:
                        instance.onVoiceWake()
                    case FusionGlobalHotkeys.panelHotkeyId:
                        instance.onTogglePanel()
                    default:
                        break
                    }
                }
                return noErr
            },
            1,
            &eventType,
            selfPtr,
            &eventHandler
        )
        guard status == noErr else { return }

        let modifiers = UInt32(controlKey | optionKey)
        // ⌃⌥Space -> Wake Orb & Toggle Live Duplex Voice
        let voiceID = EventHotKeyID(signature: Self.signature, id: Self.voiceHotkeyId)
        RegisterEventHotKey(
            UInt32(kVK_Space),
            modifiers,
            voiceID,
            GetApplicationEventTarget(),
            0,
            &voiceHotKeyRef
        )

        // ⌃⌥K -> Toggle Layer 3 On-Demand Panel
        let panelID = EventHotKeyID(signature: Self.signature, id: Self.panelHotkeyId)
        RegisterEventHotKey(
            UInt32(kVK_ANSI_K),
            modifiers,
            panelID,
            GetApplicationEventTarget(),
            0,
            &panelHotKeyRef
        )
    }

    func unregister() {
        if let voiceHotKeyRef {
            UnregisterEventHotKey(voiceHotKeyRef)
            self.voiceHotKeyRef = nil
        }
        if let panelHotKeyRef {
            UnregisterEventHotKey(panelHotKeyRef)
            self.panelHotKeyRef = nil
        }
        if let eventHandler {
            RemoveEventHandler(eventHandler)
            self.eventHandler = nil
        }
    }
}

/// Host callbacks for Layer 2 native windows & Layer 3 on-demand panel.
struct FusionWindowHostActions {
    let makeConfiguration: () -> WKWebViewConfiguration
    let buildAuthURL: (String) -> URL
    let navigationDelegate: WKNavigationDelegate
    let uiDelegate: WKUIDelegate
    let currentLocale: () -> String
    let currentAppearance: () -> NSAppearance?
    let scriptMessageHandlerNames: [String]
    let onWindowVisibilityChanged: () -> Void
    let onLog: (String) -> Void
}

private final class FusionNativeWindowEntry {
    let id: String
    let kind: FusionWindowKind
    var urlPath: String
    var rawTitle: String
    let window: NSWindow
    var webView: WKWebView?
    var unloadWorkItem: DispatchWorkItem?

    init(
        id: String,
        kind: FusionWindowKind,
        urlPath: String,
        rawTitle: String,
        window: NSWindow,
        webView: WKWebView
    ) {
        self.id = id
        self.kind = kind
        self.urlPath = urlPath
        self.rawTitle = rawTitle
        self.window = window
        self.webView = webView
    }
}

/// Orchestrates Layer 2 true native macOS windows (`artifact:<id>`, `browser`, `wayland:<surface>`,
/// `settings`) with park-on-close background preservation for browser/Wayland apps, and the Layer 3
/// on-demand Hi0 Home window with automatic 60-second hidden WebView reclamation.
final class FusionWindowManager: NSObject, NSWindowDelegate {
    private let actions: FusionWindowHostActions
    private var entriesById: [String: FusionNativeWindowEntry] = [:]
    private var idByWindowNumber: [Int: String] = [:]

    // Native Hi0 Home Window (Two-column Works & Workshop window, unloads hidden WebView after 60s)
    private var panelWindow: NSWindow?
    private var panelWebView: WKWebView?
    private var panelActiveTab: String = "works"
    private var panelUnloadWorkItem: DispatchWorkItem?

    var hasVisibleNativeWindows: Bool {
        if panelWindow?.isVisible == true { return true }
        return entriesById.values.contains { $0.window.isVisible && !$0.window.isMiniaturized }
    }

    var hasAnyOpenNativeWindow: Bool {
        if panelWindow?.isVisible == true || panelWindow?.isMiniaturized == true { return true }
        return entriesById.values.contains { $0.window.isVisible || $0.window.isMiniaturized }
    }

    var isComputerWindowKey: Bool {
        guard let entry = entriesById["computer"] else { return false }
        return NSApp.isActive
            && entry.window.isVisible
            && !entry.window.isMiniaturized
            && entry.window.isKeyWindow
    }

    init(actions: FusionWindowHostActions) {
        self.actions = actions
        super.init()
    }

    func openWindow(
        windowId: String,
        kind: FusionWindowKind,
        title: String,
        urlPath: String,
        width: Double?,
        height: Double?
    ) {
        let safeId = windowId.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !safeId.isEmpty else { return }

        if kind == .panel {
            openPanel(tab: "works")
            return
        }
        let resolvedId = (kind == .settings) ? "settings" : (kind == .computer ? "computer" : safeId)

        if let existing = entriesById[resolvedId] {
            existing.unloadWorkItem?.cancel()
            existing.unloadWorkItem = nil
            existing.rawTitle = title
            existing.window.title = formatFusionWindowTitle(
                kind: existing.kind,
                rawTitle: title,
                locale: actions.currentLocale()
            )
            if existing.webView == nil {
                let wv = makeManagedWebView(frame: existing.window.contentView?.bounds ?? existing.window.frame)
                existing.window.contentView = wv
                existing.webView = wv
                wv.load(URLRequest(url: actions.buildAuthURL(urlPath)))
            } else if existing.urlPath != urlPath {
                existing.urlPath = urlPath
                existing.webView?.load(URLRequest(url: actions.buildAuthURL(urlPath)))
            }
            if NSApp.activationPolicy() != .regular {
                NSApp.setActivationPolicy(.regular)
            }
            if existing.window.isMiniaturized {
                existing.window.deminiaturize(nil)
            }
            existing.window.makeKeyAndOrderFront(nil)
            NSApp.activate(ignoringOtherApps: true)
            actions.onWindowVisibilityChanged()
            actions.onLog("fusion focused native window id=\(resolvedId) kind=\(kind.rawValue)")
            return
        }

        let defaultSize = kind.defaultSize
        let w = max(540, min(width ?? defaultSize.width, 1800))
        let h = max(400, min(height ?? defaultSize.height, 1200))

        let screen = NSScreen.main ?? NSScreen.screens.first
        let vf = screen?.visibleFrame ?? NSRect(x: 0, y: 0, width: 1440, height: 900)
        let cascadeOffset = CGFloat((entriesById.count % 5) * 26)
        let x = vf.origin.x + max(24, (vf.width - CGFloat(w)) * 0.5) + cascadeOffset
        let y = vf.origin.y + max(24, (vf.height - CGFloat(h)) * 0.5) - cascadeOffset
        let rect = NSRect(x: x, y: y, width: CGFloat(w), height: CGFloat(h))

        var styleMask: NSWindow.StyleMask = [.titled, .closable, .miniaturizable, .resizable]
        if kind == .settings || kind == .computer {
            styleMask.insert(.fullSizeContentView)
        }
        let win = NSWindow(
            contentRect: rect,
            styleMask: styleMask,
            backing: .buffered,
            defer: false
        )
        win.delegate = self
        win.isReleasedWhenClosed = false
        win.collectionBehavior = [.managed, .fullScreenPrimary, .participatesInCycle]
        win.minSize = (kind == .settings) ? NSSize(width: 740, height: 520) : NSSize(width: 520, height: 380)
        win.title = formatFusionWindowTitle(kind: kind, rawTitle: title, locale: actions.currentLocale())
        if kind == .settings || kind == .computer {
            win.titleVisibility = .hidden
            win.titlebarAppearsTransparent = true
            win.titlebarSeparatorStyle = .none
        }
        win.appearance = (kind == .computer)
            ? NSAppearance(named: .darkAqua)
            : actions.currentAppearance()

        let wv = makeManagedWebView(frame: NSRect(origin: .zero, size: rect.size))
        win.contentView = wv

        let entry = FusionNativeWindowEntry(
            id: resolvedId,
            kind: kind,
            urlPath: urlPath,
            rawTitle: title,
            window: win,
            webView: wv
        )
        entriesById[resolvedId] = entry
        idByWindowNumber[win.windowNumber] = resolvedId

        let authURL = actions.buildAuthURL(urlPath)
        actions.onLog("fusion opening native window id=\(resolvedId) kind=\(kind.rawValue) path=\(urlPath)")
        if NSApp.activationPolicy() != .regular {
            NSApp.setActivationPolicy(.regular)
        }
        wv.load(URLRequest(url: authURL))
        win.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
        actions.onWindowVisibilityChanged()
    }

    func updateWindowState(windowId: String, title: String?) {
        guard let entry = entriesById[windowId] else { return }
        if let title, !title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            entry.rawTitle = title
            entry.window.title = formatFusionWindowTitle(
                kind: entry.kind,
                rawTitle: title,
                locale: actions.currentLocale()
            )
        }
    }

    func closeOrHideWindow(windowId: String) {
        if windowId == "panel" {
            hidePanel()
            return
        }
        guard let entry = entriesById[windowId] else { return }
        parkOrScheduleUnload(entry)
    }

    func openSettingsWindow() {
        openWindow(
            windowId: "settings",
            kind: .settings,
            title: "",
            urlPath: "/?fusion=settings",
            width: 880,
            height: 640
        )
    }

    func togglePanel(tab: String?) {
        let normalizedTab = (tab ?? "works").trimmingCharacters(in: .whitespacesAndNewlines)
        let targetTab = normalizedTab.isEmpty ? "works" : normalizedTab
        if let panel = panelWindow, panel.isVisible {
            if tab == nil || targetTab == panelActiveTab {
                hidePanel()
                return
            }
            panelActiveTab = targetTab
            dispatchPanelTab(targetTab)
            panel.makeKeyAndOrderFront(nil)
            NSApp.activate(ignoringOtherApps: true)
            return
        }
        openPanel(tab: targetTab)
    }

    func openPanel(tab: String = "works") {
        panelUnloadWorkItem?.cancel()
        panelUnloadWorkItem = nil
        panelActiveTab = tab

        if panelWindow == nil {
            let size = NSSize(width: 1040, height: 700)
            let screen = NSScreen.main ?? NSScreen.screens.first
            let vf = screen?.visibleFrame ?? NSRect(x: 0, y: 0, width: 1440, height: 900)
            let rect = NSRect(
                x: vf.origin.x + (vf.width - size.width) * 0.5,
                y: vf.origin.y + (vf.height - size.height) * 0.52,
                width: size.width,
                height: size.height
            )
            let win = NSWindow(
                contentRect: rect,
                styleMask: [.titled, .closable, .miniaturizable, .resizable, .fullSizeContentView],
                backing: .buffered,
                defer: false
            )
            win.delegate = self
            win.isReleasedWhenClosed = false
            win.collectionBehavior = [.managed, .fullScreenPrimary, .participatesInCycle]
            win.title = "Hi0"
            win.titleVisibility = .hidden
            win.titlebarAppearsTransparent = true
            win.titlebarSeparatorStyle = .none
            win.minSize = NSSize(width: 760, height: 520)
            win.appearance = actions.currentAppearance()
            panelWindow = win
        }

        guard let panel = panelWindow else { return }
        if panelWebView == nil {
            let wv = makeManagedWebView(frame: panel.contentView?.bounds ?? panel.frame)
            panel.contentView = wv
            panelWebView = wv
            let path = "/?fusion=panel&tab=\(tab)"
            actions.onLog("fusion loading Home window path=\(path)")
            wv.load(URLRequest(url: actions.buildAuthURL(path)))
        } else {
            dispatchPanelTab(tab)
        }

        if NSApp.activationPolicy() != .regular {
            NSApp.setActivationPolicy(.regular)
        }
        if panel.isMiniaturized {
            panel.deminiaturize(nil)
        }
        panel.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
        actions.onWindowVisibilityChanged()
    }

    func hidePanel() {
        guard let panel = panelWindow else { return }
        panel.orderOut(nil)
        actions.onWindowVisibilityChanged()
        panelUnloadWorkItem?.cancel()
        let work = DispatchWorkItem { [weak self] in
            guard let self, let p = self.panelWindow, !p.isVisible else { return }
            self.actions.onLog("fusion unloading idle Layer 3 panel WebView after grace period")
            if let wv = self.panelWebView {
                self.teardownWebView(wv)
                self.panelWebView = nil
            }
            p.contentView = NSView(frame: p.frame)
        }
        panelUnloadWorkItem = work
        DispatchQueue.main.asyncAfter(
            deadline: .now() + FusionPanelGracePolicy.defaultHiddenUnloadDelaySeconds,
            execute: work
        )
    }

    func applyAppearance(_ appearance: NSAppearance?) {
        panelWindow?.appearance = appearance
        for entry in entriesById.values {
            entry.window.appearance = (entry.kind == .computer)
                ? NSAppearance(named: .darkAqua)
                : appearance
        }
    }

    func refreshLocalizedTitles() {
        let locale = actions.currentLocale()
        for entry in entriesById.values {
            entry.window.title = formatFusionWindowTitle(
                kind: entry.kind,
                rawTitle: entry.rawTitle,
                locale: locale
            )
        }
    }

    func syncWakeWordState(_ enabled: Bool) {
        let literal = enabled ? "true" : "false"
        let js = """
        if (window.hi0Native && window.hi0Native.fusion) { window.hi0Native.fusion.wakeWordEnabled = \(literal); }
        window.dispatchEvent(new CustomEvent('hi0-fusion-command', { detail: { command: 'set-wake-word', enabled: \(literal) } }));
        """
        panelWebView?.evaluateJavaScript(js, completionHandler: nil)
        for entry in entriesById.values {
            entry.webView?.evaluateJavaScript(js, completionHandler: nil)
        }
    }

    func teardownAll() {
        panelUnloadWorkItem?.cancel()
        panelUnloadWorkItem = nil
        if let panelWebView {
            teardownWebView(panelWebView)
            self.panelWebView = nil
        }
        panelWindow?.orderOut(nil)
        panelWindow = nil

        for entry in entriesById.values {
            entry.unloadWorkItem?.cancel()
            entry.unloadWorkItem = nil
            if let wv = entry.webView {
                teardownWebView(wv)
                entry.webView = nil
            }
            entry.window.orderOut(nil)
        }
        entriesById.removeAll()
        idByWindowNumber.removeAll()
    }

    func windowDidBecomeKey(_ notification: Notification) {
        actions.onWindowVisibilityChanged()
    }

    func windowDidResignKey(_ notification: Notification) {
        actions.onWindowVisibilityChanged()
    }

    func windowDidMiniaturize(_ notification: Notification) {
        actions.onWindowVisibilityChanged()
    }

    func windowDidDeminiaturize(_ notification: Notification) {
        actions.onWindowVisibilityChanged()
    }

    func windowShouldClose(_ sender: NSWindow) -> Bool {
        if sender === panelWindow {
            hidePanel()
            return false
        }
        if let id = idByWindowNumber[sender.windowNumber], let entry = entriesById[id] {
            parkOrScheduleUnload(entry)
            return false
        }
        return true
    }

    private func parkOrScheduleUnload(_ entry: FusionNativeWindowEntry) {
        entry.window.orderOut(nil)
        if entry.kind.parksOnClose {
            // Park in background without killing Zero's Computer, isolated browser, or Linux apps
            actions.onLog("fusion parked native window id=\(entry.id) kind=\(entry.kind.rawValue)")
            actions.onWindowVisibilityChanged()
            return
        }
        actions.onWindowVisibilityChanged()
        // Artifacts release WebContent RAM shortly after closing
        entry.unloadWorkItem?.cancel()
        let entryId = entry.id
        let work = DispatchWorkItem { [weak self] in
            guard let self, let current = self.entriesById[entryId], !current.window.isVisible else { return }
            self.actions.onLog("fusion releasing closed artifact WebView id=\(entryId)")
            if let wv = current.webView {
                self.teardownWebView(wv)
                current.webView = nil
            }
            self.idByWindowNumber.removeValue(forKey: current.window.windowNumber)
            self.entriesById.removeValue(forKey: entryId)
        }
        entry.unloadWorkItem = work
        DispatchQueue.main.asyncAfter(deadline: .now() + 15.0, execute: work)
    }

    private func dispatchPanelTab(_ tab: String) {
        guard let panelWebView,
              let data = try? JSONSerialization.data(withJSONObject: ["command": "set-panel-tab", "tab": tab]),
              let json = String(data: data, encoding: .utf8) else {
            return
        }
        let js = "window.dispatchEvent(new CustomEvent('hi0-fusion-command', { detail: \(json) }));"
        panelWebView.evaluateJavaScript(js, completionHandler: nil)
    }

    private func makeManagedWebView(frame: NSRect) -> WKWebView {
        let wv = WKWebView(frame: frame, configuration: actions.makeConfiguration())
        #if DEBUG
        wv.isInspectable = true
        #else
        wv.isInspectable = false
        #endif
        wv.navigationDelegate = actions.navigationDelegate
        wv.uiDelegate = actions.uiDelegate
        wv.allowsBackForwardNavigationGestures = false
        wv.autoresizingMask = [.width, .height]
        return wv
    }

    private func teardownWebView(_ webView: WKWebView) {
        let ucc = webView.configuration.userContentController
        for name in actions.scriptMessageHandlerNames {
            ucc.removeScriptMessageHandler(forName: name)
        }
        webView.stopLoading()
        webView.navigationDelegate = nil
        webView.uiDelegate = nil
        webView.removeFromSuperview()
    }
}
