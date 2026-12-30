import Foundation

// MARK: - Layer 1: Background Task Pool & Slot Allocator

/// Color slot assigned to an active background task in the L1 outer ring.
/// Matches `DESKTOP_TASK_SLOT_COLORS` in `@hi0/protocol`.
public enum OrbTaskSlot: Int, CaseIterable, Comparable, Codable, Hashable, Sendable {
    case cyan = 0
    case blue = 1
    case lavender = 2

    public static func < (lhs: OrbTaskSlot, rhs: OrbTaskSlot) -> Bool {
        lhs.rawValue < rhs.rawValue
    }

    public var index: Int { rawValue }

    /// Exact hex color for this ring slot:
    /// - 0 -> `#4FD1D9` (Salt-Lake Cyan)
    /// - 1 -> `#58A0F8` (Nebula Blue)
    /// - 2 -> `#B084F8` (Lavender Purple)
    public var colorHex: String {
        switch self {
        case .cyan: return "#4FD1D9"
        case .blue: return "#58A0F8"
        case .lavender: return "#B084F8"
        }
    }
}

/// Lifecycle state of a background task tracked in the L1 pool.
public enum OrbTaskLifecycleStatus: String, CaseIterable, Codable, Hashable, Sendable {
    case running
    case waitingHuman = "waiting_human"
    case waitingQuestion = "waiting_question"
    case done
    case error
    case cancelled

    /// Active tasks retain their L1 color slot while running or awaiting human input/answers.
    public var isActive: Bool {
        switch self {
        case .running, .waitingHuman, .waitingQuestion:
            return true
        case .done, .error, .cancelled:
            return false
        }
    }
}

/// Snapshot of an allocated L1 task entry rendered on the orb's outer ring.
public struct OrbL1Task: Identifiable, Equatable, Codable, Hashable, Sendable {
    public let id: String
    public var slot: OrbTaskSlot
    public var status: OrbTaskLifecycleStatus

    public var colorHex: String { slot.colorHex }

    public init(id: String, slot: OrbTaskSlot, status: OrbTaskLifecycleStatus = .running) {
        self.id = id
        self.slot = slot
        self.status = status
    }
}

/// Deterministic allocator for up to 3 concurrent background task color slots.
public struct TaskSlotAllocator: Equatable, Codable, Sendable {
    public static let maxConcurrentTasks = 3

    private var entriesByTaskId: [String: OrbL1Task] = [:]

    public init() {}

    /// Active tasks sorted deterministically by slot index (`0`, `1`, `2`).
    public var activeTasks: [OrbL1Task] {
        entriesByTaskId.values.sorted { $0.slot < $1.slot }
    }

    public var activeCount: Int {
        entriesByTaskId.count
    }

    public var isFull: Bool {
        entriesByTaskId.count >= Self.maxConcurrentTasks
    }

    public var availableSlots: [OrbTaskSlot] {
        let used = Set(entriesByTaskId.values.map(\.slot))
        return OrbTaskSlot.allCases.filter { !used.contains($0) }
    }

    public func slot(for taskId: String) -> OrbTaskSlot? {
        entriesByTaskId[taskId]?.slot
    }

    public func task(for slot: OrbTaskSlot) -> OrbL1Task? {
        entriesByTaskId.values.first { $0.slot == slot }
    }

    /// Assigns the lowest available slot to `taskId` (or updates/preserves its existing slot).
    /// Returns `nil` when `status` is settled or when all 3 slots are already occupied by other tasks.
    @discardableResult
    public mutating func allocate(
        taskId: String,
        status: OrbTaskLifecycleStatus = .running,
        preferredSlot: OrbTaskSlot? = nil
    ) -> OrbTaskSlot? {
        let trimmed = taskId.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }

        guard status.isActive else {
            entriesByTaskId.removeValue(forKey: trimmed)
            return nil
        }

        if var existing = entriesByTaskId[trimmed] {
            existing.status = status
            entriesByTaskId[trimmed] = existing
            return existing.slot
        }

        let usedSlots = Set(entriesByTaskId.values.map(\.slot))
        let chosenSlot: OrbTaskSlot?
        if let preferredSlot, !usedSlots.contains(preferredSlot) {
            chosenSlot = preferredSlot
        } else {
            chosenSlot = OrbTaskSlot.allCases.first { !usedSlots.contains($0) }
        }

        guard let slot = chosenSlot else {
            return nil
        }

        entriesByTaskId[trimmed] = OrbL1Task(id: trimmed, slot: slot, status: status)
        return slot
    }

    /// Updates a task's status, preserving its slot for active states (`running`,
    /// `waiting_human`, `waiting_question`) and recycling its slot when settled
    /// (`done`, `error`, `cancelled`).
    @discardableResult
    public mutating func updateStatus(
        taskId: String,
        status: OrbTaskLifecycleStatus
    ) -> OrbTaskSlot? {
        let trimmed = taskId.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }

        if status.isActive {
            return allocate(taskId: trimmed, status: status)
        } else {
            entriesByTaskId.removeValue(forKey: trimmed)
            return nil
        }
    }

    /// Explicitly recycles the slot held by `taskId`, returning the freed slot if any.
    @discardableResult
    public mutating func release(taskId: String) -> OrbTaskSlot? {
        entriesByTaskId.removeValue(forKey: taskId)?.slot
    }

    /// Reconciles local slot assignments with an authoritative task list (e.g. Hub SSE snapshot),
    /// preserving existing task slots first and filling new active tasks into the lowest available slots.
    public mutating func sync(tasks: [(id: String, status: OrbTaskLifecycleStatus, preferredSlot: OrbTaskSlot?)]) {
        var next: [String: OrbL1Task] = [:]
        var usedSlots: Set<OrbTaskSlot> = []

        let activeInputs = tasks.filter { !$0.id.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && $0.status.isActive }

        // Pass 1: preserve existing assignments (or valid preferred slots).
        for item in activeInputs {
            let id = item.id.trimmingCharacters(in: .whitespacesAndNewlines)
            if let existing = entriesByTaskId[id], !usedSlots.contains(existing.slot) {
                next[id] = OrbL1Task(id: id, slot: existing.slot, status: item.status)
                usedSlots.insert(existing.slot)
            } else if let preferred = item.preferredSlot, !usedSlots.contains(preferred) {
                next[id] = OrbL1Task(id: id, slot: preferred, status: item.status)
                usedSlots.insert(preferred)
            }
        }

        // Pass 2: deterministically assign lowest available slot to remaining active tasks.
        for item in activeInputs {
            let id = item.id.trimmingCharacters(in: .whitespacesAndNewlines)
            guard next[id] == nil else { continue }
            guard let slot = OrbTaskSlot.allCases.first(where: { !usedSlots.contains($0) }) else {
                break
            }
            next[id] = OrbL1Task(id: id, slot: slot, status: item.status)
            usedSlots.insert(slot)
        }

        entriesByTaskId = next
    }

    public mutating func removeAll() {
        entriesByTaskId.removeAll()
    }
}

// MARK: - Layer 2: Live Interaction State

/// L2 eye/posture state governing live voice interaction and ambient presence.
public enum OrbL2State: String, CaseIterable, Codable, Hashable, Sendable {
    case listening
    case narrationGuard = "narration_guard"
    case speaking
    case idle
    case sleep

    /// Inactivity duration required in `.idle` before automatically transitioning to `.sleep`.
    public static let idleToSleepInterval: TimeInterval = 18.0

    /// Resolves the effective L2 state after accounting for the 18-second `idle -> sleep`
    /// inactivity rule. Other states (`listening`, `narrationGuard`, `speaking`, `sleep`)
    /// are unaffected by the idle sleep timer, and active hover keeps `.idle` awake.
    public func resolvingInactivity(
        inactivityDuration: TimeInterval,
        isHovered: Bool = false
    ) -> OrbL2State {
        guard self == .idle, !isHovered else { return self }
        return inactivityDuration >= Self.idleToSleepInterval ? .sleep : .idle
    }
}

/// High-level live duplex voice listening mode.
public enum OrbVoiceListeningMode: String, CaseIterable, Codable, Hashable, Sendable {
    case normal
    case narrationGuard = "narration_guard"
    case standby
}

// MARK: - Layer 3: Override State & Attention Arbitration

/// L3 highest-priority override governing `> <` chevron eyes and full ring tint.
public enum OrbL3Override: String, CaseIterable, Codable, Hashable, Sendable {
    case none
    case needsYou = "needs_you"
    case error

    public var colorHex: String? {
        switch self {
        case .none: return nil
        case .needsYou: return "#FBBF24"
        case .error: return "#F06A6A"
        }
    }
}

public enum OrbAttentionKind: String, CaseIterable, Codable, Hashable, Sendable {
    case needsYou = "needs_you"
    case error

    public var l3Override: OrbL3Override {
        switch self {
        case .needsYou: return .needsYou
        case .error: return .error
        }
    }
}

public struct OrbAttentionItem: Identifiable, Equatable, Codable, Hashable, Sendable {
    public let id: String
    public var kind: OrbAttentionKind
    public var taskId: String
    public var windowId: String?
    public var reason: String
    public var createdAt: TimeInterval

    public init(
        id: String? = nil,
        kind: OrbAttentionKind,
        taskId: String,
        windowId: String? = nil,
        reason: String,
        createdAt: TimeInterval = 0
    ) {
        self.id = id ?? "\(kind.rawValue):\(taskId):\(windowId ?? "")"
        self.kind = kind
        self.taskId = taskId
        self.windowId = windowId
        self.reason = reason
        self.createdAt = createdAt
    }
}

/// Arbitrates concurrent `needs_you` and `error` attention items.
/// Strictly prioritizes `.needsYou` (#FBBF24) over `.error` (#F06A6A) whenever any
/// `.needsYou` item is active, while retaining all `pendingItems` for menu inspection.
public struct OrbAttentionArbiter: Equatable, Codable, Sendable {
    public private(set) var pendingItems: [OrbAttentionItem] = []

    public init(pendingItems: [OrbAttentionItem] = []) {
        for item in pendingItems {
            upsert(item)
        }
    }

    public static func resolveOverride(for items: [OrbAttentionItem]) -> OrbL3Override {
        if items.contains(where: { $0.kind == .needsYou }) {
            return .needsYou
        }
        if items.contains(where: { $0.kind == .error }) {
            return .error
        }
        return .none
    }

    public var resolvedOverride: OrbL3Override {
        Self.resolveOverride(for: pendingItems)
    }

    public var primaryItem: OrbAttentionItem? {
        switch resolvedOverride {
        case .none:
            return nil
        case .needsYou:
            return pendingItems.first(where: { $0.kind == .needsYou })
        case .error:
            return pendingItems.first(where: { $0.kind == .error })
        }
    }

    public mutating func upsert(_ item: OrbAttentionItem) {
        if let idx = pendingItems.firstIndex(where: { $0.id == item.id }) {
            pendingItems[idx] = item
        } else {
            pendingItems.append(item)
        }
    }

    @discardableResult
    public mutating func resolve(id: String) -> OrbAttentionItem? {
        guard let idx = pendingItems.firstIndex(where: { $0.id == id }) else { return nil }
        return pendingItems.remove(at: idx)
    }

    public mutating func resolveAll(taskId: String, kind: OrbAttentionKind? = nil) {
        pendingItems.removeAll { item in
            item.taskId == taskId && (kind == nil || item.kind == kind)
        }
    }

    public mutating func replaceAll(with items: [OrbAttentionItem]) {
        pendingItems.removeAll(keepingCapacity: true)
        for item in items {
            upsert(item)
        }
    }

    public mutating func clear() {
        pendingItems.removeAll()
    }
}

// MARK: - Standby & Visibility Mode

/// Spatial visibility mode of the floating orb capsule.
public enum OrbVisibilityMode: String, CaseIterable, Codable, Hashable, Sendable {
    /// Standard corner-docked capsule (default working & idle mode).
    case docked
    /// Hidden 0px capsule footprint; menubar shows subtle standby indicator dot.
    case standby
    /// Temporary screen-center presentation, strictly reserved for onboarding or face-to-face voice mode.
    case centered

    public var isCapsuleVisible: Bool {
        self != .standby
    }

    public var showsMenuBarStandbyDot: Bool {
        self == .standby
    }
}

public enum OrbWakeTrigger: String, CaseIterable, Codable, Hashable, Sendable {
    case wakeWord = "wake_word"
    case hotkey
    case menuBar = "menu_bar"
    case explicitVoiceCommand = "explicit_voice_command"
}

public enum OrbCenteringReason: String, CaseIterable, Codable, Hashable, Sendable {
    case onboarding
    case faceToFaceVoice = "face_to_face_voice"
}

/// Immutable snapshot of all 3 orthogonal orb layers plus visibility state.
public struct OrbStateSnapshot: Equatable, Codable, Sendable {
    public var l1Tasks: [OrbL1Task]
    public var l2State: OrbL2State
    public var l3Override: OrbL3Override
    public var pendingAttentionItems: [OrbAttentionItem]
    public var primaryAttentionItem: OrbAttentionItem?
    public var visibilityMode: OrbVisibilityMode
    public var isCapsuleVisible: Bool
    public var showsMenuBarStandbyDot: Bool
    public var springEmergencePending: Bool
    public var isFocusedWindowPresented: Bool

    public init(
        l1Tasks: [OrbL1Task],
        l2State: OrbL2State,
        l3Override: OrbL3Override,
        pendingAttentionItems: [OrbAttentionItem],
        primaryAttentionItem: OrbAttentionItem?,
        visibilityMode: OrbVisibilityMode,
        isCapsuleVisible: Bool,
        showsMenuBarStandbyDot: Bool,
        springEmergencePending: Bool,
        isFocusedWindowPresented: Bool
    ) {
        self.l1Tasks = l1Tasks
        self.l2State = l2State
        self.l3Override = l3Override
        self.pendingAttentionItems = pendingAttentionItems
        self.primaryAttentionItem = primaryAttentionItem
        self.visibilityMode = visibilityMode
        self.isCapsuleVisible = isCapsuleVisible
        self.showsMenuBarStandbyDot = showsMenuBarStandbyDot
        self.springEmergencePending = springEmergencePending
        self.isFocusedWindowPresented = isFocusedWindowPresented
    }
}

/// Pure, deterministic state machine coordinating L1 task slots, L2 interaction state,
/// L3 attention override, and standby/docked/centered visibility transitions.
public struct OrbStateMachine: Equatable, Codable, Sendable {
    public var slotAllocator: TaskSlotAllocator
    public var rawL2State: OrbL2State
    public var attentionArbiter: OrbAttentionArbiter
    public private(set) var visibilityMode: OrbVisibilityMode
    public private(set) var springEmergencePending: Bool
    public private(set) var isFocusedWindowPresented: Bool
    public private(set) var centeringReason: OrbCenteringReason?
    public var isHovered: Bool
    public var lastInteractionAt: TimeInterval
    public var autoHideAfterIdleEnabled: Bool
    public var autoHideAfterIdleInterval: TimeInterval

    public init(
        slotAllocator: TaskSlotAllocator = TaskSlotAllocator(),
        l2State: OrbL2State = .idle,
        attentionArbiter: OrbAttentionArbiter = OrbAttentionArbiter(),
        visibilityMode: OrbVisibilityMode = .docked,
        isHovered: Bool = false,
        now: TimeInterval = 0,
        autoHideAfterIdleEnabled: Bool = false,
        autoHideAfterIdleInterval: TimeInterval = 15 * 60
    ) {
        self.slotAllocator = slotAllocator
        self.rawL2State = l2State
        self.attentionArbiter = attentionArbiter
        self.visibilityMode = visibilityMode
        self.springEmergencePending = false
        self.isFocusedWindowPresented = false
        self.centeringReason = nil
        self.isHovered = isHovered
        self.lastInteractionAt = now
        self.autoHideAfterIdleEnabled = autoHideAfterIdleEnabled
        self.autoHideAfterIdleInterval = max(OrbL2State.idleToSleepInterval, autoHideAfterIdleInterval)
    }

    /// Computes effective L2 state for `now`, applying the 18s `idle -> sleep` transition.
    public func effectiveL2State(at now: TimeInterval) -> OrbL2State {
        let elapsed = max(0, now - lastInteractionAt)
        return rawL2State.resolvingInactivity(inactivityDuration: elapsed, isHovered: isHovered)
    }

    /// Advances time-driven transitions (`idle -> sleep` at 18s, and optional idle auto-hide to standby).
    public mutating func tick(at now: TimeInterval) {
        let elapsed = max(0, now - lastInteractionAt)
        if rawL2State == .idle, !isHovered, elapsed >= OrbL2State.idleToSleepInterval {
            rawL2State = .sleep
        }
        if autoHideAfterIdleEnabled,
           visibilityMode == .docked,
           rawL2State == .sleep,
           slotAllocator.activeCount == 0,
           attentionArbiter.resolvedOverride == .none,
           !isHovered,
           elapsed >= autoHideAfterIdleInterval
        {
            enterStandby()
        }
    }

    public mutating func recordInteraction(at now: TimeInterval) {
        lastInteractionAt = now
        if rawL2State == .sleep && visibilityMode.isCapsuleVisible {
            rawL2State = .idle
        }
    }

    public mutating func setL2State(_ state: OrbL2State, at now: TimeInterval) {
        rawL2State = state
        if state != .sleep {
            lastInteractionAt = now
        }
    }

    public mutating func setVoiceListeningMode(_ mode: OrbVoiceListeningMode, at now: TimeInterval) {
        switch mode {
        case .standby:
            enterStandby()
        case .narrationGuard:
            if visibilityMode == .standby {
                wake(trigger: .explicitVoiceCommand, at: now)
            }
            rawL2State = .narrationGuard
            lastInteractionAt = now
        case .normal:
            if visibilityMode == .standby {
                wake(trigger: .explicitVoiceCommand, at: now)
            } else if rawL2State == .narrationGuard || rawL2State == .sleep {
                rawL2State = .listening
                lastInteractionAt = now
            }
        }
    }

    /// Enters standby mode: hides the capsule (`visibilityMode = .standby`) and pauses active posture.
    public mutating func enterStandby() {
        visibilityMode = .standby
        centeringReason = nil
        springEmergencePending = false
        rawL2State = .sleep
    }

    /// Wakes from standby (via wake word or shortcut) into corner-docked `.listening`
    /// with `springEmergencePending = true`, or activates listening if already visible.
    public mutating func wake(trigger _: OrbWakeTrigger, at now: TimeInterval) {
        let wasStandby = (visibilityMode == .standby)
        if wasStandby {
            visibilityMode = .docked
            centeringReason = nil
            springEmergencePending = true
        }
        rawL2State = .listening
        lastInteractionAt = now
    }

    public mutating func acknowledgeSpringEmergence() {
        springEmergencePending = false
    }

    /// Centers the orb ONLY for explicit onboarding or face-to-face voice mode.
    public mutating func enterCenteredMode(reason: OrbCenteringReason, at now: TimeInterval) {
        visibilityMode = .centered
        centeringReason = reason
        lastInteractionAt = now
    }

    public mutating func returnToDockedCorner() {
        if visibilityMode == .centered {
            visibilityMode = .docked
        }
        centeringReason = nil
    }

    /// Called when any Hi0 native window is opened (manually or via voice).
    /// Enforces the Orb Spatial Anchor Rule: keeps the orb anchored in its docked corner
    /// (exiting centered mode if active, never moving to center on window open).
    public mutating func handleWindowOpened() {
        isFocusedWindowPresented = true
        if visibilityMode == .centered {
            visibilityMode = .docked
            centeringReason = nil
        }
    }

    public mutating func handleAllWindowsClosed() {
        isFocusedWindowPresented = false
    }

    public func snapshot(at now: TimeInterval) -> OrbStateSnapshot {
        OrbStateSnapshot(
            l1Tasks: slotAllocator.activeTasks,
            l2State: effectiveL2State(at: now),
            l3Override: attentionArbiter.resolvedOverride,
            pendingAttentionItems: attentionArbiter.pendingItems,
            primaryAttentionItem: attentionArbiter.primaryItem,
            visibilityMode: visibilityMode,
            isCapsuleVisible: visibilityMode.isCapsuleVisible,
            showsMenuBarStandbyDot: visibilityMode.showsMenuBarStandbyDot,
            springEmergencePending: springEmergencePending,
            isFocusedWindowPresented: isFocusedWindowPresented
        )
    }
}

// MARK: - Local Offline Wake Word Matcher

/// Supported on-device wake word choices.
public enum WakeWordOption: String, CaseIterable, Codable, Hashable, Sendable {
    case hiZero
    case lingHao
    case zero

    public var phrase: String {
        switch self {
        case .hiZero: return "Hi Zero"
        case .lingHao: return "零号"
        case .zero: return "Zero"
        }
    }

    public var displayName: String { phrase }
}

public struct WakeWordMatch: Equatable, Codable, Sendable {
    public let option: WakeWordOption
    public let matchedPhrase: String
    public let normalizedTranscript: String
    public let isFinal: Bool
    public let timestamp: TimeInterval

    public init(
        option: WakeWordOption,
        matchedPhrase: String,
        normalizedTranscript: String,
        isFinal: Bool,
        timestamp: TimeInterval
    ) {
        self.option = option
        self.matchedPhrase = matchedPhrase
        self.normalizedTranscript = normalizedTranscript
        self.isFinal = isFinal
        self.timestamp = timestamp
    }
}

/// Offline wake-word transcript matcher with normalization and cooldown debounce (>= 1.5s)
/// so rapid repeated partial/final speech recognition callbacks do not double-trigger.
public struct WakeWordMatcher: Equatable, Sendable {
    public static let minimumCooldownInterval: TimeInterval = 1.5

    public var option: WakeWordOption
    public let cooldownInterval: TimeInterval
    public private(set) var lastTriggerAt: TimeInterval?

    public init(
        option: WakeWordOption = .hiZero,
        cooldownInterval: TimeInterval = minimumCooldownInterval
    ) {
        self.option = option
        self.cooldownInterval = max(Self.minimumCooldownInterval, cooldownInterval)
    }

    /// Normalizes a speech transcript by lowercasing and replacing punctuation/whitespace runs
    /// with single spaces.
    public static func normalize(_ transcript: String) -> String {
        var result = ""
        result.reserveCapacity(transcript.count)
        var lastWasSpace = true

        for scalar in transcript.lowercased().unicodeScalars {
            if CharacterSet.whitespacesAndNewlines.contains(scalar)
                || CharacterSet.punctuationCharacters.contains(scalar)
                || CharacterSet.symbols.contains(scalar)
            {
                if !lastWasSpace {
                    result.append(" ")
                    lastWasSpace = true
                }
            } else {
                result.unicodeScalars.append(scalar)
                lastWasSpace = false
            }
        }

        if result.hasSuffix(" ") {
            result.removeLast()
        }
        return result
    }

    /// Returns whether `transcript` contains `option` using normalized boundary matching.
    public static func matches(_ transcript: String, option: WakeWordOption) -> Bool {
        let normalized = normalize(transcript)
        guard !normalized.isEmpty else { return false }

        switch option {
        case .hiZero:
            return containsAsciiPhrase("hi zero", in: normalized)
        case .zero:
            return containsAsciiPhrase("zero", in: normalized)
        case .lingHao:
            let compactCjk = normalized.replacingOccurrences(of: " ", with: "")
            return compactCjk.contains("零号")
        }
    }

    /// Evaluates an incoming partial or final on-device transcript.
    /// Returns a `WakeWordMatch` only when matched and outside the cooldown window.
    public mutating func evaluate(
        transcript: String,
        isFinal: Bool = false,
        at timestamp: TimeInterval
    ) -> WakeWordMatch? {
        let normalized = Self.normalize(transcript)
        guard Self.matches(normalized, option: option) else {
            return nil
        }

        if let last = lastTriggerAt, timestamp >= last, (timestamp - last) < cooldownInterval {
            return nil
        }

        lastTriggerAt = timestamp
        return WakeWordMatch(
            option: option,
            matchedPhrase: option.phrase,
            normalizedTranscript: normalized,
            isFinal: isFinal,
            timestamp: timestamp
        )
    }

    public mutating func resetCooldown() {
        lastTriggerAt = nil
    }

    private static func containsAsciiPhrase(_ phrase: String, in normalized: String) -> Bool {
        var searchStart = normalized.startIndex
        while let range = normalized.range(of: phrase, range: searchStart..<normalized.endIndex) {
            let validLeading: Bool
            if range.lowerBound == normalized.startIndex {
                validLeading = true
            } else {
                let before = normalized[normalized.index(before: range.lowerBound)]
                validLeading = !before.isASCII || (!before.isLetter && !before.isNumber)
            }

            let validTrailing: Bool
            if range.upperBound == normalized.endIndex {
                validTrailing = true
            } else {
                let after = normalized[range.upperBound]
                validTrailing = !after.isASCII || (!after.isLetter && !after.isNumber)
            }

            if validLeading && validTrailing {
                return true
            }
            searchStart = range.upperBound
        }
        return false
    }
}
