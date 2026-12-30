import Foundation

/// Sliding-window crash loop guard for `WKWebView` content process terminations:
/// allows up to 3 automatic reloads within 30 seconds before surfacing the startup error page.
public struct WebViewCrashTracker {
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

public enum HubLivenessDecision: Equatable {
    case healthy(shouldResetRestartAttempts: Bool)
    case probeFailed(consecutiveFailures: Int)
    case hung
}

/// Tracks post-startup `/api/status` liveness probes for a single shell-owned Hub process.
/// Resets `hubRestartAttempts` only after 60 seconds of sustained healthy probes, and marks
/// the Hub as hung after 3 consecutive failed probes.
public struct HubLivenessTracker {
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

/// Tracks whether the main `WKWebView` should remain hidden until the first navigation
/// commits or finishes (or a bounded failsafe timeout elapses) so the theme-matched
/// native container background displays without an opaque white flash.
public struct WebViewRevealGuard: Equatable {
    public static let failsafeTimeoutSeconds: TimeInterval = 1.5

    public private(set) var isWebViewHidden: Bool = true
    public private(set) var hasCommittedInitialFrame: Bool = false

    public init() {}

    /// Returns `true` when the caller should arm the reveal failsafe timer.
    public var shouldArmFailsafe: Bool {
        isWebViewHidden
    }

    /// Marks the WebView as revealed after `didCommit`.
    /// Returns `true` if visibility transitioned from hidden to visible.
    @discardableResult
    public mutating func markNavigationCommitted() -> Bool {
        hasCommittedInitialFrame = true
        guard isWebViewHidden else { return false }
        isWebViewHidden = false
        return true
    }

    /// Marks the WebView as revealed after `didFinish`.
    /// Returns `true` if visibility transitioned from hidden to visible.
    @discardableResult
    public mutating func markNavigationFinished() -> Bool {
        hasCommittedInitialFrame = true
        guard isWebViewHidden else { return false }
        isWebViewHidden = false
        return true
    }

    /// Marks the WebView as revealed when the bounded failsafe timer fires.
    /// Returns `true` if visibility transitioned from hidden to visible.
    @discardableResult
    public mutating func markFailsafeTriggered() -> Bool {
        guard isWebViewHidden else { return false }
        isWebViewHidden = false
        return true
    }

    /// Re-hides the WebView when the WebContent process terminates so recovery
    /// reloads do not flash an unpainted white backing surface.
    public mutating func markRendererTerminated() {
        hasCommittedInitialFrame = false
        isWebViewHidden = true
    }
}

/// Coordinates managed Hub stdout bridge ownership across restarts and serializes
/// overlapping asynchronous and synchronous Hub stop requests.
public struct HubStopCoordinator {
    public private(set) var bridgeGeneration: UInt64 = 0
    private var nextStopID: UInt64 = 0
    private var activeStopID: UInt64?
    private var activeStopBridgeGeneration: UInt64?
    private var pendingCompletions: [() -> Void] = []

    public init() {}

    public var isStopInFlight: Bool {
        activeStopID != nil
    }

    public var inFlightBridgeGeneration: UInt64? {
        activeStopBridgeGeneration
    }

    /// Advances and returns the new stdout bridge generation when installing a new Hub bridge.
    @discardableResult
    public mutating func nextBridgeGeneration() -> UInt64 {
        bridgeGeneration &+= 1
        return bridgeGeneration
    }

    /// Returns true if a cleanup request is allowed to tear down the currently installed stdout bridge.
    /// Passing `nil` performs an unconditional cleanup (e.g., before installing a new bridge).
    public func shouldCleanupBridge(expectedGeneration: UInt64?) -> Bool {
        guard let expectedGeneration else {
            return true
        }
        return expectedGeneration == bridgeGeneration
    }

    /// Registers a new in-flight asynchronous stop for the given bridge generation,
    /// stores its optional completion, and returns a unique stop ID.
    public mutating func beginAsyncStop(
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
    public mutating func enqueueCompletionIfStopping(_ completion: (() -> Void)?) -> Bool {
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
    public mutating func finishStop(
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
    public mutating func takeOverInFlightStopSynchronously() -> (bridgeGeneration: UInt64, completions: [() -> Void])? {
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

/// Policy decision for handling a Hub-initiated window wake request.
public enum ShellWakeAction: Equatable {
    /// Keep the window hidden or unchanged without allocating a `WKWebView`.
    case suppress
    /// Show and focus the main window (allocating a `WKWebView` inside `showMainWindow`).
    case showMainWindow(requestAttention: Bool)
    /// Reveal the window passively without stealing focus (allocating a `WKWebView` on demand).
    case passiveReveal
}

/// Pure-Swift policy evaluating whether a shell wake request should be suppressed,
/// shown actively, or revealed passively before any `WKWebView` is allocated.
public enum ShellWakePolicy {
    public static func evaluate(
        focus: Bool,
        force: Bool,
        isWindowVisible: Bool,
        isWindowMiniaturized: Bool,
        userHidWindow: Bool,
        sessionKey: String?,
        dismissedWakeSessionKey: String?
    ) -> ShellWakeAction {
        if !force {
            if isWindowVisible && !isWindowMiniaturized {
                return .suppress
            }
            if userHidWindow,
               let key = sessionKey,
               !key.isEmpty,
               dismissedWakeSessionKey == key {
                return .suppress
            }
        }
        if focus || force {
            return .showMainWindow(requestAttention: focus)
        }
        return .passiveReveal
    }
}

/// Startup window presentation decision after `NSWindow` construction finishes.
public enum LaunchWindowAction: Equatable {
    case stayHidden
    case showMainWindow
    case showStartupError
}

/// Pure-Swift policy for hidden launch window presentation and hidden `WKWebView` teardown.
public enum HiddenWebViewTeardownPolicy {
    /// Determines whether startup should remain hidden (leaving `WKWebView` unallocated),
    /// show the main window, or display a deferred startup error page.
    public static func launchAction(
        showWindowOnLaunch: Bool,
        pendingShowMainWindow: Bool,
        hasPendingStartupError: Bool
    ) -> LaunchWindowAction {
        if hasPendingStartupError {
            return .showStartupError
        }
        if showWindowOnLaunch || pendingShowMainWindow {
            return .showMainWindow
        }
        return .stayHidden
    }

    /// Returns `true` when hiding the main window should schedule the 60-second grace teardown.
    /// Gates on whether a `WKWebView` is allocated rather than whether the Hub finished loading.
    public static func shouldScheduleTeardown(hasWebView: Bool) -> Bool {
        hasWebView
    }

    /// Returns `true` when the grace-period timer fires and the hidden `WKWebView` should be torn down.
    public static func shouldTeardownHiddenWebView(
        isTerminating: Bool,
        userHidWindow: Bool,
        isWindowVisible: Bool,
        hasWebView: Bool
    ) -> Bool {
        !isTerminating && userHidWindow && !isWindowVisible && hasWebView
    }
}
