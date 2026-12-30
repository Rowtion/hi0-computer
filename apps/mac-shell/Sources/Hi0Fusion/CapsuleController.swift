import AppKit
import Combine
import FusionCore
import SwiftUI

/// Borderless, non-activating panel that floats above normal windows on
/// every Space and never steals focus unless the user starts typing into it.
final class CapsulePanel: NSPanel {
    override var canBecomeKey: Bool { true }
    override var canBecomeMain: Bool { false }
}

/// Hosting view that presents a flicker-free native AppKit `NSMenu` on right-click,
/// bypassing SwiftUI `.contextMenu` invalidation inside non-activating panels.
@MainActor
private final class CapsuleHostingView<Content: View>: NSHostingView<Content> {
    var onRightClick: ((NSEvent, NSView) -> Bool)?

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
}

/// Hosts the capsule canvas, keeps it docked to a screen corner, handles
/// standby `orderOut` / spring emergence, and makes every transparent pixel
/// click-through (only the capsule, chips, attention stack, and viewport
/// rects accept the mouse).
@MainActor
final class CapsuleController: NSObject, NSWindowDelegate {
    let panel: CapsulePanel
    let orbBridge = ZeroOrbBridge()
    private let state: AppState
    private let settings: AppSettings
    private var hitRects: [CGRect] = []
    private var pollTimer: Timer?
    private var tickCounter: Int = 0
    private var standbyHideWorkItem: DispatchWorkItem?
    private var lastVisibilityMode: OrbVisibilityMode
    private var bag: Set<AnyCancellable> = []
    private(set) var screen: NSScreen
    private var dragStartMouse: NSPoint?
    private var dragStartOrigin: NSPoint?
    private var leftDownDragCount: Int?
    private var dragSessionActive = false
    private var lastGazeMouse: NSPoint = .zero
    private var isContextMenuOpen = false
    var contextMenuProvider: (() -> NSMenu)?

    init(state: AppState, settings: AppSettings, feed: ViewportFeed, actions: (CapsuleController) -> CapsuleActions) {
        self.state = state
        self.settings = settings
        self.lastVisibilityMode = state.visibilityMode
        screen = NSScreen.main ?? NSScreen.screens[0]
        panel = CapsulePanel(contentRect: NSRect(x: 0, y: 0, width: 400, height: 400), styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
        super.init()

        panel.isOpaque = false
        panel.backgroundColor = .clear
        panel.hasShadow = false
        panel.level = .statusBar
        panel.collectionBehavior = [.canJoinAllSpaces, .stationary, .fullScreenAuxiliary, .ignoresCycle]
        panel.isExcludedFromWindowsMenu = true
        panel.hidesOnDeactivate = false
        panel.isMovable = false
        panel.becomesKeyOnlyIfNeeded = true
        panel.delegate = self
        panel.ignoresMouseEvents = true

        var a = actions(self)
        let forward = a.hitRectsChanged
        a.hitRectsChanged = { [weak self] rects in
            self?.hitRects = rects
            forward(rects)
        }
        let host = CapsuleHostingView(rootView: CapsuleCanvas(state: state, settings: settings, feed: feed, orbBridge: orbBridge, actions: a))
        host.sizingOptions = []
        host.onRightClick = { [weak self] event, view in
            guard let self, let menu = self.contextMenuProvider?() else { return false }
            self.isContextMenuOpen = true
            self.panel.ignoresMouseEvents = false
            NSMenu.popUpContextMenu(menu, with: event, for: view)
            self.isContextMenuOpen = false
            return true
        }
        panel.contentView = host

        settings.$corner.dropFirst().sink { [weak self] _ in
            DispatchQueue.main.async { self?.layout(animated: true) }
        }.store(in: &bag)
        settings.$viewportSize.dropFirst().sink { [weak self] _ in
            DispatchQueue.main.async { self?.layout(animated: false) }
        }.store(in: &bag)
        settings.$topRightAvoidance.dropFirst().sink { [weak self] _ in
            DispatchQueue.main.async { self?.layout(animated: true) }
        }.store(in: &bag)

        state.$orbSnapshot
            .receive(on: RunLoop.main)
            .sink { [weak self] snapshot in
                self?.applyVisibilitySnapshot(snapshot)
            }
            .store(in: &bag)

        state.$orbGlanceTarget
            .compactMap { $0 }
            .receive(on: RunLoop.main)
            .sink { [weak self] target in
                self?.orbBridge.glance(dx: target.dx, dyDown: target.dyDown, duration: target.duration)
            }
            .store(in: &bag)

        NotificationCenter.default.addObserver(forName: NSApplication.didChangeScreenParametersNotification, object: nil, queue: .main) { [weak self] _ in
            MainActor.assumeIsolated {
                guard let self else { return }
                if !NSScreen.screens.contains(self.screen) { self.screen = NSScreen.main ?? NSScreen.screens[0] }
                self.layout(animated: false)
            }
        }

        layout(animated: false)
        if state.visibilityMode.isCapsuleVisible {
            panel.orderFrontRegardless()
        } else {
            panel.orderOut(nil)
        }
        startPolling()
    }

    /// Canvas content size (excluding shadow padding): wide enough for the
    /// largest island, attention stack, and viewport so nothing reflows the window.
    private var contentSize: CGSize {
        let vp = settings.viewportSize.size
        let width = max(vp.width, 440)
        let height = Theme.capsuleHeight + 8 + 2 * (32 + 8) + vp.height + 160
        return CGSize(width: width, height: height)
    }

    func layout(animated: Bool) {
        let frame: CGRect
        if state.visibilityMode == .centered {
            let vf = screen.visibleFrame
            let size = contentSize
            let centered = CGRect(
                x: vf.midX - size.width / 2,
                y: vf.midY - size.height / 2,
                width: size.width,
                height: size.height
            )
            frame = centered.insetBy(dx: -Theme.canvasPadding, dy: -Theme.canvasPadding)
        } else {
            let placement = CornerLayout.place(
                corner: settings.corner,
                visibleFrame: screen.visibleFrame,
                capsuleSize: contentSize,
                viewportSize: nil,
                topRightAvoidance: settings.topRightAvoidance,
                bannerColumn: HotZoneEstimator.bannerColumn(visibleFrame: screen.visibleFrame)
            )
            frame = placement.capsule.insetBy(dx: -Theme.canvasPadding, dy: -Theme.canvasPadding)
        }

        if animated {
            NSAnimationContext.runAnimationGroup { ctx in
                ctx.duration = 0.34
                ctx.timingFunction = CAMediaTimingFunction(controlPoints: 0.2, 0.9, 0.25, 1)
                panel.animator().setFrame(frame, display: true)
            }
        } else {
            panel.setFrame(frame, display: true)
        }
    }

    private func applyVisibilitySnapshot(_ snapshot: OrbStateSnapshot) {
        let prev = lastVisibilityMode
        lastVisibilityMode = snapshot.visibilityMode

        if snapshot.visibilityMode == .standby {
            panel.ignoresMouseEvents = true
            if panel.isKeyWindow { panel.resignKey() }
            standbyHideWorkItem?.cancel()
            let work = DispatchWorkItem { [weak self] in
                MainActor.assumeIsolated {
                    guard let self, self.state.visibilityMode == .standby else { return }
                    self.panel.orderOut(nil)
                }
            }
            standbyHideWorkItem = work
            // Brief window for SwiftUI spring shrink before orderOut(nil) leaves 0px footprint.
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.22, execute: work)
            return
        }

        standbyHideWorkItem?.cancel()
        standbyHideWorkItem = nil

        if !panel.isVisible || prev == .standby {
            layout(animated: false)
            panel.orderFrontRegardless()
        } else if prev != snapshot.visibilityMode {
            layout(animated: true)
        }

        if snapshot.springEmergencePending {
            orbBridge.triggerWakePulse()
            state.acknowledgeSpringEmergence()
        }
    }

    private func currentOrbCenterScreenPoint() -> CGPoint {
        if let cap = capsuleScreenRect {
            let x = settings.corner.isLeft
                ? cap.minX + Theme.orbSize / 2
                : cap.maxX - Theme.orbSize / 2
            return CGPoint(x: x, y: cap.midY)
        }
        let f = panel.frame
        return CGPoint(
            x: settings.corner.isLeft
                ? f.minX + Theme.canvasPadding + Theme.orbSize / 2
                : f.maxX - Theme.canvasPadding - Theme.orbSize / 2,
            y: settings.corner.isTop
                ? f.maxY - Theme.canvasPadding - Theme.orbSize / 2
                : f.minY + Theme.canvasPadding + Theme.orbSize / 2
        )
    }

    /// Briefly glances toward a newly opened window (~900ms) while keeping
    /// the orb anchored in its docked corner (Orb Spatial Anchor Rule).
    func glance(toward windowFrame: CGRect, duration: TimeInterval = 0.9) {
        guard state.visibilityMode != .standby else { return }
        let orbCenter = currentOrbCenterScreenPoint()
        let targetCenter = CGPoint(x: windowFrame.midX, y: windowFrame.midY)
        orbBridge.glance(
            dx: targetCenter.x - orbCenter.x,
            dyDown: orbCenter.y - targetCenter.y,
            duration: duration
        )
    }

    /// Screen-space rects of the interactive elements.
    var interactiveScreenRects: [CGRect] {
        let f = panel.frame
        return hitRects.map { r in
            CGRect(x: f.minX + r.minX, y: f.maxY - r.maxY, width: r.width, height: r.height)
        }
    }

    /// Screen-space rect of the capsule bar (first reported rect is the bar
    /// for top corners, last for bottom corners — use the one nearest the edge).
    var capsuleScreenRect: CGRect? {
        let rects = interactiveScreenRects
        return settings.corner.isTop ? rects.max(by: { $0.maxY < $1.maxY }) : rects.min(by: { $0.minY < $1.minY })
    }

    // MARK: Click-through + hover + system drag detection

    private func startPolling() {
        // Schedule on `.default` (NOT `.common`) so AppKit automatically pauses polling
        // during NSMenu `.eventTracking`, preventing menu flicker and hover oscillation.
        let timer = Timer(timeInterval: 1.0 / 30.0, repeats: true) { [weak self] _ in
            MainActor.assumeIsolated { self?.poll() }
        }
        RunLoop.main.add(timer, forMode: .default)
        pollTimer = timer
    }

    private func poll() {
        if isContextMenuOpen { return }

        tickCounter += 1
        if tickCounter >= 15 {
            tickCounter = 0
            state.tickOrb()
        }

        guard state.visibilityMode != .standby else {
            if !panel.ignoresMouseEvents { panel.ignoresMouseEvents = true }
            if state.isHovering { state.isHovering = false }
            return
        }

        let mouse = NSEvent.mouseLocation
        let inside = interactiveScreenRects.contains { $0.insetBy(dx: -4, dy: -4).contains(mouse) }
        let shouldIgnore = !(inside || state.isDragging)
        if panel.ignoresMouseEvents != shouldIgnore { panel.ignoresMouseEvents = shouldIgnore }
        if state.isHovering != inside, !state.isDragging { state.isHovering = inside }

        // Forward real desktop cursor position to ZeroSpiritOrb so Zero's 3D
        // floating eyes naturally follow the user's pointer across the desktop.
        if hypot(mouse.x - lastGazeMouse.x, mouse.y - lastGazeMouse.y) >= 2.5 {
            lastGazeMouse = mouse
            let orbCenter = currentOrbCenterScreenPoint()
            orbBridge.pushGaze(dx: mouse.x - orbCenter.x, dyDown: orbCenter.y - mouse.y)
        }

        // Detect a drag session started in any app (Finder file, browser
        // link) by watching the drag pasteboard's change count while the
        // button is held. Contents are never read until the user drops.
        let leftDown = NSEvent.pressedMouseButtons & 1 != 0
        let dragCount = NSPasteboard(name: .drag).changeCount
        if leftDown {
            if leftDownDragCount == nil { leftDownDragCount = dragCount }
            if !dragSessionActive, let start = leftDownDragCount, dragCount != start, !state.isDragging {
                dragSessionActive = true
                state.isSystemDragActive = true
            }
        } else {
            leftDownDragCount = nil
            if dragSessionActive {
                dragSessionActive = false
                state.isSystemDragActive = false
            }
        }
    }

    // MARK: Dragging the capsule between corners

    func dragChanged() {
        let mouse = NSEvent.mouseLocation
        if dragStartMouse == nil {
            dragStartMouse = mouse
            dragStartOrigin = panel.frame.origin
            state.isDragging = true
        }
        guard let sm = dragStartMouse, let so = dragStartOrigin else { return }
        panel.setFrameOrigin(NSPoint(x: so.x + mouse.x - sm.x, y: so.y + mouse.y - sm.y))
    }

    func dragEnded() {
        let mouse = NSEvent.mouseLocation
        defer {
            dragStartMouse = nil
            dragStartOrigin = nil
            state.isDragging = false
        }
        guard dragStartMouse != nil else { return }
        if let target = NSScreen.screens.first(where: { $0.frame.contains(mouse) }) { screen = target }
        if state.visibilityMode == .centered {
            state.returnToDockedCorner()
        }
        let corner = CornerLayout.nearestCorner(to: mouse, in: screen.visibleFrame)
        let previous = settings.corner
        LabLog.record("corner_snap", ["from": previous.rawValue, "to": corner.rawValue, "screen": screen.localizedName])
        if corner == previous {
            layout(animated: true)
        } else {
            settings.corner = corner // triggers animated layout
        }
    }

    // MARK: Text input

    func beginInput() {
        if state.visibilityMode == .standby {
            state.wake(trigger: .hotkey)
        }
        state.recordOrbInteraction()
        state.isInputActive = true
        state.inputText = ""
        panel.ignoresMouseEvents = false
        panel.makeKey()
    }

    func endInput() {
        state.isInputActive = false
        state.inputText = ""
        if panel.isKeyWindow { panel.resignKey() }
    }

    func windowDidResignKey(_ notification: Notification) {
        if state.isInputActive, state.inputText.trimmingCharacters(in: .whitespaces).isEmpty {
            state.isInputActive = false
        }
    }
}
