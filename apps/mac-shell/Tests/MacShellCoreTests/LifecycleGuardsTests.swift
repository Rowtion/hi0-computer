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

    func testHiddenLaunchSkipsWebViewCreationUntilRevealOrStartupError() {
        // Hidden launch with no pending error or show request stays hidden without creating WKWebView
        XCTAssertEqual(
            planLaunchWindowAction(
                hasPendingStartupError: false,
                showWindowOnLaunch: false,
                pendingShowMainWindow: false
            ),
            .stayHiddenWithoutWebView
        )

        // Hub becoming ready on a hidden launch without onboarding keeps window hidden and skips WebView creation
        XCTAssertFalse(
            shouldRevealMainWindowOnHubReady(
                isWindowVisible: false,
                userHidWindow: false,
                needsOnboarding: false,
                showWindowOnLaunch: false
            )
        )

        // Onboarding on a hidden launch reveals the window (triggering lazy WebView creation)
        XCTAssertTrue(
            shouldRevealMainWindowOnHubReady(
                isWindowVisible: false,
                userHidWindow: false,
                needsOnboarding: true,
                showWindowOnLaunch: false
            )
        )

        // Visible launch or queued reveal request immediately shows the main window (lazily creating WKWebView)
        XCTAssertEqual(
            planLaunchWindowAction(
                hasPendingStartupError: false,
                showWindowOnLaunch: true,
                pendingShowMainWindow: false
            ),
            .showMainWindow
        )
        XCTAssertEqual(
            planLaunchWindowAction(
                hasPendingStartupError: false,
                showWindowOnLaunch: false,
                pendingShowMainWindow: true
            ),
            .showMainWindow
        )

        // Pending startup error takes precedence over hidden launch so the error page is shown lazily
        XCTAssertEqual(
            planLaunchWindowAction(
                hasPendingStartupError: true,
                showWindowOnLaunch: false,
                pendingShowMainWindow: false
            ),
            .showStartupError
        )
    }
}
