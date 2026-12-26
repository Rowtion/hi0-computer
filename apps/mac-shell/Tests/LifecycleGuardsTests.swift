import Foundation

// Standalone unit test runner for mac-shell lifecycle guards.
// Run on macOS with:
//   swiftc -parse-as-library apps/mac-shell/Sources/LifecycleGuards.swift apps/mac-shell/Tests/LifecycleGuardsTests.swift -o /tmp/mac-shell-tests && /tmp/mac-shell-tests

private func expect(_ condition: @autoclosure () -> Bool, _ message: String, line: UInt = #line) {
    if !condition() {
        fputs("FAIL (line \(line)): \(message)\n", stderr)
        exit(1)
    }
}

private func testWebViewCrashTracker() {
    var tracker = WebViewCrashTracker()
    let t0: TimeInterval = 1000.0

    // Allows up to 3 reloads within 30 seconds
    expect(tracker.recordAndShouldReload(now: t0), "1st crash should reload")
    expect(tracker.recordAndShouldReload(now: t0 + 2.0), "2nd crash should reload")
    expect(tracker.recordAndShouldReload(now: t0 + 4.0), "3rd crash should reload")
    // 4th crash within 30 seconds exceeds budget and must show error page
    expect(!tracker.recordAndShouldReload(now: t0 + 6.0), "4th crash within 30s must trip budget")
    // After the 30-second window expires, reloads recover
    expect(tracker.recordAndShouldReload(now: t0 + 40.0), "crash after 30s window should reload")
    // Manual Retry reset clears history
    tracker.reset()
    expect(tracker.recordAndShouldReload(now: t0 + 41.0), "crash after reset should reload")
    expect(tracker.recordAndShouldReload(now: t0 + 42.0), "2nd crash after reset should reload")
    expect(tracker.recordAndShouldReload(now: t0 + 43.0), "3rd crash after reset should reload")
    expect(!tracker.recordAndShouldReload(now: t0 + 44.0), "4th crash after reset must trip budget")
}

private func testHubLivenessTrackerUptimeAndHungDetection() {
    let t0: TimeInterval = 5000.0
    var tracker = HubLivenessTracker()
    tracker.markReady(now: t0)

    // Healthy probes before 60s must not reset hubRestartAttempts
    expect(
        tracker.recordProbe(healthy: true, now: t0 + 10.0) == .healthy(shouldResetRestartAttempts: false),
        "10s healthy should not reset restart attempts"
    )
    expect(
        tracker.recordProbe(healthy: true, now: t0 + 59.0) == .healthy(shouldResetRestartAttempts: false),
        "59s healthy should not reset restart attempts"
    )
    // At 60s sustained health, restart counter resets once
    expect(
        tracker.recordProbe(healthy: true, now: t0 + 60.0) == .healthy(shouldResetRestartAttempts: true),
        "60s sustained healthy should reset restart attempts"
    )
    expect(
        tracker.recordProbe(healthy: true, now: t0 + 70.0) == .healthy(shouldResetRestartAttempts: false),
        "subsequent healthy probe should not re-trigger reset"
    )

    // Probe failure before 60s resets the sustained healthy window
    var recoveryTracker = HubLivenessTracker()
    recoveryTracker.markReady(now: t0)
    expect(
        recoveryTracker.recordProbe(healthy: false, now: t0 + 10.0) == .probeFailed(consecutiveFailures: 1),
        "1st failure should report count 1"
    )
    expect(
        recoveryTracker.recordProbe(healthy: false, now: t0 + 20.0) == .probeFailed(consecutiveFailures: 2),
        "2nd failure should report count 2"
    )
    expect(
        recoveryTracker.recordProbe(healthy: true, now: t0 + 30.0) == .healthy(shouldResetRestartAttempts: false),
        "recovery should restart 60s healthy window"
    )
    expect(
        recoveryTracker.recordProbe(healthy: true, now: t0 + 89.0) == .healthy(shouldResetRestartAttempts: false),
        "59s after recovery should not reset yet"
    )
    expect(
        recoveryTracker.recordProbe(healthy: true, now: t0 + 90.0) == .healthy(shouldResetRestartAttempts: true),
        "60s after recovery should reset restart attempts"
    )

    // 3 consecutive failures trigger hung state
    var hungTracker = HubLivenessTracker()
    hungTracker.markReady(now: t0)
    expect(
        hungTracker.recordProbe(healthy: false, now: t0 + 10.0) == .probeFailed(consecutiveFailures: 1),
        "1st hung failure"
    )
    expect(
        hungTracker.recordProbe(healthy: false, now: t0 + 20.0) == .probeFailed(consecutiveFailures: 2),
        "2nd hung failure"
    )
    expect(
        hungTracker.recordProbe(healthy: false, now: t0 + 30.0) == .hung,
        "3rd consecutive failure must return .hung"
    )
}

private func testWebViewRevealGuard() {
    // Starts hidden until first navigation commits
    var commitGuard = WebViewRevealGuard()
    expect(commitGuard.isWebViewHidden, "webView must start hidden on init")
    expect(!commitGuard.hasCommittedInitialFrame, "initial frame must not be marked committed on init")
    expect(commitGuard.shouldArmFailsafe, "failsafe should be armed while hidden")

    expect(commitGuard.markNavigationCommitted(), "first didCommit must transition hidden -> visible")
    expect(!commitGuard.isWebViewHidden, "webView must be visible after didCommit")
    expect(commitGuard.hasCommittedInitialFrame, "initial frame must be marked committed after didCommit")
    expect(!commitGuard.shouldArmFailsafe, "failsafe should not arm once visible")
    expect(!commitGuard.markNavigationCommitted(), "subsequent didCommit must be a no-op")
    expect(!commitGuard.markNavigationFinished(), "didFinish after didCommit must not re-transition")
    expect(!commitGuard.markFailsafeTriggered(), "failsafe after reveal must be a no-op")

    // Reveals on didFinish if didCommit did not precede it
    var finishGuard = WebViewRevealGuard()
    expect(finishGuard.markNavigationFinished(), "didFinish while hidden must reveal webView")
    expect(!finishGuard.isWebViewHidden, "webView must be visible after didFinish")
    expect(finishGuard.hasCommittedInitialFrame, "didFinish must mark initial frame committed")
    expect(!finishGuard.shouldArmFailsafe, "failsafe should not arm after didFinish")

    // Reveals on failsafe timeout without falsely claiming a frame commit
    var failsafeGuard = WebViewRevealGuard()
    expect(failsafeGuard.markFailsafeTriggered(), "failsafe while hidden must reveal webView")
    expect(!failsafeGuard.isWebViewHidden, "webView must be visible after failsafe")
    expect(!failsafeGuard.hasCommittedInitialFrame, "failsafe alone must not mark frame committed")
    expect(!failsafeGuard.shouldArmFailsafe, "failsafe should not re-arm once visible")
    expect(!failsafeGuard.markNavigationCommitted(), "didCommit after failsafe reveal must not re-transition")
    expect(failsafeGuard.hasCommittedInitialFrame, "didCommit after failsafe must record frame commit")

    // Re-hides on WebContent renderer termination and re-reveals on recovery commit
    commitGuard.markRendererTerminated()
    expect(commitGuard.isWebViewHidden, "renderer termination must re-hide webView")
    expect(!commitGuard.hasCommittedInitialFrame, "renderer termination must clear committed flag")
    expect(commitGuard.shouldArmFailsafe, "renderer termination must allow re-arming failsafe")
    expect(commitGuard.markNavigationCommitted(), "recovery didCommit must reveal webView again")
    expect(!commitGuard.isWebViewHidden, "webView must be visible after recovery didCommit")
    expect(commitGuard.hasCommittedInitialFrame, "recovery didCommit must mark frame committed")

    // Re-hides on renderer termination and can also recover via failsafe
    commitGuard.markRendererTerminated()
    expect(commitGuard.isWebViewHidden, "second renderer termination must re-hide webView")
    expect(commitGuard.markFailsafeTriggered(), "failsafe after renderer termination must reveal webView")
    expect(!commitGuard.isWebViewHidden, "webView must be visible after recovery failsafe")
}

private func testHubStopCoordinatorBridgeGenerationGuard() {
    var coordinator = HubStopCoordinator()
    expect(coordinator.bridgeGeneration == 0, "initial bridge generation should be 0")
    expect(coordinator.shouldCleanupBridge(expectedGeneration: nil), "nil expectedGeneration should allow unconditional cleanup")
    expect(coordinator.shouldCleanupBridge(expectedGeneration: 0), "matching initial generation should allow cleanup")
    expect(!coordinator.shouldCleanupBridge(expectedGeneration: 1), "mismatched future generation should reject cleanup")

    let gen1 = coordinator.nextBridgeGeneration()
    expect(gen1 == 1 && coordinator.bridgeGeneration == 1, "first bridge generation should be 1")
    expect(coordinator.shouldCleanupBridge(expectedGeneration: gen1), "current generation should allow cleanup")
    expect(!coordinator.shouldCleanupBridge(expectedGeneration: 0), "stale generation 0 should be rejected after advancing to 1")

    let gen2 = coordinator.nextBridgeGeneration()
    expect(gen2 == 2 && coordinator.bridgeGeneration == 2, "second bridge generation should be 2")
    expect(!coordinator.shouldCleanupBridge(expectedGeneration: gen1), "stale generation 1 should be rejected after advancing to 2")
    expect(coordinator.shouldCleanupBridge(expectedGeneration: gen2), "current generation 2 should allow cleanup")
    expect(coordinator.shouldCleanupBridge(expectedGeneration: nil), "unconditional cleanup should remain allowed")
}

private func testHubStopCoordinatorChainsRetriesAndDrainsFIFO() {
    var coordinator = HubStopCoordinator()
    let gen1 = coordinator.nextBridgeGeneration()
    expect(!coordinator.isStopInFlight, "no stop should be in flight initially")
    expect(!coordinator.enqueueCompletionIfStopping({}), "enqueue should return false when no stop is active")

    var events: [String] = []
    let stopID = coordinator.beginAsyncStop(bridgeGeneration: gen1) {
        events.append("timeout-stop")
    }
    expect(coordinator.isStopInFlight, "stop should be marked in flight")
    expect(coordinator.inFlightBridgeGeneration == gen1, "in-flight bridge generation should match gen1")

    expect(
        coordinator.enqueueCompletionIfStopping {
            events.append("retry-1")
        },
        "first retry completion should chain onto in-flight async stop"
    )
    expect(
        coordinator.enqueueCompletionIfStopping(nil),
        "nil completion should still report stop in flight"
    )
    expect(
        coordinator.enqueueCompletionIfStopping {
            events.append("retry-2")
        },
        "second retry completion should chain onto in-flight async stop"
    )

    // Mismatched stop ID must not finish the active stop
    expect(coordinator.finishStop(id: stopID + 1) == nil, "mismatched stop ID should return nil")
    expect(coordinator.isStopInFlight, "mismatched finishStop must leave active stop intact")

    guard let finished = coordinator.finishStop(id: stopID) else {
        expect(false, "matching finishStop should succeed")
        return
    }
    expect(finished.bridgeGeneration == gen1, "finished stop should report gen1")
    expect(!coordinator.isStopInFlight, "coordinator should clear in-flight state after finish")
    expect(coordinator.inFlightBridgeGeneration == nil, "in-flight bridge generation should be cleared")

    for completion in finished.completions {
        completion()
    }
    expect(events == ["timeout-stop", "retry-1", "retry-2"], "queued completions must drain in FIFO order")

    // Duplicate finish for the same stop ID must be ignored
    expect(coordinator.finishStop(id: stopID) == nil, "duplicate finishStop should return nil")
}

private func testHubStopCoordinatorSynchronousTakeover() {
    var coordinator = HubStopCoordinator()
    expect(
        coordinator.takeOverInFlightStopSynchronously() == nil,
        "synchronous takeover should return nil when no stop is in flight"
    )

    let gen1 = coordinator.nextBridgeGeneration()
    var events: [String] = []
    let stopID = coordinator.beginAsyncStop(bridgeGeneration: gen1, completion: nil)
    expect(
        coordinator.enqueueCompletionIfStopping {
            events.append("queued-retry-1")
        },
        "retry-1 should enqueue onto active async stop"
    )
    expect(
        coordinator.enqueueCompletionIfStopping {
            events.append("queued-retry-2")
        },
        "retry-2 should enqueue onto active async stop"
    )

    guard let takenOver = coordinator.takeOverInFlightStopSynchronously() else {
        expect(false, "synchronous takeover should return active stop state")
        return
    }
    expect(takenOver.bridgeGeneration == gen1, "synchronous takeover should preserve gen1")
    expect(!coordinator.isStopInFlight, "synchronous takeover should clear in-flight state")
    expect(coordinator.inFlightBridgeGeneration == nil, "synchronous takeover should clear in-flight generation")

    for completion in takenOver.completions {
        completion()
    }
    expect(events == ["queued-retry-1", "queued-retry-2"], "synchronous takeover must drain completions in FIFO order")

    // Late async completion callback must become a no-op
    expect(
        coordinator.finishStop(id: stopID) == nil,
        "late finishStop after synchronous takeover must return nil"
    )
}

@main
enum LifecycleGuardsTests {
    static func main() {
        testWebViewCrashTracker()
        testHubLivenessTrackerUptimeAndHungDetection()
        testWebViewRevealGuard()
        testHubStopCoordinatorBridgeGenerationGuard()
        testHubStopCoordinatorChainsRetriesAndDrainsFIFO()
        testHubStopCoordinatorSynchronousTakeover()
        print("mac-shell LifecycleGuardsTests passed")
    }
}
