import AppKit
import AVFoundation
import Darwin
import FusionCore
import WebKit

/// Borderless, transparent, click-through overlay panel covering the active screen's
/// visible frame so the real React `SpiritOrbDock` (`/?surface=orb`) — including its
/// sculptural WebGL `ZeroSpiritOrb`, Skydive-style live subtitles, wake shockwaves,
/// micro-satellites, and native DOM click-gesture audio — floats directly on macOS
/// with zero fake desktop, zero fake Dock, and zero SwiftUI parallel shell.
final class OrbOverlayPanel: NSPanel {
    override var canBecomeKey: Bool { true }
    override var canBecomeMain: Bool { false }
}

@MainActor
private final class OrbOverlayWebView: WKWebView {
    var onRightClick: ((NSEvent, NSView) -> Bool)?
    var onDropURLs: (([URL]) -> Bool)?

    override func rightMouseDown(with event: NSEvent) {
        if onRightClick?(event, self) == true {
            return
        }
        super.rightMouseDown(with: event)
    }

    override func mouseDown(with event: NSEvent) {
        if event.modifierFlags.contains(.control), onRightClick?(event, self) == true {
            return
        }
        super.mouseDown(with: event)
    }

    override func draggingEntered(_ sender: NSDraggingInfo) -> NSDragOperation {
        extractDropURLs(sender.draggingPasteboard).isEmpty ? [] : .copy
    }

    override func performDragOperation(_ sender: NSDraggingInfo) -> Bool {
        let urls = extractDropURLs(sender.draggingPasteboard)
        guard !urls.isEmpty else { return false }
        return onDropURLs?(urls) ?? false
    }

    private func extractDropURLs(_ pb: NSPasteboard) -> [URL] {
        var urls: [URL] = []
        if let fileURLs = pb.readObjects(forClasses: [NSURL.self], options: [.urlReadingFileURLsOnly: true]) as? [URL] {
            urls.append(contentsOf: fileURLs)
        }
        if urls.isEmpty, let str = pb.string(forType: .URL) ?? pb.string(forType: .string) {
            let trimmed = str.trimmingCharacters(in: .whitespacesAndNewlines)
            if let u = URL(string: trimmed), let scheme = u.scheme?.lowercased(), scheme == "http" || scheme == "https" {
                urls.append(u)
            }
        }
        return urls
    }
}

@MainActor
final class OrbOverlayController: NSObject, WKNavigationDelegate, WKUIDelegate, WKScriptMessageHandler {
    let panel: OrbOverlayPanel
    private(set) var screen: NSScreen
    private var webView: OrbOverlayWebView?
    private var trustedPort: Int?
    private var isBridgeReady = false
    private var pendingCommands: [String] = []

    /// Viewport-space hit rects (`top-left` origin, CSS px) reported by `FusionOrbSurface`.
    private var viewportHitRects: [CGRect] = []
    private var isPointerDragging = false
    private var isInputFocused = false
    private var isContextMenuOpen = false
    private var isVisibleOnDesktop = true
    private var pollTimer: Timer?
    private var standbyHideWorkItem: DispatchWorkItem?
    private var lastGazeMouse: NSPoint = .zero
    private var leftDownDragCount: Int?
    private var isSystemDragActive = false

    var contextMenuProvider: (() -> NSMenu)?
    var onOpenSurface: ((_ surface: String, _ route: String?) -> Void)?
    var onVoiceActiveChanged: ((Bool) -> Void)?
    var onDropURLs: (([URL]) -> Void)?
    var onOpenExternalURL: ((URL) -> Void)?
    var onLog: ((String) -> Void)?

    override init() {
        screen = NSScreen.main ?? NSScreen.screens[0]
        panel = OrbOverlayPanel(
            contentRect: screen.visibleFrame,
            styleMask: [.borderless, .nonactivatingPanel],
            backing: .buffered,
            defer: false
        )
        super.init()

        panel.isOpaque = false
        panel.backgroundColor = .clear
        panel.hasShadow = false
        panel.level = .floating
        panel.collectionBehavior = [.canJoinAllSpaces, .stationary, .fullScreenAuxiliary, .ignoresCycle]
        panel.isExcludedFromWindowsMenu = true
        panel.hidesOnDeactivate = false
        panel.isMovable = false
        panel.becomesKeyOnlyIfNeeded = true
        panel.ignoresMouseEvents = true

        NotificationCenter.default.addObserver(
            forName: NSApplication.didChangeScreenParametersNotification,
            object: nil,
            queue: .main
        ) { [weak self] _ in
            MainActor.assumeIsolated {
                self?.syncScreenFrame()
            }
        }

        panel.orderFrontRegardless()
        startPolling()
    }

    var primaryOrbScreenRect: CGRect? {
        let f = panel.frame
        let screenRects = viewportHitRects.map { r in
            CGRect(x: f.minX + r.minX, y: f.maxY - r.maxY, width: r.width, height: r.height)
        }
        return screenRects.first
    }

    func load(url: URL) {
        teardownWebViewOnly()
        trustedPort = url.port ?? (url.scheme?.lowercased() == "https" ? 443 : 80)
        isBridgeReady = false
        viewportHitRects = []

        let config = WKWebViewConfiguration()
        // Use persistent default store so dragged orb corner, subtitle scale, and voice preferences persist.
        config.websiteDataStore = .default()
        config.mediaTypesRequiringUserActionForPlayback = []
        let ucc = WKUserContentController()
        ucc.add(self, name: "hi0OrbBridge")
        config.userContentController = ucc

        let wv = OrbOverlayWebView(frame: NSRect(origin: .zero, size: panel.frame.size), configuration: config)
        wv.autoresizingMask = [.width, .height]
        wv.setValue(false, forKey: "drawsBackground")
        wv.wantsLayer = true
        wv.layer?.backgroundColor = NSColor.clear.cgColor
        wv.navigationDelegate = self
        wv.uiDelegate = self
        wv.registerForDraggedTypes([.fileURL, .URL, .string])
        wv.onRightClick = { [weak self] event, view in
            guard let self, let menu = self.contextMenuProvider?() else { return false }
            self.isContextMenuOpen = true
            self.panel.ignoresMouseEvents = false
            NSMenu.popUpContextMenu(menu, with: event, for: view)
            self.isContextMenuOpen = false
            return true
        }
        wv.onDropURLs = { [weak self] urls in
            self?.onDropURLs?(urls)
            return true
        }

        panel.contentView = wv
        if isVisibleOnDesktop {
            panel.orderFrontRegardless()
        }
        webView = wv
        onLog?("orb overlay loading \(url.host ?? "127.0.0.1"):\(trustedPort ?? 0)")
        wv.load(URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 30))
    }

    // MARK: - Native Commands -> Real SpiritOrbDock

    func toggleVoice() {
        evalOverlayJS("window.__hi0OrbOverlay && window.__hi0OrbOverlay.toggleVoice && window.__hi0OrbOverlay.toggleVoice()")
    }

    func startVoice() {
        evalOverlayJS("window.__hi0OrbOverlay && window.__hi0OrbOverlay.startVoice && window.__hi0OrbOverlay.startVoice()")
    }

    func stopVoice() {
        evalOverlayJS("window.__hi0OrbOverlay && window.__hi0OrbOverlay.stopVoice && window.__hi0OrbOverlay.stopVoice()")
    }

    func setListeningMode(_ mode: OrbVoiceListeningMode) {
        let raw = mode.rawValue
        evalOverlayJS("window.__hi0OrbOverlay && window.__hi0OrbOverlay.setListeningMode && window.__hi0OrbOverlay.setListeningMode('\(raw)')")
    }

    func openInput() {
        setVisible(true)
        panel.ignoresMouseEvents = false
        NSApp.activate(ignoringOtherApps: true)
        panel.makeKeyAndOrderFront(nil)
        evalOverlayJS("window.__hi0OrbOverlay && window.__hi0OrbOverlay.openInput && window.__hi0OrbOverlay.openInput()")
    }

    func closeInput() {
        isInputFocused = false
        evalOverlayJS("window.__hi0OrbOverlay && window.__hi0OrbOverlay.closeInput && window.__hi0OrbOverlay.closeInput()")
        if panel.isKeyWindow { panel.resignKey() }
    }

    func setAnchor(_ corner: Corner) {
        let anchor: String
        switch corner {
        case .topLeft: anchor = "top-left"
        case .topRight: anchor = "top-right"
        case .bottomLeft: anchor = "bottom-left"
        case .bottomRight: anchor = "bottom-right"
        }
        evalOverlayJS("window.__hi0OrbOverlay && window.__hi0OrbOverlay.setAnchor && window.__hi0OrbOverlay.setAnchor('\(anchor)')")
    }

    func setVisible(_ visible: Bool) {
        isVisibleOnDesktop = visible
        standbyHideWorkItem?.cancel()
        standbyHideWorkItem = nil
        if visible {
            syncScreenFrame()
            panel.orderFrontRegardless()
            evalOverlayJS("window.__hi0OrbOverlay && window.__hi0OrbOverlay.setVisible && window.__hi0OrbOverlay.setVisible(true)")
        } else {
            isInputFocused = false
            isPointerDragging = false
            panel.ignoresMouseEvents = true
            if panel.isKeyWindow { panel.resignKey() }
            evalOverlayJS("window.__hi0OrbOverlay && window.__hi0OrbOverlay.setVisible && window.__hi0OrbOverlay.setVisible(false)")
            let work = DispatchWorkItem { [weak self] in
                MainActor.assumeIsolated {
                    guard let self, !self.isVisibleOnDesktop else { return }
                    self.panel.orderOut(nil)
                }
            }
            standbyHideWorkItem = work
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.22, execute: work)
        }
    }

    func teardown() {
        pollTimer?.invalidate()
        pollTimer = nil
        standbyHideWorkItem?.cancel()
        standbyHideWorkItem = nil
        teardownWebViewOnly()
        panel.close()
    }

    private func teardownWebViewOnly() {
        isBridgeReady = false
        pendingCommands.removeAll()
        viewportHitRects.removeAll()
        if let wv = webView {
            wv.configuration.userContentController.removeScriptMessageHandler(forName: "hi0OrbBridge")
            wv.navigationDelegate = nil
            wv.uiDelegate = nil
            wv.loadHTMLString("", baseURL: nil)
        }
        panel.contentView = nil
        webView = nil
    }

    private func evalOverlayJS(_ expr: String) {
        guard isBridgeReady, let webView else {
            pendingCommands.append(expr)
            return
        }
        webView.evaluateJavaScript("void (\(expr));", completionHandler: nil)
    }

    private func markBridgeReadyIfNeeded() {
        guard !isBridgeReady else { return }
        isBridgeReady = true
        onLog?("orb overlay ready (queued=\(pendingCommands.count))")
        let queued = pendingCommands
        pendingCommands.removeAll()
        for expr in queued {
            evalOverlayJS(expr)
        }
    }

    private func syncScreenFrame() {
        if !NSScreen.screens.contains(screen) {
            screen = NSScreen.main ?? NSScreen.screens[0]
        }
        panel.setFrame(screen.visibleFrame, display: true)
    }

    // MARK: - Click-Through + Desktop Cursor Gaze Polling (.default mode -> pauses during NSMenu)

    private func startPolling() {
        let timer = Timer(timeInterval: 1.0 / 30.0, repeats: true) { [weak self] _ in
            MainActor.assumeIsolated { self?.poll() }
        }
        RunLoop.main.add(timer, forMode: .default)
        pollTimer = timer
    }

    private func poll() {
        if isContextMenuOpen { return }
        guard isVisibleOnDesktop else {
            if !panel.ignoresMouseEvents { panel.ignoresMouseEvents = true }
            return
        }

        let mouse = NSEvent.mouseLocation
        let f = panel.frame

        // Detect external drag session (e.g. Finder file / Safari URL) so dropping onto the orb works.
        let leftDown = (NSEvent.pressedMouseButtons & 1) != 0
        let dragCount = NSPasteboard(name: .drag).changeCount
        if leftDown {
            if leftDownDragCount == nil { leftDownDragCount = dragCount }
            if !isSystemDragActive, let start = leftDownDragCount, dragCount != start, !isPointerDragging {
                isSystemDragActive = true
            }
        } else {
            leftDownDragCount = nil
            if isSystemDragActive { isSystemDragActive = false }
        }

        let vx = mouse.x - f.minX
        let vy = f.maxY - mouse.y
        let pointInViewport = CGPoint(x: vx, y: vy)
        let insideInteractive = viewportHitRects.contains { $0.insetBy(dx: -6, dy: -6).contains(pointInViewport) }
        let shouldAcceptMouse = insideInteractive || isPointerDragging || isInputFocused || (isSystemDragActive && insideInteractive)

        if panel.ignoresMouseEvents == shouldAcceptMouse {
            panel.ignoresMouseEvents = !shouldAcceptMouse
        }

        // Forward real macOS cursor coordinates when mouse is elsewhere so Zero's 3D eyes naturally track you.
        if !shouldAcceptMouse, isBridgeReady, hypot(mouse.x - lastGazeMouse.x, mouse.y - lastGazeMouse.y) >= 3.0 {
            lastGazeMouse = mouse
            webView?.evaluateJavaScript(
                "void (window.__hi0OrbOverlay && window.__hi0OrbOverlay.pushPointer && window.__hi0OrbOverlay.pushPointer(\(Int(vx)),\(Int(vy))));",
                completionHandler: nil
            )
        }
    }

    // MARK: - WKScriptMessageHandler

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        guard message.name == "hi0OrbBridge", message.frameInfo.isMainFrame else { return }
        let origin = message.frameInfo.securityOrigin
        let host = origin.host.lowercased()
        guard origin.protocol.lowercased() == "http",
              (host == "127.0.0.1" || host == "localhost" || host == "hi0.localhost"),
              origin.port == (trustedPort ?? origin.port)
        else { return }
        guard let dict = message.body as? [String: Any], let msgType = dict["type"] as? String else { return }

        switch msgType {
        case "ready":
            markBridgeReadyIfNeeded()
        case "hitRects":
            if let rawList = dict["rects"] as? [[String: Any]] {
                viewportHitRects = rawList.compactMap { item in
                    guard let x = item["x"] as? Double,
                          let y = item["y"] as? Double,
                          let w = item["width"] as? Double,
                          let h = item["height"] as? Double,
                          w > 0, h > 0
                    else { return nil }
                    return CGRect(x: x, y: y, width: w, height: h)
                }
            }
        case "pointerActive":
            isPointerDragging = (dict["active"] as? Bool) ?? false
            if isPointerDragging {
                panel.ignoresMouseEvents = false
            }
        case "focusInput":
            let active = (dict["active"] as? Bool) ?? false
            isInputFocused = active
            if active {
                panel.ignoresMouseEvents = false
                NSApp.activate(ignoringOtherApps: true)
                panel.makeKeyAndOrderFront(nil)
            } else if panel.isKeyWindow {
                panel.resignKey()
            }
        case "voiceActive":
            if let active = dict["active"] as? Bool {
                onVoiceActiveChanged?(active)
            }
        case "openSurface":
            if let surface = dict["surface"] as? String {
                let route = dict["route"] as? String
                onOpenSurface?(surface, route)
            }
        default:
            break
        }
    }

    // MARK: - WKNavigationDelegate & WKUIDelegate

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        webView.evaluateJavaScript("Boolean(window.__hi0OrbOverlay && window.__hi0OrbOverlay.toggleVoice)") { [weak self] val, _ in
            if let ready = val as? Bool, ready {
                DispatchQueue.main.async {
                    self?.markBridgeReadyIfNeeded()
                }
            }
        }
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        onLog?("orb overlay navigation failed: \(error.localizedDescription)")
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        onLog?("orb overlay provisional navigation failed: \(error.localizedDescription)")
    }

    func webView(
        _ webView: WKWebView,
        decidePolicyFor navigationAction: WKNavigationAction,
        decisionHandler: @escaping (WKNavigationActionPolicy) -> Void
    ) {
        guard let url = navigationAction.request.url else {
            decisionHandler(.allow)
            return
        }
        let host = url.host?.lowercased() ?? ""
        let isLoopback = host == "127.0.0.1" || host == "localhost" || host == "hi0.localhost"
        if navigationAction.targetFrame?.isMainFrame == true, !isLoopback,
           let scheme = url.scheme?.lowercased(), scheme == "http" || scheme == "https"
        {
            onOpenExternalURL?(url)
            decisionHandler(.cancel)
            return
        }
        decisionHandler(.allow)
    }

    func webView(
        _ webView: WKWebView,
        createWebViewWith configuration: WKWebViewConfiguration,
        for navigationAction: WKNavigationAction,
        windowFeatures: WKWindowFeatures
    ) -> WKWebView? {
        if let url = navigationAction.request.url {
            onOpenExternalURL?(url)
        }
        return nil
    }

    func webView(
        _ webView: WKWebView,
        requestMediaCapturePermissionFor origin: WKSecurityOrigin,
        initiatedByFrame frame: WKFrameInfo,
        type: WKMediaCaptureType,
        decisionHandler: @escaping (WKPermissionDecision) -> Void
    ) {
        let proto = origin.protocol.lowercased()
        let host = origin.host.lowercased()
        let isLoopback = (proto == "http" || proto == "https") &&
            (host == "127.0.0.1" || host == "localhost" || host == "hi0.localhost" || host.hasSuffix(".hi0.localhost"))
        guard isLoopback else {
            decisionHandler(.deny)
            return
        }
        guard type == .microphone else {
            decisionHandler(.grant)
            return
        }
        switch AVCaptureDevice.authorizationStatus(for: .audio) {
        case .authorized:
            decisionHandler(.grant)
        case .notDetermined:
            let isNonLaunchServicesParent =
                Bundle.main.bundleIdentifier == nil
                || (Darwin.getppid() != 1
                    && ProcessInfo.processInfo.environment["HI0_ALLOW_DIRECT_TCC_PROMPT"] != "1")
            if isNonLaunchServicesParent {
                onLog?("orb overlay microphone permission skipped under direct non-LaunchServices launch")
                decisionHandler(.deny)
                return
            }
            AVCaptureDevice.requestAccess(for: .audio) { [weak self] granted in
                DispatchQueue.main.async {
                    self?.onLog?("orb overlay microphone permission granted=\(granted)")
                    decisionHandler(granted ? .grant : .deny)
                }
            }
        case .denied, .restricted:
            decisionHandler(.deny)
        @unknown default:
            decisionHandler(.prompt)
        }
    }
}
