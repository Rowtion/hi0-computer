import XCTest
@testable import MacShellCore

final class NativeFusionCoreTests: XCTestCase {
    func testKeychainVaultHelperDisabledForAdHocBuildsAndEnabledForAppleSignedTeam() {
        XCTAssertFalse(shouldEnableMacKeychainVaultHelper(teamIdentifier: nil, forceEnvValue: nil))
        XCTAssertFalse(shouldEnableMacKeychainVaultHelper(teamIdentifier: "", forceEnvValue: nil))
        XCTAssertFalse(shouldEnableMacKeychainVaultHelper(teamIdentifier: "   ", forceEnvValue: "0"))
        XCTAssertTrue(shouldEnableMacKeychainVaultHelper(teamIdentifier: "ABCDE12345", forceEnvValue: nil))
        XCTAssertTrue(shouldEnableMacKeychainVaultHelper(teamIdentifier: nil, forceEnvValue: "1"))
    }

    func testShouldLaunchNativeFusionByDefaultAndRespectClassicOptOut() {
        XCTAssertTrue(shouldLaunchNativeFusion(env: [:]))
        XCTAssertTrue(shouldLaunchNativeFusion(env: ["HI0_CLASSIC_WINDOW": "0"]))
        XCTAssertFalse(shouldLaunchNativeFusion(env: ["HI0_CLASSIC_WINDOW": "1"]))
        XCTAssertFalse(shouldLaunchNativeFusion(env: ["HI0_CLASSIC_WINDOW": "true"]))
    }

    func testComputeOrbPanelFrameSnapsAllFourCornersWithTopRightSiriClearance() {
        let visible = FusionRect(x: 0, y: 40, width: 1440, height: 835)

        let br = computeOrbPanelFrame(visibleFrame: visible, corner: .bottomRight, contentWidth: 320, contentHeight: 200)
        XCTAssertEqual(br.x, 1440 - 320 - 18)
        XCTAssertEqual(br.y, 40 + 18)

        let bl = computeOrbPanelFrame(visibleFrame: visible, corner: .bottomLeft, contentWidth: 320, contentHeight: 200)
        XCTAssertEqual(bl.x, 18)
        XCTAssertEqual(bl.y, 40 + 18)

        let tl = computeOrbPanelFrame(visibleFrame: visible, corner: .topLeft, contentWidth: 320, contentHeight: 200)
        XCTAssertEqual(tl.x, 18)
        XCTAssertEqual(tl.y, 40 + 835 - 200 - 18)

        let tr = computeOrbPanelFrame(visibleFrame: visible, corner: .topRight, contentWidth: 320, contentHeight: 200)
        XCTAssertEqual(tr.x, 1440 - 320 - 18)
        XCTAssertEqual(tr.y, 40 + 835 - 200 - 34, "Top-right must include extra clearance below Siri / Control Center")
    }

    func testFormatFusionWindowTitleAlwaysCarriesStarBadgeAndRole() {
        XCTAssertEqual(
            formatFusionWindowTitle(kind: .browser, rawTitle: "东京机票调研", locale: "zh-Hans"),
            "✦ 东京机票调研 · 浏览器"
        )
        XCTAssertEqual(
            formatFusionWindowTitle(kind: .browser, rawTitle: "2048", locale: "en"),
            "✦ 2048 · Browser"
        )
        XCTAssertEqual(
            formatFusionWindowTitle(kind: .artifact, rawTitle: "Q4 营收看板", locale: "zh-Hans"),
            "✦ Q4 营收看板 · Hi0"
        )
        XCTAssertEqual(
            formatFusionWindowTitle(kind: .wayland, rawTitle: "foot", locale: "zh-Hans"),
            "✦ foot · 隔离应用"
        )
        // Idempotent when already prefixed
        XCTAssertEqual(
            formatFusionWindowTitle(kind: .browser, rawTitle: "✦ 2048 · Browser", locale: "en"),
            "✦ 2048 · Browser"
        )
    }

    func testFusionPanelGracePolicyUnloadsOnlyAfterHiddenGracePeriod() {
        XCTAssertFalse(FusionPanelGracePolicy.shouldUnloadPanel(isVisible: true, hiddenDurationSeconds: 120))
        XCTAssertFalse(FusionPanelGracePolicy.shouldUnloadPanel(isVisible: false, hiddenDurationSeconds: 59.9))
        XCTAssertTrue(FusionPanelGracePolicy.shouldUnloadPanel(isVisible: false, hiddenDurationSeconds: 60.0))
    }
}
