import AppKit
import FusionCore

/// Owns every Hi0 fused window and the Dock / activation-policy story:
/// phase 1 of the doc — all Hi0 windows live under the single Hi0 Dock icon
/// (with a running-task badge) and never impersonate host apps.
@MainActor
final class WindowManager: NSObject, NSWindowDelegate {
    private(set) var windows: [String: FusionWindow] = [:]
    private var order: [String] = []
    var arbiter = WindowArbiter()
    private var inputMonitor: Any?
    private weak var settings: AppSettings?

    /// Human input landed in a window the agent was driving.
    var onHumanYield: ((FusionWindow) -> Void)?
    var onPresentationChanged: (() -> Void)?

    init(settings: AppSettings) {
        self.settings = settings
        super.init()
        // Local monitor only sees events delivered to *our* windows — no
        // accessibility or input-monitoring permission involved.
        inputMonitor = NSEvent.addLocalMonitorForEvents(matching: [.leftMouseDown, .rightMouseDown, .otherMouseDown, .keyDown, .scrollWheel]) { [weak self] event in
            if let self, let w = event.window as? FusionWindow, w.isPresented {
                if self.arbiter.humanInput(windowId: w.fusionId) {
                    LabLog.record("human_yield", ["window": w.title, "trigger": "\(event.type.rawValue)"])
                    self.onHumanYield?(w)
                }
            }
            return event
        }
    }

    var allWindows: [FusionWindow] { order.compactMap { windows[$0] } }

    func window(_ id: String?) -> FusionWindow? { id.flatMap { windows[$0] } }

    func create(task: TaskItem, role: FusionWindowRole, size: CGSize = CGSize(width: 980, height: 660), titleOverride: String? = nil) -> FusionWindow {
        let id = UUID().uuidString
        let cleanOverride = titleOverride?.trimmingCharacters(in: .whitespacesAndNewlines)
        let titleBase = (cleanOverride?.isEmpty == false) ? cleanOverride! : task.title
        let title = FusionNaming.title(task: titleBase, role: role, existingTitles: allWindows.map(\.title))
        let w = FusionWindow(id: id, title: title, role: role, taskId: task.id, size: size)
        w.delegate = self
        w.cursor.cursorSize = CGFloat(settings?.nativeCursorSize ?? 20)
        w.cursor.showTrail = settings?.showCursorTrail ?? true
        windows[id] = w
        order.append(id)
        return w
    }

    func present(_ id: String, near anchor: NSRect?, activate: Bool) {
        guard let w = windows[id] else { return }
        setPolicyRegularIfNeeded()
        w.present(near: anchor, activate: activate)
        LabLog.record("window_present", ["title": w.title, "activate": activate])
        onPresentationChanged?()
    }

    func park(_ id: String) {
        guard let w = windows[id] else { return }
        w.park()
        refreshPolicy()
        onPresentationChanged?()
    }

    func destroy(_ id: String) {
        guard let w = windows.removeValue(forKey: id) else { return }
        arbiter.forget(windowId: id)
        order.removeAll { $0 == id }
        w.delegate = nil
        w.close()
        refreshPolicy()
        onPresentationChanged?()
    }

    func applyCursorSettings() {
        for w in windows.values {
            w.cursor.cursorSize = CGFloat(settings?.nativeCursorSize ?? 20)
            w.cursor.showTrail = settings?.showCursorTrail ?? true
        }
    }

    func setDockBadge(runningTasks: Int) {
        NSApp.dockTile.badgeLabel = runningTasks > 0 ? "\(runningTasks)" : nil
    }

    // MARK: Activation policy

    /// Dock icon + ⌘-Tab presence only while at least one Hi0 window is on
    /// the desktop; otherwise Hi0 is just the capsule.
    private func setPolicyRegularIfNeeded() {
        if NSApp.activationPolicy() != .regular {
            NSApp.setActivationPolicy(.regular)
        }
    }

    func refreshPolicy() {
        let anyPresented = windows.values.contains { $0.isPresented }
        let desired: NSApplication.ActivationPolicy = anyPresented ? .regular : .accessory
        if NSApp.activationPolicy() != desired {
            NSApp.setActivationPolicy(desired)
        }
    }

    // MARK: NSWindowDelegate

    /// Closing a Hi0 window parks it (task keeps running in the background);
    /// ending the task is an explicit action in the panel.
    func windowShouldClose(_ sender: NSWindow) -> Bool {
        guard let w = sender as? FusionWindow else { return true }
        LabLog.record("window_close_to_background", ["title": w.title])
        park(w.fusionId)
        return false
    }

    func windowDidChangeOcclusionState(_ notification: Notification) {
        onPresentationChanged?()
    }

    func windowDidMiniaturize(_ notification: Notification) {
        onPresentationChanged?()
    }

    func windowDidDeminiaturize(_ notification: Notification) {
        onPresentationChanged?()
    }
}
