import Foundation

/// Sliding-window crash loop guard for `WKWebView` content process terminations:
/// allows up to 3 automatic reloads within 30 seconds before surfacing the startup error page.
public struct WebViewCrashTracker: Sendable {
    public static let crashWindowSeconds: TimeInterval = 30.0
    public static let maxCrashReloads = 3

    private var recentCrashes: [TimeInterval] = []

    public init() {}

    public mutating func reset() {
        recentCrashes.removeAll()
    }

    public mutating func recordAndShouldReload(
        now: TimeInterval = ProcessInfo.processInfo.systemUptime
    ) -> Bool {
        recentCrashes.removeAll { max(0, now - $0) > Self.crashWindowSeconds }
        recentCrashes.append(now)
        return recentCrashes.count <= Self.maxCrashReloads
    }
}

public enum HubLivenessDecision: Equatable, Sendable {
    case healthy(shouldResetRestartAttempts: Bool)
    case probeFailed(consecutiveFailures: Int)
    case hung
}

/// Tracks post-startup `/api/status` liveness probes for a single shell-owned Hub process.
/// Resets `hubRestartAttempts` only after 60 seconds of sustained healthy probes, and marks
/// the Hub as hung after 3 consecutive failed probes.
public struct HubLivenessTracker: Sendable {
    public static let probeIntervalSeconds: TimeInterval = 10.0
    public static let probeTimeoutSeconds: TimeInterval = 2.0
    public static let failureThreshold = 3
    public static let healthyResetDurationSeconds: TimeInterval = 60.0

    private var healthySince: TimeInterval?
    private var restartAttemptsReset = false
    private var consecutiveFailures = 0
    private let failureThreshold: Int
    private let healthyResetDurationSeconds: TimeInterval

    public init(
        failureThreshold: Int = HubLivenessTracker.failureThreshold,
        healthyResetDurationSeconds: TimeInterval = HubLivenessTracker.healthyResetDurationSeconds
    ) {
        self.failureThreshold = failureThreshold
        self.healthyResetDurationSeconds = healthyResetDurationSeconds
    }

    public mutating func markReady(now: TimeInterval = ProcessInfo.processInfo.systemUptime) {
        if healthySince == nil {
            healthySince = now
        }
    }

    public mutating func recordProbe(
        healthy: Bool,
        now: TimeInterval = ProcessInfo.processInfo.systemUptime
    ) -> HubLivenessDecision {
        if healthy {
            consecutiveFailures = 0
            let start = healthySince ?? now
            if healthySince == nil {
                healthySince = start
            }
            let elapsed = max(0, now - start)
            let shouldReset = !restartAttemptsReset && elapsed >= healthyResetDurationSeconds
            if shouldReset {
                restartAttemptsReset = true
            }
            return .healthy(shouldResetRestartAttempts: shouldReset)
        }

        healthySince = nil
        consecutiveFailures += 1
        if consecutiveFailures >= failureThreshold {
            return .hung
        }
        return .probeFailed(consecutiveFailures: consecutiveFailures)
    }
}
