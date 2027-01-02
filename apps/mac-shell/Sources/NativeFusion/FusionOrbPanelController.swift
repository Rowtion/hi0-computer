import Cocoa
import WebKit

/// Transparent WKWebView that accepts the very first click even when its borderless
/// floating NSPanel is non-activating, handles native AppKit drag-and-drop (`.fileURL`,
/// `.URL`, `.string`), and supports smooth direct orb corner dragging without delaying clicks.
final class FusionTransparentWebView: WKWebView {
    var isPointInOrbHitArea: ((NSPoint) -> Bool)?
    var isOrbCornerDragActive: (() -> Bool)?
    var onOrbDragRequested: ((NSPoint) -> Void)?
    var onNativeDragStateChanged: ((Bool) -> Void)?
    var onNativeDropSnapshot: ((FusionRawDropSnapshot) -> Void)?

    private var isNativeDragActive = false
    private var dragDownScreenPoint: NSPoint?
    private var swallowedDragSession = false

    override init(frame: CGRect, configuration: WKWebViewConfiguration) {
        super.init(frame: frame, configuration: configuration)
        registerForDraggedTypes(FusionOrbDropHandler.supportedPasteboardTypes)
    }

    required init?(coder: NSCoder) {
        super.init(coder: coder)
        registerForDraggedTypes(FusionOrbDropHandler.supportedPasteboardTypes)
    }

    override func acceptsFirstMouse(for event: NSEvent?) -> Bool {
        return true
    }

    override var isOpaque: Bool {
        return false
    }

    override func mouseDown(with event: NSEvent) {
        swallowedDragSession = false
        dragDownScreenPoint = nil
        if event.clickCount == 1 && !event.modifierFlags.contains(.control) {
            let screenPt = NSEvent.mouseLocation
            if isPointInOrbHitArea?(screenPt) == true {
                dragDownScreenPoint = screenPt
            }
        }
        super.mouseDown(with: event)
    }

    override func mouseDragged(with event: NSEvent) {
        if isOrbCornerDragActive?() == true {
            swallowedDragSession = true
            return
        }
        if let down = dragDownScreenPoint {
            let cur = NSEvent.mouseLocation
            if hypot(cur.x - down.x, cur.y - down.y) > 18.0 {
                swallowedDragSession = true
                dragDownScreenPoint = nil
                onOrbDragRequested?(down)
                return
            }
        }
        super.mouseDragged(with: event)
    }

    override func mouseUp(with event: NSEvent) {
        dragDownScreenPoint = nil
        if swallowedDragSession {
            swallowedDragSession = false
            return
        }
        super.mouseUp(with: event)
    }

    override func draggingEntered(_ sender: NSDraggingInfo) -> NSDragOperation {
        guard FusionOrbDropHandler.canAccept(pasteboard: sender.draggingPasteboard) else {
            return []
        }
        setNativeDragActive(true)
        return .copy
    }

    override func draggingUpdated(_ sender: NSDraggingInfo) -> NSDragOperation {
        guard isNativeDragActive || FusionOrbDropHandler.canAccept(pasteboard: sender.draggingPasteboard) else {
            return []
        }
        setNativeDragActive(true)
        return .copy
    }

    override func draggingExited(_ sender: NSDraggingInfo?) {
        setNativeDragActive(false)
    }

    override func draggingEnded(_ sender: NSDraggingInfo) {
        setNativeDragActive(false)
    }

    override func performDragOperation(_ sender: NSDraggingInfo) -> Bool {
        let snapshot = FusionOrbDropHandler.extractSnapshot(from: sender.draggingPasteboard)
        setNativeDragActive(false)
        guard !snapshot.isEmpty else { return false }
        onNativeDropSnapshot?(snapshot)
        return true
    }

    private func setNativeDragActive(_ active: Bool) {
        guard isNativeDragActive != active else { return }
        isNativeDragActive = active
        onNativeDragStateChanged?(active)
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
    let onOpenComputer: () -> Void
    let onOpenSettings: () -> Void
    let onQuit: () -> Void
    let onLog: (String) -> Void
}

private struct DeferredOrbBoundsRequest {
    let width: Double
    let height: Double
    let cornerOverride: FusionCorner?
    let immediate: Bool
}

/// Manages the Layer 1 corner floating Spirit Orb + Dynamic Island + attached Live Viewport.
/// Renders ZERO SwiftUI fake chrome — 100% of visual UI comes from the real `FusionOrbApp` React view.
final class FusionOrbPanelController: NSObject {
    private static let cornerDefaultsKey = "hi0.nativeFusion.corner"

    let actions: FusionOrbHostActions
    private var panel: FusionOrbPanel?
    private var webView: FusionTransparentWebView?
    private var currentSize: NSSize = NSSize(width: 132, height: 132)
    private var loadedHub = false
    private var screenObserver: NSObjectProtocol?
    private var cursorGazeTimer: DispatchSourceTimer?
    private var orbDragTimer: DispatchSourceTimer?
    private var lastGazeScreenPoint: NSPoint = .zero
    private var lastCursorMoveUptime: TimeInterval = 0
    private var gazeActiveInWeb = false
    private var lastPointerInsideOrb = false
    private var loggedFirstGazeError = false
    private var loggedFirstGazeActive = false

    private var isNativeDragActive = false
    private var systemDragDetector = FusionSystemDragDetector()
    private var isOrbCornerDragging = false
    private var dragStartMouseScreen: NSPoint = .zero
    private var dragStartPanelOrigin: NSPoint = .zero
    private var deferredBoundsRequest: DeferredOrbBoundsRequest?
    private weak var previousFrontmostApp: NSRunningApplication?

    private(set) var corner: FusionCorner
    private(set) var isInStandby: Bool = false
    private(set) var isAutoHiddenForComputer: Bool = false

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
            guard let self, !self.isOrbCornerDragging else { return }
            self.repositionPanel(animated: false)
        }
    }

    deinit {
        stopOrbCornerDragTimer()
        stopCursorGazeTracking()
        if let screenObserver {
            NotificationCenter.default.removeObserver(screenObserver)
        }
    }

    func startAndShow(hubReady: Bool) {
        ensurePanelCreated()
        isInStandby = false
        isAutoHiddenForComputer = false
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
        isAutoHiddenForComputer = false
        stopOrbCornerDragTimer()
        isOrbCornerDragging = false
        isNativeDragActive = false
        deferredBoundsRequest = nil
        stopCursorGazeTracking()
        panel?.orderOut(nil)
        actions.onLog("fusion orb entered standby (hidden)")
    }

    func setAutoHiddenForComputerWindow(_ shouldAutoHide: Bool, hubReady: Bool) {
        if shouldAutoHide {
            guard !isInStandby, !isAutoHiddenForComputer else { return }
            isAutoHiddenForComputer = true
            stopOrbCornerDragTimer()
            isOrbCornerDragging = false
            stopCursorGazeTracking()
            panel?.orderOut(nil)
            return
        }
        guard isAutoHiddenForComputer else { return }
        isAutoHiddenForComputer = false
        guard !isInStandby else { return }
        ensurePanelCreated()
        if hubReady && !loadedHub {
            loadOrbView()
        }
        repositionPanel(animated: false)
        panel?.orderFrontRegardless()
        startCursorGazeTracking()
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

    func updateBounds(
        width: Double,
        height: Double,
        cornerOverride: FusionCorner?,
        immediate: Bool = false
    ) {
        if isNativeDragActive || isOrbCornerDragging {
            deferredBoundsRequest = DeferredOrbBoundsRequest(
                width: width,
                height: height,
                cornerOverride: cornerOverride,
                immediate: immediate
            )
            return
        }

        let cornerChanged = cornerOverride != nil && cornerOverride != corner
        if let cornerOverride, cornerOverride != corner {
            corner = cornerOverride
            UserDefaults.standard.set(cornerOverride.rawValue, forKey: Self.cornerDefaultsKey)
        }

        let decision = evaluateOrbBoundsUpdate(
            currentWidth: Double(currentSize.width),
            currentHeight: Double(currentSize.height),
            requestedWidth: width,
            requestedHeight: height,
            cornerChanged: cornerChanged,
            immediate: immediate,
            isInteractionLocked: false
        )
        guard decision.shouldUpdateFrame else { return }
        currentSize = NSSize(width: decision.targetWidth, height: decision.targetHeight)
        repositionPanel(animated: decision.shouldAnimate)
    }

    func focusComposer() {
        guard let panel else { return }
        if !NSApp.isActive,
           let front = NSWorkspace.shared.frontmostApplication,
           front.processIdentifier != ProcessInfo.processInfo.processIdentifier {
            previousFrontmostApp = front
        }
        panel.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
        if let webView {
            panel.makeFirstResponder(webView)
        }
    }

    func blurComposer() {
        guard let panel else { return }
        if panel.firstResponder === webView {
            panel.makeFirstResponder(nil)
        }
        if panel.isKeyWindow {
            panel.resignKey()
        }
        let hasOtherVisibleHi0Window = NSApp.windows.contains { win in
            win !== panel && win.isVisible && !win.isMiniaturized && win.canBecomeKey
        }
        if !hasOtherVisibleHi0Window,
           NSApp.isActive,
           let prev = previousFrontmostApp,
           !prev.isTerminated {
            prev.activate(options: [])
        }
        previousFrontmostApp = nil
    }

    func beginOrbCornerDrag(anchorMouseScreenPoint: NSPoint? = nil) {
        guard let panel, panel.isVisible, !isOrbCornerDragging else { return }
        guard (NSEvent.pressedMouseButtons & 1) != 0 else { return }

        dragStartMouseScreen = anchorMouseScreenPoint ?? NSEvent.mouseLocation
        dragStartPanelOrigin = panel.frame.origin
        isOrbCornerDragging = true

        stopOrbCornerDragTimer()
        let timer = DispatchSource.makeTimerSource(queue: .main)
        timer.schedule(deadline: .now(), repeating: .milliseconds(8), leeway: .milliseconds(2))
        timer.setEventHandler { [weak self] in
            self?.tickOrbCornerDrag()
        }
        orbDragTimer = timer
        timer.resume()
    }

    func dispatchCommand(_ payload: [String: Any]) {
        dispatchCustomEvent(name: "hi0-fusion-command", detail: payload)
    }

    func dispatchCustomEvent(name: String, detail: [String: Any]) {
        guard let webView,
              let json = FusionOrbDropHandler.encodeJSONForJS(detail) else {
            return
        }
        let js = "window.dispatchEvent(new CustomEvent('\(name)', { detail: \(json) }));"
        webView.evaluateJavaScript(js, completionHandler: nil)
    }

    func teardown(scriptMessageHandlerNames: [String]) {
        stopOrbCornerDragTimer()
        stopCursorGazeTracking()
        isOrbCornerDragging = false
        isNativeDragActive = false
        deferredBoundsRequest = nil
        previousFrontmostApp = nil
        if let webView {
            webView.isPointInOrbHitArea = nil
            webView.isOrbCornerDragActive = nil
            webView.onOrbDragRequested = nil
            webView.onNativeDragStateChanged = nil
            webView.onNativeDropSnapshot = nil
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

    func popUpContextMenu(_ menu: NSMenu) {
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

        wv.isPointInOrbHitArea = { [weak self] screenPoint in
            guard let self, let panel = self.panel else { return false }
            let center = self.orbCenterScreenPoint(for: panel.frame, corner: self.corner)
            return hypot(screenPoint.x - center.x, screenPoint.y - center.y) <= 42.0
        }
        wv.isOrbCornerDragActive = { [weak self] in
            self?.isOrbCornerDragging == true
        }
        wv.onOrbDragRequested = { [weak self] anchorMouse in
            self?.beginOrbCornerDrag(anchorMouseScreenPoint: anchorMouse)
        }
        wv.onNativeDragStateChanged = { [weak self] active in
            self?.handleNativeDragStateChanged(active)
        }
        wv.onNativeDropSnapshot = { [weak self] snapshot in
            self?.handleNativeDropSnapshot(snapshot)
        }

        p.contentView = wv
        panel = p
        webView = wv
    }

    private func handleNativeDragStateChanged(_ active: Bool) {
        isNativeDragActive = active
        dispatchCustomEvent(name: "hi0-fusion-native-drag", detail: ["active": active])
        if !active {
            flushDeferredBoundsIfUnlocked(preserveCornerOverride: true)
        }
    }

    private func handleNativeDropSnapshot(_ snapshot: FusionRawDropSnapshot) {
        let onLog = actions.onLog
        FusionOrbDropHandler.buildPayloadAsync(snapshot: snapshot, onLog: onLog) { [weak self] payload in
            guard let self, let payload else { return }
            self.dispatchCustomEvent(name: "hi0-fusion-native-drop", detail: payload)
        }
    }

    private func tickOrbCornerDrag() {
        guard let panel, isOrbCornerDragging else {
            finishOrbCornerDrag()
            return
        }
        let mouse = NSEvent.mouseLocation
        let nextOrigin = NSPoint(
            x: dragStartPanelOrigin.x + (mouse.x - dragStartMouseScreen.x),
            y: dragStartPanelOrigin.y + (mouse.y - dragStartMouseScreen.y)
        )
        panel.setFrameOrigin(nextOrigin)
        if (NSEvent.pressedMouseButtons & 1) == 0 {
            finishOrbCornerDrag()
        }
    }

    private func finishOrbCornerDrag() {
        stopOrbCornerDragTimer()
        guard isOrbCornerDragging else { return }
        isOrbCornerDragging = false
        guard let panel else { return }

        let orbCenter = orbCenterScreenPoint(for: panel.frame, corner: corner)
        let targetScreen = NSScreen.screens.first(where: { $0.frame.contains(orbCenter) })
            ?? panel.screen
            ?? NSScreen.main
            ?? NSScreen.screens.first
        let vf = targetScreen?.visibleFrame ?? NSRect(x: 0, y: 0, width: 1440, height: 900)
        let nextCorner = nearestFusionCorner(
            point: FusionPoint(x: Double(orbCenter.x), y: Double(orbCenter.y)),
            visibleFrame: FusionRect(
                x: Double(vf.origin.x),
                y: Double(vf.origin.y),
                width: Double(vf.size.width),
                height: Double(vf.size.height)
            )
        )
        corner = nextCorner
        UserDefaults.standard.set(nextCorner.rawValue, forKey: Self.cornerDefaultsKey)
        repositionPanel(animated: true, duration: 0.22, targetScreen: targetScreen)
        dispatchCommand([
            "command": "set-corner",
            "corner": nextCorner.rawValue,
        ])
        actions.onLog("fusion orb snapped to corner=\(nextCorner.rawValue)")
        flushDeferredBoundsIfUnlocked(preserveCornerOverride: false)
    }

    private func flushDeferredBoundsIfUnlocked(preserveCornerOverride: Bool) {
        guard !isNativeDragActive, !isOrbCornerDragging, let pending = deferredBoundsRequest else {
            return
        }
        deferredBoundsRequest = nil
        updateBounds(
            width: pending.width,
            height: pending.height,
            cornerOverride: preserveCornerOverride ? pending.cornerOverride : nil,
            immediate: pending.immediate
        )
    }

    private func stopOrbCornerDragTimer() {
        orbDragTimer?.cancel()
        orbDragTimer = nil
    }

    private func orbCenterScreenPoint(for frame: NSRect, corner: FusionCorner) -> NSPoint {
        let x: CGFloat = (corner == .bottomRight || corner == .topRight) ? (frame.maxX - 65.0) : (frame.minX + 65.0)
        let y: CGFloat = (corner == .bottomRight || corner == .bottomLeft) ? (frame.minY + 65.0) : (frame.maxY - 65.0)
        return NSPoint(x: x, y: y)
    }

    private func loadOrbView() {
        guard let webView else { return }
        let path = "/?fusion=orb&corner=\(corner.rawValue)"
        let url = actions.buildAuthURL(path)
        loadedHub = true
        actions.onLog("fusion orb loading \(path)")
        webView.load(URLRequest(url: url))
    }

    private func computeFrameForCurrentScreen(screenOverride: NSScreen? = nil) -> NSRect {
        let screen = screenOverride ?? panel?.screen ?? NSScreen.main ?? NSScreen.screens.first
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

    private func repositionPanel(
        animated: Bool,
        duration: TimeInterval = 0.16,
        targetScreen: NSScreen? = nil
    ) {
        guard let panel else { return }
        let target = computeFrameForCurrentScreen(screenOverride: targetScreen)
        guard abs(panel.frame.origin.x - target.origin.x) > 0.5
            || abs(panel.frame.origin.y - target.origin.y) > 0.5
            || abs(panel.frame.size.width - target.size.width) > 0.5
            || abs(panel.frame.size.height - target.size.height) > 0.5 else {
            return
        }
        if animated {
            NSAnimationContext.runAnimationGroup { ctx in
                ctx.duration = duration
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
        if systemDragDetector.isActive {
            dispatchCustomEvent(name: "hi0-fusion-system-drag", detail: ["active": false])
        }
        systemDragDetector.reset()
    }

    /// Reads public AppKit `NSEvent.mouseLocation`, `NSPasteboard(name: .drag).changeCount`,
    /// and public drag pasteboard type identifiers (requires ZERO Accessibility, Input Monitoring,
    /// or Screen Recording permissions):
    /// 1) Auto-expands the corner orb drop target ONLY when the user drags real files on macOS
    ///    (`public.file-url` / `NSFilenamesPboardType`), ignoring links, tabs, text, and UI drags.
    /// 2) Maps full-screen cursor direction smoothly into `ZeroSpiritOrb`'s peak 155pt gaze sweet spot
    ///    so the corner orb's 3D eyes naturally follow the user's cursor, then relax after 3.5s still.
    private func sampleDesktopCursorGaze() {
        guard loadedHub,
              let panel,
              panel.isVisible,
              let webView,
              !webView.isLoading else {
            return
        }

        let leftMouseDown = (NSEvent.pressedMouseButtons & 1) != 0
        let dragPasteboard = NSPasteboard(name: .drag)
        let dragChangeCount = dragPasteboard.changeCount
        if let dragActive = systemDragDetector.sample(
            leftMouseDown: leftMouseDown,
            dragPasteboardChangeCount: dragChangeCount,
            isOrbSelfDragging: isOrbCornerDragging,
            dragPasteboardTypes: {
                dragPasteboard.types?.map(\.rawValue) ?? []
            }
        ) {
            dispatchCustomEvent(name: "hi0-fusion-system-drag", detail: ["active": dragActive])
            if dragActive {
                panel.orderFrontRegardless()
            }
        }

        guard !isOrbCornerDragging, !isNativeDragActive else {
            return
        }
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
}
