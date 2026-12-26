import Foundation
import MacShellCore
import XCTest

final class LifecycleGuardsTests: XCTestCase {
    func testWebViewCrashTracker() {
        var tracker = WebViewCrashTracker()
        let t0: TimeInterval = 1000.0

        // Allows up to 3 reloads within 30 seconds
        XCTAssertTrue(tracker.recordAndShouldReload(now: t0), "1st crash should reload")
        XCTAssertTrue(tracker.recordAndShouldReload(now: t0 + 2.0), "2nd crash should reload")
        XCTAssertTrue(tracker.recordAndShouldReload(now: t0 + 4.0), "3rd crash should reload")
        // 4th crash within 30 seconds exceeds budget and must show error page
        XCTAssertFalse(tracker.recordAndShouldReload(now: t0 + 6.0), "4th crash within 30s must trip budget")
        // After the 30-second window expires, reloads recover
        XCTAssertTrue(tracker.recordAndShouldReload(now: t0 + 40.0), "crash after 30s window should reload")
        // Manual Retry reset clears history
        tracker.reset()
        XCTAssertTrue(tracker.recordAndShouldReload(now: t0 + 41.0), "crash after reset should reload")
        XCTAssertTrue(tracker.recordAndShouldReload(now: t0 + 42.0), "2nd crash after reset should reload")
        XCTAssertTrue(tracker.recordAndShouldReload(now: t0 + 43.0), "3rd crash after reset should reload")
        XCTAssertFalse(tracker.recordAndShouldReload(now: t0 + 44.0), "4th crash after reset must trip budget")
    }

    func testHubLivenessTrackerUptimeAndHungDetection() {
        let t0: TimeInterval = 5000.0
        var tracker = HubLivenessTracker()
        tracker.markReady(now: t0)

        // Healthy probes before 60s must not reset hubRestartAttempts
        XCTAssertEqual(
            tracker.recordProbe(healthy: true, now: t0 + 10.0),
            .healthy(shouldResetRestartAttempts: false),
            "10s healthy should not reset restart attempts"
        )
        XCTAssertEqual(
            tracker.recordProbe(healthy: true, now: t0 + 59.0),
            .healthy(shouldResetRestartAttempts: false),
            "59s healthy should not reset restart attempts"
        )
        // At 60s sustained health, restart counter resets once
        XCTAssertEqual(
            tracker.recordProbe(healthy: true, now: t0 + 60.0),
            .healthy(shouldResetRestartAttempts: true),
            "60s sustained healthy should reset restart attempts"
        )
        XCTAssertEqual(
            tracker.recordProbe(healthy: true, now: t0 + 70.0),
            .healthy(shouldResetRestartAttempts: false),
            "subsequent healthy probe should not re-trigger reset"
        )

        // Probe failure before 60s resets the sustained healthy window
        var recoveryTracker = HubLivenessTracker()
        recoveryTracker.markReady(now: t0)
        XCTAssertEqual(
            recoveryTracker.recordProbe(healthy: false, now: t0 + 10.0),
            .probeFailed(consecutiveFailures: 1),
            "1st failure should report count 1"
        )
        XCTAssertEqual(
            recoveryTracker.recordProbe(healthy: false, now: t0 + 20.0),
            .probeFailed(consecutiveFailures: 2),
            "2nd failure should report count 2"
        )
        XCTAssertEqual(
            recoveryTracker.recordProbe(healthy: true, now: t0 + 30.0),
            .healthy(shouldResetRestartAttempts: false),
            "recovery should restart 60s healthy window"
        )
        XCTAssertEqual(
            recoveryTracker.recordProbe(healthy: true, now: t0 + 89.0),
            .healthy(shouldResetRestartAttempts: false),
            "59s after recovery should not reset yet"
        )
        XCTAssertEqual(
            recoveryTracker.recordProbe(healthy: true, now: t0 + 90.0),
            .healthy(shouldResetRestartAttempts: true),
            "60s after recovery should reset restart attempts"
        )

        // 3 consecutive failures trigger hung state
        var hungTracker = HubLivenessTracker()
        hungTracker.markReady(now: t0)
        XCTAssertEqual(
            hungTracker.recordProbe(healthy: false, now: t0 + 10.0),
            .probeFailed(consecutiveFailures: 1),
            "1st hung failure"
        )
        XCTAssertEqual(
            hungTracker.recordProbe(healthy: false, now: t0 + 20.0),
            .probeFailed(consecutiveFailures: 2),
            "2nd hung failure"
        )
        XCTAssertEqual(
            hungTracker.recordProbe(healthy: false, now: t0 + 30.0),
            .hung,
            "3rd consecutive failure must return .hung"
        )
    }
}
