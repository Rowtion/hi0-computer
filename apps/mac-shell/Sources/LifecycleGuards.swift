import Foundation

/// Sliding-window crash loop guard for `WKWebView` content process terminations:
/// allows up to 3 automatic reloads within 30 seconds before surfacing the startup error page.
struct WebViewCrashTracker {
    static let crashWindowSeconds: TimeInterval = 30.0
    static let maxCrashReloads = 3

    private var recentCrashes: [TimeInterval] = []

    mutating func reset() {
        recentCrashes.removeAll()
    }

    mutating func recordAndShouldReload(
        now: TimeInterval = ProcessInfo.processInfo.systemUptime
    ) -> Bool {
        recentCrashes.removeAll { max(0, now - $0) > Self.crashWindowSeconds }
        recentCrashes.append(now)
        return recentCrashes.count <= Self.maxCrashReloads
    }
}

enum HubLivenessDecision: Equatable {
    case healthy(shouldResetRestartAttempts: Bool)
    case probeFailed(consecutiveFailures: Int)
    case hung
}

/// Tracks post-startup `/api/status` liveness probes for a single shell-owned Hub process.
/// Resets `hubRestartAttempts` only after 60 seconds of sustained healthy probes, and marks
/// the Hub as hung after 3 consecutive failed probes.
struct HubLivenessTracker {
    static let probeIntervalSeconds: TimeInterval = 10.0
    static let probeTimeoutSeconds: TimeInterval = 2.0
    static let failureThreshold = 3
    static let healthyResetDurationSeconds: TimeInterval = 60.0

    private var healthySince: TimeInterval?
    private var restartAttemptsReset = false
    private var consecutiveFailures = 0
    private let failureThreshold: Int
    private let healthyResetDurationSeconds: TimeInterval

    init(
        failureThreshold: Int = HubLivenessTracker.failureThreshold,
        healthyResetDurationSeconds: TimeInterval = HubLivenessTracker.healthyResetDurationSeconds
    ) {
        self.failureThreshold = failureThreshold
        self.healthyResetDurationSeconds = healthyResetDurationSeconds
    }

    mutating func markReady(now: TimeInterval = ProcessInfo.processInfo.systemUptime) {
        if healthySince == nil {
            healthySince = now
        }
    }

    mutating func recordProbe(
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

/// Tracks whether the main `WKWebView` should remain hidden until the first navigation
/// commits or finishes (or a bounded failsafe timeout elapses) so the theme-matched
/// native container background displays without an opaque white flash.
struct WebViewRevealGuard: Equatable {
    static let failsafeTimeoutSeconds: TimeInterval = 1.5

    private(set) var isWebViewHidden: Bool = true
    private(set) var hasCommittedInitialFrame: Bool = false

    /// Returns `true` when the caller should arm the reveal failsafe timer.
    var shouldArmFailsafe: Bool {
        isWebViewHidden
    }

    /// Marks the WebView as revealed after `didCommit`.
    /// Returns `true` if visibility transitioned from hidden to visible.
    @discardableResult
    mutating func markNavigationCommitted() -> Bool {
        hasCommittedInitialFrame = true
        guard isWebViewHidden else { return false }
        isWebViewHidden = false
        return true
    }

    /// Marks the WebView as revealed after `didFinish`.
    /// Returns `true` if visibility transitioned from hidden to visible.
    @discardableResult
    mutating func markNavigationFinished() -> Bool {
        hasCommittedInitialFrame = true
        guard isWebViewHidden else { return false }
        isWebViewHidden = false
        return true
    }

    /// Marks the WebView as revealed when the bounded failsafe timer fires.
    /// Returns `true` if visibility transitioned from hidden to visible.
    @discardableResult
    mutating func markFailsafeTriggered() -> Bool {
        guard isWebViewHidden else { return false }
        isWebViewHidden = false
        return true
    }

    /// Re-hides the WebView when the WebContent process terminates so recovery
    /// reloads do not flash an unpainted white backing surface.
    mutating func markRendererTerminated() {
        hasCommittedInitialFrame = false
        isWebViewHidden = true
    }
}

/// Coordinates managed Hub stdout bridge ownership across restarts and serializes
/// overlapping asynchronous and synchronous Hub stop requests.
struct HubStopCoordinator {
    private(set) var bridgeGeneration: UInt64 = 0
    private var nextStopID: UInt64 = 0
    private var activeStopID: UInt64?
    private var activeStopBridgeGeneration: UInt64?
    private var pendingCompletions: [() -> Void] = []

    var isStopInFlight: Bool {
        activeStopID != nil
    }

    var inFlightBridgeGeneration: UInt64? {
        activeStopBridgeGeneration
    }

    /// Advances and returns the new stdout bridge generation when installing a new Hub bridge.
    @discardableResult
    mutating func nextBridgeGeneration() -> UInt64 {
        bridgeGeneration &+= 1
        return bridgeGeneration
    }

    /// Returns true if a cleanup request is allowed to tear down the currently installed stdout bridge.
    /// Passing `nil` performs an unconditional cleanup (e.g., before installing a new bridge).
    func shouldCleanupBridge(expectedGeneration: UInt64?) -> Bool {
        guard let expectedGeneration else {
            return true
        }
        return expectedGeneration == bridgeGeneration
    }

    /// Registers a new in-flight asynchronous stop for the given bridge generation,
    /// stores its optional completion, and returns a unique stop ID.
    mutating func beginAsyncStop(
        bridgeGeneration: UInt64,
        completion: (() -> Void)? = nil
    ) -> UInt64 {
        nextStopID &+= 1
        let stopID = nextStopID
        activeStopID = stopID
        activeStopBridgeGeneration = bridgeGeneration
        if let completion {
            pendingCompletions.append(completion)
        }
        return stopID
    }

    /// Appends a completion to an in-flight stop. Returns true if a stop is currently active
    /// and the caller was queued, or false if no stop is in flight.
    @discardableResult
    mutating func enqueueCompletionIfStopping(_ completion: (() -> Void)?) -> Bool {
        guard activeStopID != nil else {
            return false
        }
        if let completion {
            pendingCompletions.append(completion)
        }
        return true
    }

    /// Completes an in-flight async stop identified by `stopID`.
    /// Returns the captured bridge generation and drained FIFO completions if `stopID` matched
    /// the active stop, or `nil` if the stop was already finished or taken over synchronously.
    mutating func finishStop(
        id stopID: UInt64
    ) -> (bridgeGeneration: UInt64, completions: [() -> Void])? {
        guard activeStopID == stopID, let generation = activeStopBridgeGeneration else {
            return nil
        }
        activeStopID = nil
        activeStopBridgeGeneration = nil
        let completions = pendingCompletions
        pendingCompletions.removeAll()
        return (bridgeGeneration: generation, completions: completions)
    }

    /// Synchronously takes over any in-flight async stop, clearing the active stop state so the
    /// background async callback becomes a no-op when it later returns to the main queue.
    /// Returns the captured bridge generation and drained FIFO completions, or `nil` if no stop
    /// was in flight.
    mutating func takeOverInFlightStopSynchronously() -> (bridgeGeneration: UInt64, completions: [() -> Void])? {
        guard activeStopID != nil, let generation = activeStopBridgeGeneration else {
            return nil
        }
        activeStopID = nil
        activeStopBridgeGeneration = nil
        let completions = pendingCompletions
        pendingCompletions.removeAll()
        return (bridgeGeneration: generation, completions: completions)
    }
}
