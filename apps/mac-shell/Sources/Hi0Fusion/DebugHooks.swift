import AppKit
import FusionCore

/// Opt-in (`--debug-hooks`) remote control for scripted screenshots and
/// field-test automation:
///
///     xcrun swift -e '...'  # or any tool posting the distributed notification
///     name:   app.hi0.fusion.debug
///     object: "<command>[:<arg>]"
///
/// Commands: present-active, park-active, corner:<topLeft|…>,
/// hotzones:<on|off>, demo:<flight|debug|report>, yield, handback,
/// contrast, framing:<fit|fillFollow|zoomFollow>, orb:<preset>,
/// surface:<obsidian|cloud|auto>, input, standby, wake, narration_guard,
/// normal, l1:<0|1|2|3>, l3:<none|needs_you|error|both>.
@MainActor
enum DebugHooks {
    static let notification = Notification.Name("app.hi0.fusion.debug")

    static func install(_ app: AppController) {
        guard ProcessInfo.processInfo.arguments.contains("--debug-hooks") else { return }
        DistributedNotificationCenter.default().addObserver(forName: notification, object: nil, queue: .main) { [weak app] note in
            guard let raw = note.object as? String else { return }
            MainActor.assumeIsolated { app?.handleDebugCommand(raw) }
        }
    }
}

extension AppController {
    func handleDebugCommand(_ raw: String) {
        let parts = raw.split(separator: ":", maxSplits: 1).map(String.init)
        let cmd = parts.first ?? ""
        let arg = parts.count > 1 ? parts[1] : ""
        LabLog.record("debug_command", ["cmd": raw])
        switch cmd {
        case "present-active":
            if let id = feed.windowId { presentWindow(id) }
        case "park-active":
            if let id = feed.windowId ?? windowManager.allWindows.last(where: \.isPresented)?.fusionId { windowManager.park(id) }
        case "corner":
            if let c = Corner(rawValue: arg) { settings.corner = c }
        case "hotzones":
            setHotZoneOverlay(arg != "off")
        case "demo":
            runDemo(arg)
        case "yield":
            if let w = windowManager.allWindows.last(where: { windowManager.arbiter.isAgentDriving(windowId: $0.fusionId) && $0.isPresented }), windowManager.arbiter.humanInput(windowId: w.fusionId) {
                windowManager.onHumanYield?(w)
            }
        case "handback":
            if let t = state.tasks.first(where: { $0.status == .yielded }) { handBack(task: t.id) }
        case "contrast":
            openContrastBackdrops()
        case "framing":
            if let f = ViewportFraming(rawValue: arg) { settings.viewportFraming = f }
        case "orb":
            if let p = OrbPreset(rawValue: arg) { settings.orbPreset = p }
        case "surface":
            if let s = CapsuleSurface(rawValue: arg) { settings.capsuleSurface = s }
        case "input":
            beginCapsuleInput()
        case "standby":
            enterStandby()
        case "wake":
            wakeFromStandby(trigger: .hotkey)
        case "narration_guard":
            if state.visibilityMode == .standby {
                wakeFromStandby(trigger: .explicitVoiceCommand)
            }
            setVoiceListeningMode(.narrationGuard)
        case "normal":
            setVoiceListeningMode(.normal)
        case "l1":
            let count = max(0, min(3, Int(arg) ?? 0))
            let items: [(id: String, status: OrbTaskLifecycleStatus, preferredSlot: OrbTaskSlot?)] = (0 ..< count).map { idx in
                (id: "debug-l1-\(idx)", status: .running, preferredSlot: OrbTaskSlot(rawValue: idx))
            }
            state.syncL1Tasks(items)
        case "l3":
            switch arg {
            case "needs_you":
                state.replaceAttention(with: [
                    OrbAttentionItem(
                        id: "debug-ny",
                        kind: .needsYou,
                        taskId: "debug-task-ny",
                        windowId: feed.windowId,
                        reason: "调试确认：需要你接管或交还控制权",
                        createdAt: AppState.now()
                    ),
                ])
            case "error":
                state.replaceAttention(with: [
                    OrbAttentionItem(
                        id: "debug-err",
                        kind: .error,
                        taskId: "debug-task-err",
                        windowId: feed.windowId,
                        reason: "调试异常：隔离任务执行报错",
                        createdAt: AppState.now()
                    ),
                ])
            case "both":
                let now = AppState.now()
                state.replaceAttention(with: [
                    OrbAttentionItem(
                        id: "debug-err",
                        kind: .error,
                        taskId: "debug-task-err",
                        windowId: feed.windowId,
                        reason: "调试异常：隔离任务执行报错",
                        createdAt: now
                    ),
                    OrbAttentionItem(
                        id: "debug-ny",
                        kind: .needsYou,
                        taskId: "debug-task-ny",
                        windowId: feed.windowId,
                        reason: "调试确认：需要你接管或交还控制权",
                        createdAt: now + 0.1
                    ),
                ])
                state.isAttentionExpanded = true
            case "none", "":
                state.clearAttention()
            default:
                break
            }
        default:
            break
        }
    }
}
