import AppKit
import Combine
import FusionCore

enum TaskStatus: Equatable {
    case running
    case yielded
    case done
    case failed(String)
    case cancelled

    var isActive: Bool { self == .running || self == .yielded }

    var displayName: String {
        switch self {
        case .running: return "进行中"
        case .yielded: return "已礼让 · 等你交还"
        case .done: return "已完成"
        case let .failed(msg): return "失败：\(msg)"
        case .cancelled: return "已结束"
        }
    }
}

struct TaskItem: Identifiable, Equatable {
    let id: String
    var title: String
    var instruction: String
    var status: TaskStatus = .running
    var orbMood: ZeroOrbMood = .thinking
    var progress: Double = 0
    var caption: String = "准备隔离车间…"
    var windowIds: [String] = []
    /// Window the agent is currently driving (shown in the live viewport).
    var activeWindowId: String?
    var artifactWindowId: String?
    var artifactTitle: String?
    let startedAt = Date()
}

struct DeliveryChip: Identifiable, Equatable {
    let id = UUID().uuidString
    let taskId: String
    let title: String
    let windowId: String?
}

enum CapsuleMode: Equatable {
    case idle
    case working
    case input
    case dropTarget
}

struct OrbGlanceTarget: Equatable {
    let dx: CGFloat
    let dyDown: CGFloat
    let duration: TimeInterval
    let sequence: Int
}

/// Observable state behind the capsule, 3-layer orb state machine, and L3 attention stack.
@MainActor
final class AppState: ObservableObject {
    @Published var tasks: [TaskItem] = [] {
        didSet {
            if tasks != oldValue {
                syncLocalTasksToOrb(previousTasks: oldValue)
            }
        }
    }
    @Published var focusedTaskId: String?
    @Published var chips: [DeliveryChip] = []
    @Published var isInputActive = false
    @Published var inputText = ""
    @Published var isHovering = false {
        didSet {
            if orbMachine.isHovered != isHovering {
                orbMachine.isHovered = isHovering
                if isHovering {
                    orbMachine.recordInteraction(at: Self.now())
                }
                refreshOrbSnapshot()
            }
        }
    }
    @Published var isSystemDragActive = false
    @Published var isDropHovering = false
    @Published var viewportCollapsed = false
    /// Mirrors whether the focused window is presented on screen (auto-collapse).
    @Published var focusedWindowPresented = false
    @Published var isDragging = false

    // MARK: - 3-Layer Orthogonal Orb State Machine

    @Published var orbMachine: OrbStateMachine
    @Published private(set) var orbSnapshot: OrbStateSnapshot
    @Published var voiceListeningMode: OrbVoiceListeningMode = .normal
    @Published var voiceLevel: Double = 0
    @Published var isVoiceSessionActive: Bool = false
    @Published var isVoiceConnecting: Bool = false
    @Published var voiceCaption: String = ""
    @Published var voiceErrorMessage: String?
    @Published var orbGlanceTarget: OrbGlanceTarget?
    @Published var wakeWordStatus: String = "未启用本地唤醒"
    @Published var isAttentionExpanded: Bool = false

    private var glanceSeq = 0

    init() {
        let now = Self.now()
        let initialMachine = OrbStateMachine(l2State: .idle, visibilityMode: .docked, now: now)
        self.orbMachine = initialMachine
        self.orbSnapshot = initialMachine.snapshot(at: now)
    }

    var l1Tasks: [OrbL1Task] { orbSnapshot.l1Tasks }
    var l2State: OrbL2State { orbSnapshot.l2State }
    var l3Override: OrbL3Override { orbSnapshot.l3Override }
    var attentionPendingItems: [OrbAttentionItem] { orbSnapshot.pendingAttentionItems }
    var visibilityMode: OrbVisibilityMode { orbSnapshot.visibilityMode }

    var activeTasks: [TaskItem] { tasks.filter { $0.status.isActive } }

    var focusedTask: TaskItem? {
        if let id = focusedTaskId, let t = tasks.first(where: { $0.id == id }), t.status.isActive { return t }
        return activeTasks.last
    }

    var mode: CapsuleMode {
        if isSystemDragActive || isDropHovering { return .dropTarget }
        if isInputActive { return .input }
        if focusedTask != nil { return .working }
        return .idle
    }

    func update(_ id: String, _ mutate: (inout TaskItem) -> Void) {
        guard let idx = tasks.firstIndex(where: { $0.id == id }) else { return }
        mutate(&tasks[idx])
    }

    func task(_ id: String) -> TaskItem? { tasks.first { $0.id == id } }

    // MARK: - Orb State Mutations

    nonisolated static func now() -> TimeInterval {
        ProcessInfo.processInfo.systemUptime
    }

    func refreshOrbSnapshot(at timestamp: TimeInterval = AppState.now()) {
        orbSnapshot = orbMachine.snapshot(at: timestamp)
        if orbSnapshot.pendingAttentionItems.isEmpty {
            isAttentionExpanded = false
        }
    }

    func tickOrb(at timestamp: TimeInterval = AppState.now()) {
        let before = orbSnapshot
        orbMachine.tick(at: timestamp)
        let after = orbMachine.snapshot(at: timestamp)
        if after != before {
            orbSnapshot = after
            if after.visibilityMode == .standby {
                voiceListeningMode = .standby
            }
        }
    }

    func recordOrbInteraction(at timestamp: TimeInterval = AppState.now()) {
        orbMachine.recordInteraction(at: timestamp)
        refreshOrbSnapshot(at: timestamp)
    }

    func syncAutoHideSettings(enabled: Bool, minutes: Int) {
        orbMachine.autoHideAfterIdleEnabled = enabled
        orbMachine.autoHideAfterIdleInterval = max(OrbL2State.idleToSleepInterval, TimeInterval(max(1, minutes) * 60))
        refreshOrbSnapshot()
    }

    func setL2State(_ state: OrbL2State, at timestamp: TimeInterval = AppState.now()) {
        orbMachine.setL2State(state, at: timestamp)
        refreshOrbSnapshot(at: timestamp)
    }

    func setVoiceListeningMode(_ mode: OrbVoiceListeningMode, at timestamp: TimeInterval = AppState.now()) {
        voiceListeningMode = mode
        orbMachine.setVoiceListeningMode(mode, at: timestamp)
        refreshOrbSnapshot(at: timestamp)
    }

    func enterStandby() {
        voiceListeningMode = .standby
        isVoiceSessionActive = false
        isVoiceConnecting = false
        voiceCaption = ""
        voiceErrorMessage = nil
        isInputActive = false
        inputText = ""
        orbMachine.enterStandby()
        refreshOrbSnapshot()
    }

    func wake(trigger: OrbWakeTrigger, at timestamp: TimeInterval = AppState.now()) {
        if voiceListeningMode == .standby {
            voiceListeningMode = .normal
        }
        orbMachine.wake(trigger: trigger, at: timestamp)
        refreshOrbSnapshot(at: timestamp)
    }

    func acknowledgeSpringEmergence() {
        guard orbMachine.springEmergencePending else { return }
        orbMachine.acknowledgeSpringEmergence()
        refreshOrbSnapshot()
    }

    func enterCenteredMode(reason: OrbCenteringReason, at timestamp: TimeInterval = AppState.now()) {
        orbMachine.enterCenteredMode(reason: reason, at: timestamp)
        refreshOrbSnapshot(at: timestamp)
    }

    func returnToDockedCorner() {
        orbMachine.returnToDockedCorner()
        refreshOrbSnapshot()
    }

    func handleWindowOpened() {
        orbMachine.handleWindowOpened()
        refreshOrbSnapshot()
    }

    func handleAllWindowsClosed() {
        orbMachine.handleAllWindowsClosed()
        refreshOrbSnapshot()
    }

    func requestGlance(dx: CGFloat, dyDown: CGFloat, duration: TimeInterval = 0.9) {
        glanceSeq &+= 1
        orbGlanceTarget = OrbGlanceTarget(dx: dx, dyDown: dyDown, duration: duration, sequence: glanceSeq)
    }

    // MARK: - L1 & L3 Helpers (local + Hub SSE)

    func upsertAttention(_ item: OrbAttentionItem) {
        orbMachine.attentionArbiter.upsert(item)
        refreshOrbSnapshot()
    }

    func resolveAttention(id: String) {
        orbMachine.attentionArbiter.resolve(id: id)
        refreshOrbSnapshot()
    }

    func resolveAttention(taskId: String, kind: OrbAttentionKind? = nil) {
        orbMachine.attentionArbiter.resolveAll(taskId: taskId, kind: kind)
        refreshOrbSnapshot()
    }

    func replaceAttention(with items: [OrbAttentionItem]) {
        orbMachine.attentionArbiter.replaceAll(with: items)
        refreshOrbSnapshot()
    }

    func clearAttention() {
        orbMachine.attentionArbiter.clear()
        refreshOrbSnapshot()
    }

    func syncL1Tasks(_ items: [(id: String, status: OrbTaskLifecycleStatus, preferredSlot: OrbTaskSlot?)]) {
        orbMachine.slotAllocator.sync(tasks: items)
        refreshOrbSnapshot()
    }

    private func syncLocalTasksToOrb(previousTasks: [TaskItem]) {
        let now = Self.now()
        let prevById = Dictionary(uniqueKeysWithValues: previousTasks.map { ($0.id, $0) })

        for task in tasks {
            let lifecycle: OrbTaskLifecycleStatus
            switch task.status {
            case .running:
                lifecycle = .running
                orbMachine.attentionArbiter.resolveAll(taskId: task.id)
            case .yielded:
                lifecycle = .waitingHuman
                orbMachine.attentionArbiter.upsert(OrbAttentionItem(
                    id: "needs_you:\(task.id):\(task.activeWindowId ?? "")",
                    kind: .needsYou,
                    taskId: task.id,
                    windowId: task.activeWindowId,
                    reason: "你正在操作「\(task.title)」，点击交还后继续",
                    createdAt: now
                ))
            case .done, .cancelled:
                lifecycle = task.status == .done ? .done : .cancelled
                orbMachine.attentionArbiter.resolveAll(taskId: task.id, kind: .needsYou)
            case let .failed(msg):
                lifecycle = .error
                orbMachine.attentionArbiter.resolveAll(taskId: task.id, kind: .needsYou)
                if prevById[task.id]?.status != task.status {
                    orbMachine.attentionArbiter.upsert(OrbAttentionItem(
                        id: "error:\(task.id)",
                        kind: .error,
                        taskId: task.id,
                        windowId: task.activeWindowId,
                        reason: "\(task.title)：\(msg)",
                        createdAt: now
                    ))
                }
            }
            orbMachine.slotAllocator.updateStatus(taskId: task.id, status: lifecycle)
        }

        // Remove local tasks that were deleted from `tasks`.
        let currentIds = Set(tasks.map(\.id))
        for prev in previousTasks where !currentIds.contains(prev.id) {
            orbMachine.slotAllocator.release(taskId: prev.id)
            orbMachine.attentionArbiter.resolveAll(taskId: prev.id)
        }

        refreshOrbSnapshot(at: now)
    }
}

/// High-frequency feed for the live viewport (snapshot frames + agent cursor),
/// split out so 30 Hz cursor updates only re-render the viewport.
@MainActor
final class ViewportFeed: ObservableObject {
    @Published var image: NSImage?
    @Published var windowTitle: String = ""
    @Published var windowId: String?
    /// Cursor in normalized (0…1) content coordinates, origin top-left.
    @Published var cursor: CGPoint?
    @Published var trail: [CGPoint] = []
    /// Target DOM element highlight rect in normalized (0…1) content coordinates.
    @Published var targetRect: CGRect?
    @Published var cursorSummary: String = ""
    @Published var clickPulse: Int = 0
    @Published var yielded = false
}
