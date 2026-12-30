import Foundation
import XCTest
@testable import MacShellCore

final class LifecycleGuardsTests: XCTestCase {
    func testWebViewCrashTracker() {
        var tracker = WebViewCrashTracker()
        let t0: TimeInterval = 1000.0

        XCTAssertTrue(tracker.recordAndShouldReload(now: t0))
        XCTAssertTrue(tracker.recordAndShouldReload(now: t0 + 2.0))
        XCTAssertTrue(tracker.recordAndShouldReload(now: t0 + 4.0))
        XCTAssertFalse(tracker.recordAndShouldReload(now: t0 + 6.0))
        XCTAssertTrue(tracker.recordAndShouldReload(now: t0 + 40.0))

        tracker.reset()
        XCTAssertTrue(tracker.recordAndShouldReload(now: t0 + 41.0))
        XCTAssertTrue(tracker.recordAndShouldReload(now: t0 + 42.0))
        XCTAssertTrue(tracker.recordAndShouldReload(now: t0 + 43.0))
        XCTAssertFalse(tracker.recordAndShouldReload(now: t0 + 44.0))
    }

    func testHubLivenessTrackerUptimeAndHungDetection() {
        let t0: TimeInterval = 5000.0
        var tracker = HubLivenessTracker()
        tracker.markReady(now: t0)

        XCTAssertEqual(
            tracker.recordProbe(healthy: true, now: t0 + 10.0),
            .healthy(shouldResetRestartAttempts: false)
        )
        XCTAssertEqual(
            tracker.recordProbe(healthy: true, now: t0 + 59.0),
            .healthy(shouldResetRestartAttempts: false)
        )
        XCTAssertEqual(
            tracker.recordProbe(healthy: true, now: t0 + 60.0),
            .healthy(shouldResetRestartAttempts: true)
        )
        XCTAssertEqual(
            tracker.recordProbe(healthy: true, now: t0 + 70.0),
            .healthy(shouldResetRestartAttempts: false)
        )

        var recoveryTracker = HubLivenessTracker()
        recoveryTracker.markReady(now: t0)
        XCTAssertEqual(
            recoveryTracker.recordProbe(healthy: false, now: t0 + 10.0),
            .probeFailed(consecutiveFailures: 1)
        )
        XCTAssertEqual(
            recoveryTracker.recordProbe(healthy: false, now: t0 + 20.0),
            .probeFailed(consecutiveFailures: 2)
        )
        XCTAssertEqual(
            recoveryTracker.recordProbe(healthy: true, now: t0 + 30.0),
            .healthy(shouldResetRestartAttempts: false)
        )
        XCTAssertEqual(
            recoveryTracker.recordProbe(healthy: true, now: t0 + 89.0),
            .healthy(shouldResetRestartAttempts: false)
        )
        XCTAssertEqual(
            recoveryTracker.recordProbe(healthy: true, now: t0 + 90.0),
            .healthy(shouldResetRestartAttempts: true)
        )

        var hungTracker = HubLivenessTracker()
        hungTracker.markReady(now: t0)
        XCTAssertEqual(hungTracker.recordProbe(healthy: false, now: t0 + 10.0), .probeFailed(consecutiveFailures: 1))
        XCTAssertEqual(hungTracker.recordProbe(healthy: false, now: t0 + 20.0), .probeFailed(consecutiveFailures: 2))
        XCTAssertEqual(hungTracker.recordProbe(healthy: false, now: t0 + 30.0), .hung)
    }

    func testWebViewRevealGuard() {
        var guardState = WebViewRevealGuard()
        XCTAssertTrue(guardState.isWebViewHidden)
        XCTAssertTrue(guardState.shouldArmFailsafe)
        XCTAssertTrue(guardState.markNavigationCommitted())
        XCTAssertFalse(guardState.isWebViewHidden)
        XCTAssertTrue(guardState.hasCommittedInitialFrame)
        XCTAssertFalse(guardState.markNavigationFinished())

        guardState.markRendererTerminated()
        XCTAssertTrue(guardState.isWebViewHidden)
        XCTAssertFalse(guardState.hasCommittedInitialFrame)
        XCTAssertTrue(guardState.markFailsafeTriggered())
        XCTAssertFalse(guardState.isWebViewHidden)
    }

    func testHubStopCoordinatorBridgeGenerationGuard() {
        var coordinator = HubStopCoordinator()
        let gen1 = coordinator.nextBridgeGeneration()
        XCTAssertTrue(coordinator.shouldCleanupBridge(expectedGeneration: gen1))
        let gen2 = coordinator.nextBridgeGeneration()
        XCTAssertFalse(coordinator.shouldCleanupBridge(expectedGeneration: gen1))
        XCTAssertTrue(coordinator.shouldCleanupBridge(expectedGeneration: gen2))
        XCTAssertTrue(coordinator.shouldCleanupBridge(expectedGeneration: nil))
    }

    func testHubStopCoordinatorChainsRetriesAndDrainsFIFO() {
        var coordinator = HubStopCoordinator()
        let gen1 = coordinator.nextBridgeGeneration()
        var events: [String] = []
        let stopID = coordinator.beginAsyncStop(bridgeGeneration: gen1) {
            events.append("timeout-stop")
        }
        XCTAssertTrue(coordinator.enqueueCompletionIfStopping { events.append("retry-1") })
        XCTAssertTrue(coordinator.enqueueCompletionIfStopping(nil))
        XCTAssertTrue(coordinator.enqueueCompletionIfStopping { events.append("retry-2") })

        XCTAssertNil(coordinator.finishStop(id: stopID + 1))
        XCTAssertTrue(coordinator.isStopInFlight)

        guard let finished = coordinator.finishStop(id: stopID) else {
            XCTFail("Expected matching finishStop to succeed")
            return
        }
        XCTAssertEqual(finished.bridgeGeneration, gen1)
        XCTAssertFalse(coordinator.isStopInFlight)
        for completion in finished.completions { completion() }
        XCTAssertEqual(events, ["timeout-stop", "retry-1", "retry-2"])
        XCTAssertNil(coordinator.finishStop(id: stopID))
    }

    func testHubStopCoordinatorSynchronousTakeover() {
        var coordinator = HubStopCoordinator()
        XCTAssertNil(coordinator.takeOverInFlightStopSynchronously())

        let gen1 = coordinator.nextBridgeGeneration()
        var events: [String] = []
        let stopID = coordinator.beginAsyncStop(bridgeGeneration: gen1, completion: nil)
        XCTAssertTrue(coordinator.enqueueCompletionIfStopping { events.append("queued-retry-1") })
        XCTAssertTrue(coordinator.enqueueCompletionIfStopping { events.append("queued-retry-2") })

        guard let takenOver = coordinator.takeOverInFlightStopSynchronously() else {
            XCTFail("Expected synchronous takeover to return active stop")
            return
        }
        XCTAssertEqual(takenOver.bridgeGeneration, gen1)
        XCTAssertFalse(coordinator.isStopInFlight)
        for completion in takenOver.completions { completion() }
        XCTAssertEqual(events, ["queued-retry-1", "queued-retry-2"])
        XCTAssertNil(coordinator.finishStop(id: stopID))
    }

    func testHiddenLaunchDefersWebViewCreation() {
        XCTAssertEqual(
            HiddenWebViewTeardownPolicy.launchAction(
                showWindowOnLaunch: false,
                pendingShowMainWindow: false,
                hasPendingStartupError: false
            ),
            .stayHidden
        )
        XCTAssertEqual(
            HiddenWebViewTeardownPolicy.launchAction(
                showWindowOnLaunch: true,
                pendingShowMainWindow: false,
                hasPendingStartupError: false
            ),
            .showMainWindow
        )
        XCTAssertEqual(
            HiddenWebViewTeardownPolicy.launchAction(
                showWindowOnLaunch: false,
                pendingShowMainWindow: true,
                hasPendingStartupError: false
            ),
            .showMainWindow
        )
        XCTAssertEqual(
            HiddenWebViewTeardownPolicy.launchAction(
                showWindowOnLaunch: false,
                pendingShowMainWindow: false,
                hasPendingStartupError: true
            ),
            .showStartupError
        )
        XCTAssertEqual(
            HiddenWebViewTeardownPolicy.launchAction(
                showWindowOnLaunch: true,
                pendingShowMainWindow: true,
                hasPendingStartupError: true
            ),
            .showStartupError
        )
    }

    func testShellWakePolicySuppressionAndRouting() {
        // Suppressed when window is already visible and not miniaturized (!force)
        XCTAssertEqual(
            ShellWakePolicy.evaluate(
                focus: false,
                force: false,
                isWindowVisible: true,
                isWindowMiniaturized: false,
                userHidWindow: false,
                sessionKey: "session-1",
                dismissedWakeSessionKey: nil
            ),
            .suppress
        )

        // Suppressed when user hid the window for the same non-empty sessionKey (!force)
        XCTAssertEqual(
            ShellWakePolicy.evaluate(
                focus: false,
                force: false,
                isWindowVisible: false,
                isWindowMiniaturized: false,
                userHidWindow: true,
                sessionKey: "session-1",
                dismissedWakeSessionKey: "session-1"
            ),
            .suppress
        )
        XCTAssertEqual(
            ShellWakePolicy.evaluate(
                focus: true,
                force: false,
                isWindowVisible: false,
                isWindowMiniaturized: false,
                userHidWindow: true,
                sessionKey: "session-1",
                dismissedWakeSessionKey: "session-1"
            ),
            .suppress
        )

        // Passive wake reveals when hidden and sessionKey changed or is nil/empty
        XCTAssertEqual(
            ShellWakePolicy.evaluate(
                focus: false,
                force: false,
                isWindowVisible: false,
                isWindowMiniaturized: false,
                userHidWindow: true,
                sessionKey: "session-2",
                dismissedWakeSessionKey: "session-1"
            ),
            .passiveReveal
        )
        XCTAssertEqual(
            ShellWakePolicy.evaluate(
                focus: false,
                force: false,
                isWindowVisible: false,
                isWindowMiniaturized: false,
                userHidWindow: true,
                sessionKey: "",
                dismissedWakeSessionKey: ""
            ),
            .passiveReveal
        )
        XCTAssertEqual(
            ShellWakePolicy.evaluate(
                focus: false,
                force: false,
                isWindowVisible: true,
                isWindowMiniaturized: true,
                userHidWindow: false,
                sessionKey: "session-1",
                dismissedWakeSessionKey: nil
            ),
            .passiveReveal
        )

        // Active wake when focus=true (not suppressed) or force=true (bypasses suppression)
        XCTAssertEqual(
            ShellWakePolicy.evaluate(
                focus: true,
                force: false,
                isWindowVisible: false,
                isWindowMiniaturized: false,
                userHidWindow: true,
                sessionKey: "session-2",
                dismissedWakeSessionKey: "session-1"
            ),
            .showMainWindow(requestAttention: true)
        )
        XCTAssertEqual(
            ShellWakePolicy.evaluate(
                focus: false,
                force: true,
                isWindowVisible: false,
                isWindowMiniaturized: false,
                userHidWindow: true,
                sessionKey: "session-1",
                dismissedWakeSessionKey: "session-1"
            ),
            .showMainWindow(requestAttention: false)
        )
        XCTAssertEqual(
            ShellWakePolicy.evaluate(
                focus: true,
                force: true,
                isWindowVisible: true,
                isWindowMiniaturized: false,
                userHidWindow: false,
                sessionKey: "session-1",
                dismissedWakeSessionKey: "session-1"
            ),
            .showMainWindow(requestAttention: true)
        )
    }

    func testHiddenWebViewTeardownPolicyGatesOnAllocationNotHubLoad() {
        // Any allocated WebView schedules teardown regardless of Hub load state
        XCTAssertTrue(HiddenWebViewTeardownPolicy.shouldScheduleTeardown(hasWebView: true))
        XCTAssertFalse(HiddenWebViewTeardownPolicy.shouldScheduleTeardown(hasWebView: false))

        // Fires teardown when hidden, user-dismissed, not terminating, and WebView exists
        XCTAssertTrue(
            HiddenWebViewTeardownPolicy.shouldTeardownHiddenWebView(
                isTerminating: false,
                userHidWindow: true,
                isWindowVisible: false,
                hasWebView: true
            )
        )

        // Guards prevent teardown if terminating, reopened, visible, or already nil
        XCTAssertFalse(
            HiddenWebViewTeardownPolicy.shouldTeardownHiddenWebView(
                isTerminating: true,
                userHidWindow: true,
                isWindowVisible: false,
                hasWebView: true
            )
        )
        XCTAssertFalse(
            HiddenWebViewTeardownPolicy.shouldTeardownHiddenWebView(
                isTerminating: false,
                userHidWindow: false,
                isWindowVisible: false,
                hasWebView: true
            )
        )
        XCTAssertFalse(
            HiddenWebViewTeardownPolicy.shouldTeardownHiddenWebView(
                isTerminating: false,
                userHidWindow: true,
                isWindowVisible: true,
                hasWebView: true
            )
        )
        XCTAssertFalse(
            HiddenWebViewTeardownPolicy.shouldTeardownHiddenWebView(
                isTerminating: false,
                userHidWindow: true,
                isWindowVisible: false,
                hasWebView: false
            )
        )
    }
}
