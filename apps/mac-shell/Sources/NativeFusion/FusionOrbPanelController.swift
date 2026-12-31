import Cocoa
import WebKit

/// Transparent WKWebView that accepts the very first click even when its borderless
/// floating NSPanel is non-activating, so single-clicking the corner Spirit Orb starts
/// Live Duplex Voice immediately with zero wasted activation clicks.
final class FusionTransparentWebView: WKWebView {
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool {
        return true
    }

    override var isOpaque: Bool {
        return false
    }
}

/// Borderless, transparent, always-on-top NSPanel hosting Layer 1 (`/?fusion=orb`).
/// Stays non-activating so clicking the Spirit Orb never steals focus from the user's
/// active IDE or browser, while still allowing key focus when the inline text composer opens.
final class FusionOrbPanel: NSPanel {
    override var canBecomeKey: Bool {
        return true
    }

    override var canBecomeMain: Bool {
        return false
    }
}

/// Callbacks connecting the thin Layer 1 NSPanel back to AppDelegate / FusionWindowManager.
struct FusionOrbHostActions {
    let makeConfiguration: () -> WKWebViewConfiguration
    let buildAuthURL: (String) -> URL
    let navigationDelegate: WKNavigationDelegate
    let uiDelegate: WKUIDelegate
    let currentLocale: () -> String
    let onOpenPanel: (String) -> Void
    let onOpenBrowserWindow: () -> Void
    let onOpenClassicDesktop: () -> Void
    let onOpenSettings: () -> Void
    let onQuit: () -> Void
    let onLog: (String) -> Void
}

/// Manages the Layer 1 corner floating Spirit Orb + Dynamic Island + attached Live Viewport.
/// Renders ZERO SwiftUI fake chrome — 100% of visual UI comes from the real `FusionOrbApp` React view.
final class FusionOrbPanelController: NSObject {
    private static let cornerDefaultsKey = "hi0.nativeFusion.corner"

    private let actions: FusionOrbHostActions
    private var panel: FusionOrbPanel?
    private var webView: FusionTransparentWebView?
    private var currentSize: NSSize = NSSize(width: 132, height: 132)
    private var loadedHub = false
    private var screenObserver: NSObjectProtocol?
    private var cursorGazeTimer: DispatchSourceTimer?
    private var lastGazeScreenPoint: NSPoint = .zero
    private var lastCursorMoveUptime: TimeInterval = 0
    private var gazeActiveInWeb = false
    private var lastPointerInsideOrb = false
    private var loggedFirstGazeError = false
    private var loggedFirstGazeActive = false

    private(set) var corner: FusionCorner
    private(set) var isInStandby: Bool = false

    var isVisible: Bool {
        return panel?.isVisible == true
    }

    init(actions: FusionOrbHostActions) {
        self.actions = actions
        let saved = UserDefaults.standard.string(forKey: Self.cornerDefaultsKey)
        self.corner = FusionCorner.parse(saved)
        super.init()

        screenObserver = NotificationCenter.default.addObserver(
            forName: NSApplication.didChangeScreenParametersNotification,
            object: nil,
            queue: .main
        ) { [weak self] _ in
            self?.repositionPanel(animated: false)
        }
    }

    deinit {
        stopCursorGazeTracking()
        if let screenObserver {
            NotificationCenter.default.removeObserver(screenObserver)
        }
    }

    func startAndShow(hubReady: Bool) {
        ensurePanelCreated()
        isInStandby = false
        if hubReady && !loadedHub {
            loadOrbView()
        }
        repositionPanel(animated: false)
        panel?.orderFrontRegardless()
        startCursorGazeTracking()
    }

    func showFromStandby(hubReady: Bool, toggleVoiceAfterWake: Bool = false) {
        let wasHidden = !(panel?.isVisible ?? false)
        startAndShow(hubReady: hubReady)
        if toggleVoiceAfterWake {
            let delay: TimeInterval = wasHidden && !loadedHub ? 0.45 : 0.05
            DispatchQueue.main.asyncAfter(deadline: .now() + delay) { [weak self] in
                self?.dispatchCommand(["command": "toggle-voice"])
            }
        }
    }

    func hideToStandby() {
        isInStandby = true
        stopCursorGazeTracking()
        panel?.orderOut(nil)
        actions.onLog("fusion orb entered standby (hidden)")
    }

    func toggleVisibility(hubReady: Bool) {
        if isVisible {
            hideToStandby()
        } else {
            showFromStandby(hubReady: hubReady, toggleVoiceAfterWake: false)
        }
    }

    func reload(hubReady: Bool) {
        guard hubReady else { return }
        loadedHub = false
        ensurePanelCreated()
        loadOrbView()
    }

    func applyAppearance(_ appearance: NSAppearance?) {
        panel?.appearance = appearance
    }

    func setCorner(_ nextCorner: FusionCorner, notifyWeb: Bool = true) {
        corner = nextCorner
        UserDefaults.standard.set(nextCorner.rawValue, forKey: Self.cornerDefaultsKey)
        repositionPanel(animated: true)
        if notifyWeb {
            dispatchCommand([
                "command": "set-corner",
                "corner": nextCorner.rawValue,
            ])
        }
    }

    func updateBounds(width: Double, height: Double, cornerOverride: FusionCorner?) {
        if let cornerOverride, cornerOverride != corner {
            corner = cornerOverride
            UserDefaults.standard.set(cornerOverride.rawValue, forKey: Self.cornerDefaultsKey)
        }
        let clampedW = max(128.0, min(width, 460.0))
        let clampedH = max(128.0, min(height, 480.0))
        let nextSize = NSSize(width: ceil(clampedW), height: ceil(clampedH))
        let sizeChanged = abs(nextSize.width - currentSize.width) > 1.5
            || abs(nextSize.height - currentSize.height) > 1.5
        currentSize = nextSize
        repositionPanel(animated: sizeChanged)
    }

    func dispatchCommand(_ payload: [String: Any]) {
        guard let webView,
              let data = try? JSONSerialization.data(withJSONObject: payload),
              let json = String(data: data, encoding: .utf8) else {
            return
        }
        let js = "window.dispatchEvent(new CustomEvent('hi0-fusion-command', { detail: \(json) }));"
        webView.evaluateJavaScript(js, completionHandler: nil)
    }

    func teardown(scriptMessageHandlerNames: [String]) {
        stopCursorGazeTracking()
        if let webView {
            let ucc = webView.configuration.userContentController
            for name in scriptMessageHandlerNames {
                ucc.removeScriptMessageHandler(forName: name)
            }
            webView.stopLoading()
            webView.navigationDelegate = nil
            webView.uiDelegate = nil
            webView.removeFromSuperview()
        }
        webView = nil
        panel?.orderOut(nil)
        panel = nil
        loadedHub = false
    }

    func presentContextMenu(
        voiceActive: Bool,
        liveViewportOpen: Bool,
        activeTaskCount: Int
    ) {
        let isZh = actions.currentLocale().lowercased().hasPrefix("zh")
        let menu = NSMenu(title: "Hi0")
        menu.autoenablesItems = false

        let voiceTitle: String
        if voiceActive {
            voiceTitle = isZh ? "结束语音对话  ⌃⌥Space" : "Stop Voice  ⌃⌥Space"
        } else {
            voiceTitle = isZh ? "开始语音对话  ⌃⌥Space" : "Start Voice  ⌃⌥Space"
        }
        let voiceItem = NSMenuItem(title: voiceTitle, action: #selector(handleMenuToggleVoice), keyEquivalent: "")
        voiceItem.target = self
        menu.addItem(voiceItem)

        let composerItem = NSMenuItem(
            title: isZh ? "打字下达指令..." : "Quick Text Command...",
            action: #selector(handleMenuQuickComposer),
            keyEquivalent: ""
        )
        composerItem.target = self
        menu.addItem(composerItem)

        let viewportTitle = liveViewportOpen
            ? (isZh ? "收起实时活跃窗" : "Collapse Live Viewport")
            : (isZh ? "展开实时活跃窗" : "Show Live Viewport")
        let viewportItem = NSMenuItem(title: viewportTitle, action: #selector(handleMenuToggleViewport), keyEquivalent: "")
        viewportItem.target = self
        menu.addItem(viewportItem)

        let panelTitle = activeTaskCount > 0
            ? (isZh ? "打开 Hi0 主窗口（\(activeTaskCount) 个进行中）  ⌃⌥K" : "Open Hi0 Home (\(activeTaskCount) running)  ⌃⌥K")
            : (isZh ? "打开 Hi0 主窗口  ⌃⌥K" : "Open Hi0 Home  ⌃⌥K")
        let panelItem = NSMenuItem(title: panelTitle, action: #selector(handleMenuOpenPanel), keyEquivalent: "")
        panelItem.target = self
        menu.addItem(panelItem)

        menu.addItem(.separator())

        let cornerMenu = NSMenu(title: isZh ? "停靠角落" : "Dock Corner")
        let cornerOptions: [(FusionCorner, String)] = [
            (.bottomRight, isZh ? "右下角（推荐）" : "Bottom Right (Recommended)"),
            (.bottomLeft, isZh ? "左下角" : "Bottom Left"),
            (.topLeft, isZh ? "左上角" : "Top Left"),
            (.topRight, isZh ? "右上角" : "Top Right"),
        ]
        for (option, title) in cornerOptions {
            let item = NSMenuItem(title: title, action: #selector(handleMenuSelectCorner(_:)), keyEquivalent: "")
            item.target = self
            item.representedObject = option.rawValue
            item.state = (option == corner) ? .on : .off
            cornerMenu.addItem(item)
        }
        let cornerParent = NSMenuItem(title: isZh ? "停靠位置" : "Dock Corner", action: nil, keyEquivalent: "")
        cornerParent.submenu = cornerMenu
        menu.addItem(cornerParent)

        let standbyItem = NSMenuItem(
            title: isZh ? "待机隐藏灵球（按 ⌃⌥Space 随时唤醒）" : "Hide Orb to Standby (⌃⌥Space to Wake)",
            action: #selector(handleMenuHideToStandby),
            keyEquivalent: ""
        )
        standbyItem.target = self
        menu.addItem(standbyItem)

        menu.addItem(.separator())

        let browserItem = NSMenuItem(
            title: isZh ? "打开 ✦ Hi0 隔离浏览器" : "Open ✦ Hi0 Isolated Browser",
            action: #selector(handleMenuOpenBrowser),
            keyEquivalent: ""
        )
        browserItem.target = self
        menu.addItem(browserItem)

        let classicItem = NSMenuItem(
            title: isZh ? "打开经典桌面窗口" : "Open Classic Desktop Window",
            action: #selector(handleMenuOpenClassic),
            keyEquivalent: ""
        )
        classicItem.target = self
        menu.addItem(classicItem)

        let settingsItem = NSMenuItem(
            title: isZh ? "设置..." : "Settings...",
            action: #selector(handleMenuOpenSettings),
            keyEquivalent: ""
        )
        settingsItem.target = self
        menu.addItem(settingsItem)

        menu.addItem(.separator())

        let quitItem = NSMenuItem(
            title: isZh ? "退出 Hi0 Computer" : "Quit Hi0 Computer",
            action: #selector(handleMenuQuit),
            keyEquivalent: ""
        )
        quitItem.target = self
        menu.addItem(quitItem)

        if let view = webView {
            let screenLoc = NSEvent.mouseLocation
            let windowLoc = panel?.convertPoint(fromScreen: screenLoc) ?? .zero
            let viewLoc = view.convert(windowLoc, from: nil)
            menu.popUp(positioning: nil, at: viewLoc, in: view)
        } else {
            menu.popUp(positioning: nil, at: NSEvent.mouseLocation, in: nil)
        }
    }

    private func ensurePanelCreated() {
        guard panel == nil else { return }
        let frame = computeFrameForCurrentScreen()
        let p = FusionOrbPanel(
            contentRect: frame,
            styleMask: [.borderless, .nonactivatingPanel],
            backing: .buffered,
            defer: false
        )
        p.level = .floating
        p.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .ignoresCycle]
        p.isOpaque = false
        p.backgroundColor = .clear
        p.hasShadow = false
        p.isMovableByWindowBackground = false
        p.hidesOnDeactivate = false
        p.acceptsMouseMovedEvents = true
        p.becomesKeyOnlyIfNeeded = true
        p.isReleasedWhenClosed = false

        let wv = FusionTransparentWebView(frame: NSRect(origin: .zero, size: frame.size), configuration: actions.makeConfiguration())
        #if DEBUG
        wv.isInspectable = true
        #else
        wv.isInspectable = false
        #endif
        wv.navigationDelegate = actions.navigationDelegate
        wv.uiDelegate = actions.uiDelegate
        wv.allowsBackForwardNavigationGestures = false
        wv.autoresizingMask = [.width, .height]
        wv.setValue(false, forKey: "drawsBackground")
        wv.underPageBackgroundColor = .clear
        wv.wantsLayer = true
        wv.layer?.backgroundColor = NSColor.clear.cgColor

        p.contentView = wv
        panel = p
        webView = wv
    }

    private func loadOrbView() {
        guard let webView else { return }
        let path = "/?fusion=orb&corner=\(corner.rawValue)"
        let url = actions.buildAuthURL(path)
        loadedHub = true
        actions.onLog("fusion orb loading \(path)")
        webView.load(URLRequest(url: url))
    }

    private func computeFrameForCurrentScreen() -> NSRect {
        let screen = panel?.screen ?? NSScreen.main ?? NSScreen.screens.first
        let vf = screen?.visibleFrame ?? NSRect(x: 0, y: 0, width: 1440, height: 900)
        let rect = computeOrbPanelFrame(
            visibleFrame: FusionRect(
                x: Double(vf.origin.x),
                y: Double(vf.origin.y),
                width: Double(vf.size.width),
                height: Double(vf.size.height)
            ),
            corner: corner,
            contentWidth: Double(currentSize.width),
            contentHeight: Double(currentSize.height)
        )
        return NSRect(x: rect.x, y: rect.y, width: rect.width, height: rect.height)
    }

    private func repositionPanel(animated: Bool) {
        guard let panel else { return }
        let target = computeFrameForCurrentScreen()
        guard abs(panel.frame.origin.x - target.origin.x) > 0.5
            || abs(panel.frame.origin.y - target.origin.y) > 0.5
            || abs(panel.frame.size.width - target.size.width) > 0.5
            || abs(panel.frame.size.height - target.size.height) > 0.5 else {
            return
        }
        if animated {
            NSAnimationContext.runAnimationGroup { ctx in
                ctx.duration = 0.16
                ctx.timingFunction = CAMediaTimingFunction(name: .easeOut)
                panel.animator().setFrame(target, display: true)
            }
        } else {
            panel.setFrame(target, display: true)
        }
    }

    private func startCursorGazeTracking() {
        guard cursorGazeTimer == nil else { return }
        let timer = DispatchSource.makeTimerSource(queue: .main)
        timer.schedule(deadline: .now() + .milliseconds(250), repeating: .milliseconds(33), leeway: .milliseconds(8))
        timer.setEventHandler { [weak self] in
            self?.sampleDesktopCursorGaze()
        }
        timer.resume()
        cursorGazeTimer = timer
    }

    private func stopCursorGazeTracking() {
        cursorGazeTimer?.cancel()
        cursorGazeTimer = nil
        gazeActiveInWeb = false
        lastPointerInsideOrb = false
    }

    /// Reads public AppKit `NSEvent.mouseLocation` (requires ZERO Accessibility, Input Monitoring,
    /// or Screen Recording permissions) and maps full-screen cursor direction smoothly into
    /// `ZeroSpiritOrb`'s peak 155pt gaze sweet spot so the corner orb's 3D eyes naturally follow
    /// the user's cursor anywhere on their macOS desktop, then relax into idle glances after 3.5s still.
    private func sampleDesktopCursorGaze() {
        guard loadedHub, let panel, panel.isVisible, let webView, !webView.isLoading else { return }
        let now = ProcessInfo.processInfo.systemUptime
        let mouse = NSEvent.mouseLocation
        let frame = panel.frame

        let orbLocalX: CGFloat = (corner == .bottomRight || corner == .topRight) ? (frame.width - 65.0) : 65.0
        let orbLocalY: CGFloat = (corner == .bottomRight || corner == .bottomLeft) ? (frame.height - 65.0) : 65.0
        let orbScreenX = frame.origin.x + orbLocalX
        let orbScreenY = frame.maxY - orbLocalY

        let dx = mouse.x - orbScreenX
        let dy = orbScreenY - mouse.y
        let dist = hypot(dx, dy)
        let isInsideOrb = dist <= 52.0
        let moved = hypot(mouse.x - lastGazeScreenPoint.x, mouse.y - lastGazeScreenPoint.y) >= 1.2

        if moved {
            lastGazeScreenPoint = mouse
            lastCursorMoveUptime = now
        }

        let hoverChanged = isInsideOrb != lastPointerInsideOrb
        lastPointerInsideOrb = isInsideOrb

        let shouldTrackGaze = isInsideOrb || (lastCursorMoveUptime > 0 && (now - lastCursorMoveUptime) < 3.5)

        if shouldTrackGaze && (moved || hoverChanged || !gazeActiveInWeb) {
            gazeActiveInWeb = true
            let mappedDist: CGFloat = dist < 4.0 ? 0.0 : min(155.0, 52.0 + dist * 0.24)
            let clientX = orbLocalX + (dist >= 4.0 ? (dx / dist) * mappedDist : 0.0)
            let clientY = orbLocalY + (dist >= 4.0 ? (dy / dist) * mappedDist : 0.0)
            var js = "window.dispatchEvent(new PointerEvent('pointermove',{clientX:\(String(format: "%.1f", clientX)),clientY:\(String(format: "%.1f", clientY)),bubbles:false}));"
            if hoverChanged {
                js += "window.dispatchEvent(new CustomEvent('hi0-fusion-hover',{detail:{hovered:\(isInsideOrb ? "true" : "false")}}));"
            }
            if !loggedFirstGazeActive {
                loggedFirstGazeActive = true
                let diagJs = js + "(function(){var e=document.querySelector('.zero-orb');var r=document.querySelector('.zero-orb__eyes rect');return JSON.stringify({v:e&&e.dataset.visual,gl:e&&e.dataset.webgl,ex:r&&r.getAttribute('x'),cx:\(String(format: "%.0f", clientX)),cy:\(String(format: "%.0f", clientY))});})()"
                webView.evaluateJavaScript(diagJs) { [weak self] res, err in
                    if let err {
                        self?.actions.onLog("fusion gaze eval error=\(err.localizedDescription)")
                    } else if let s = res as? String {
                        self?.actions.onLog("fusion gaze first-dispatch \(s)")
                    }
                }
            } else {
                webView.evaluateJavaScript(js) { [weak self] _, err in
                    if let err, self?.loggedFirstGazeError == false {
                        self?.loggedFirstGazeError = true
                        self?.actions.onLog("fusion gaze eval error=\(err.localizedDescription)")
                    }
                }
            }
        } else if !shouldTrackGaze && (gazeActiveInWeb || hoverChanged) {
            gazeActiveInWeb = false
            var js = "window.dispatchEvent(new PointerEvent('pointermove',{clientX:-9999,clientY:-9999,bubbles:false}));"
            if hoverChanged {
                js += "window.dispatchEvent(new CustomEvent('hi0-fusion-hover',{detail:{hovered:false}}));"
            }
            webView.evaluateJavaScript(js, completionHandler: nil)
        }
    }

    @objc private func handleMenuToggleVoice() {
        dispatchCommand(["command": "toggle-voice"])
    }

    @objc private func handleMenuQuickComposer() {
        panel?.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
        dispatchCommand(["command": "open-composer"])
    }

    @objc private func handleMenuToggleViewport() {
        dispatchCommand(["command": "toggle-viewport"])
    }

    @objc private func handleMenuOpenPanel() {
        actions.onOpenPanel("works")
    }

    @objc private func handleMenuSelectCorner(_ sender: NSMenuItem) {
        if let raw = sender.representedObject as? String {
            setCorner(FusionCorner.parse(raw), notifyWeb: true)
        }
    }

    @objc private func handleMenuHideToStandby() {
        hideToStandby()
    }

    @objc private func handleMenuOpenBrowser() {
        actions.onOpenBrowserWindow()
    }

    @objc private func handleMenuOpenClassic() {
        actions.onOpenClassicDesktop()
    }

    @objc private func handleMenuOpenSettings() {
        actions.onOpenSettings()
    }

    @objc private func handleMenuQuit() {
        actions.onQuit()
    }
}
