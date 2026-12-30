import Foundation

/// Role of a Hi0 isolated window. Used for the title-bar identity
/// (`✦ <task> · <role>`) so several "browser" / "terminal" windows never
/// collide with each other or with the user's own apps.
public enum FusionWindowRole: Equatable, Hashable, Sendable {
    case browser
    case terminal
    case artifact
    case app(String)

    public var displayName: String {
        switch self {
        case .browser: return "浏览器"
        case .terminal: return "终端"
        case .artifact: return "作品"
        case let .app(name): return name
        }
    }
}

public enum FusionNaming {
    public static let badge = "✦"

    /// `✦ 东京机票调研 · 浏览器`, with ` 2`, ` 3`… appended when the same
    /// task already owns a window of the same role.
    public static func title(task: String, role: FusionWindowRole, existingTitles: [String] = []) -> String {
        let trimmed = task.trimmingCharacters(in: .whitespacesAndNewlines)
        let base = "\(badge) \(trimmed.isEmpty ? "未命名任务" : trimmed) · \(role.displayName)"
        guard existingTitles.contains(base) else { return base }
        var n = 2
        while existingTitles.contains("\(base) \(n)") {
            n += 1
        }
        return "\(base) \(n)"
    }

    /// Short task name derived from a free-form instruction.
    public static func taskName(fromInstruction instruction: String, maxLength: Int = 10) -> String {
        let cleaned = instruction
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .replacingOccurrences(of: "\n", with: " ")
        let prefixes = ["帮我", "请", "去", "给我", "麻烦"]
        var name = cleaned
        for prefix in prefixes where name.hasPrefix(prefix) {
            name = String(name.dropFirst(prefix.count))
        }
        name = name.trimmingCharacters(in: .whitespaces)
        if name.isEmpty { return "新任务" }
        if name.count <= maxLength { return name }
        return String(name.prefix(maxLength)) + "…"
    }
}

/// When a background task finishes, how loudly to deliver the result.
public enum DeliveryPolicy: String, CaseIterable, Codable, Sendable {
    /// Light chip on the capsule; user opens it when ready.
    case quietChip
    /// Immediately order the artifact window front (without stealing focus).
    case popWindow
    /// Wait until the user pauses typing/pointing, then show the chip.
    case smart

    public var displayName: String {
        switch self {
        case .quietChip: return "轻提示，等我点开"
        case .popWindow: return "直接弹出原生窗（不抢焦点）"
        case .smart: return "智能：等我停手再提示"
        }
    }
}

public enum DeliveryAction: Equatable, Sendable {
    case showChip
    case presentWindow
    /// Re-evaluate after the given number of seconds.
    case deferFor(TimeInterval)
}

public enum DeliveryDecider {
    /// Seconds of host input inactivity treated as "the user paused".
    public static let idleThreshold: TimeInterval = 2.5
    /// Never defer longer than this in total.
    public static let maxDeferral: TimeInterval = 45

    public static func decide(policy: DeliveryPolicy, secondsSinceLastHostInput: TimeInterval, deferredSoFar: TimeInterval) -> DeliveryAction {
        switch policy {
        case .quietChip:
            return .showChip
        case .popWindow:
            return .presentWindow
        case .smart:
            if secondsSinceLastHostInput >= idleThreshold || deferredSoFar >= maxDeferral {
                return .showChip
            }
            return .deferFor(max(0.5, idleThreshold - secondsSinceLastHostInput))
        }
    }
}

/// Minimal human/agent arbitration for Hi0 windows, mirroring the hub's
/// `InputArbiter` semantics: any human input inside a window the agent is
/// driving makes the agent yield immediately; only an explicit hand-back
/// resumes it. Tracked per window because several background tasks may be
/// driving different windows at once.
public struct WindowArbiter: Equatable, Sendable {
    public private(set) var driving: Set<String> = []
    public private(set) var yielded: Set<String> = []

    public init() {}

    public func isAgentDriving(windowId: String) -> Bool {
        driving.contains(windowId)
    }

    public func isYielded(windowId: String) -> Bool {
        yielded.contains(windowId)
    }

    /// Agent asks to drive `windowId`. Refused while the human holds it.
    @discardableResult
    public mutating func agentBegin(windowId: String) -> Bool {
        if yielded.contains(windowId) { return false }
        driving.insert(windowId)
        return true
    }

    public mutating func agentEnd(windowId: String) {
        driving.remove(windowId)
    }

    /// Human input arrived in `windowId`. Returns true if the agent yielded.
    @discardableResult
    public mutating func humanInput(windowId: String) -> Bool {
        guard driving.remove(windowId) != nil else { return false }
        yielded.insert(windowId)
        return true
    }

    /// Human hands control back; agent may resume.
    public mutating func handBack(windowId: String) {
        if yielded.remove(windowId) != nil { driving.insert(windowId) }
    }

    /// Drop all state for a destroyed window.
    public mutating func forget(windowId: String) {
        driving.remove(windowId)
        yielded.remove(windowId)
    }
}

/// Smooth, critically damped follower used for the agent cursor so motion
/// is identical at every display scale.
public struct CursorFollower: Equatable, Sendable {
    public var position: CGPointValue
    public var velocity: CGPointValue = .zero
    public var target: CGPointValue
    /// Approximate settle time in seconds.
    public var smoothTime: Double

    public init(position: CGPointValue, smoothTime: Double = 0.22) {
        self.position = position
        target = position
        self.smoothTime = smoothTime
    }

    public var isSettled: Bool {
        abs(position.x - target.x) < 0.5 && abs(position.y - target.y) < 0.5 && abs(velocity.x) < 5 && abs(velocity.y) < 5
    }

    /// Unity-style SmoothDamp step.
    public mutating func step(dt: Double) {
        let omega = 2.0 / max(0.0001, smoothTime)
        let x = omega * dt
        let exp = 1.0 / (1.0 + x + 0.48 * x * x + 0.235 * x * x * x)
        func axis(_ cur: Double, _ tgt: Double, _ vel: inout Double) -> Double {
            let change = cur - tgt
            let temp = (vel + omega * change) * dt
            vel = (vel - omega * temp) * exp
            return tgt + (change + temp) * exp
        }
        var vx = velocity.x
        var vy = velocity.y
        position = CGPointValue(x: axis(position.x, target.x, &vx), y: axis(position.y, target.y, &vy))
        velocity = CGPointValue(x: vx, y: vy)
    }
}

/// Plain Sendable point (avoids CoreGraphics in pure-logic call sites).
public struct CGPointValue: Equatable, Sendable {
    public var x: Double
    public var y: Double
    public static let zero = CGPointValue(x: 0, y: 0)
    public init(x: Double, y: Double) {
        self.x = x
        self.y = y
    }
}
