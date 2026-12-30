import CoreGraphics
import FusionCore
import XCTest

final class FusionCoreTests: XCTestCase {
    private let screen = CGRect(x: 0, y: 0, width: 1512, height: 982)
    private let visible = CGRect(x: 0, y: 70, width: 1512, height: 879) // Dock 70, menu bar 33

    // MARK: - Corner layout

    func testNearestCorner() {
        XCTAssertEqual(CornerLayout.nearestCorner(to: CGPoint(x: 10, y: 900), in: visible), .topLeft)
        XCTAssertEqual(CornerLayout.nearestCorner(to: CGPoint(x: 1500, y: 900), in: visible), .topRight)
        XCTAssertEqual(CornerLayout.nearestCorner(to: CGPoint(x: 10, y: 80), in: visible), .bottomLeft)
        XCTAssertEqual(CornerLayout.nearestCorner(to: CGPoint(x: 1500, y: 80), in: visible), .bottomRight)
    }

    func testTopLeftStacksViewportBelowCapsule() {
        let p = CornerLayout.place(
            corner: .topLeft,
            visibleFrame: visible,
            capsuleSize: CGSize(width: 300, height: 44),
            viewportSize: CGSize(width: 320, height: 200),
            gap: 8,
            margins: CornerMargins(horizontal: 14, vertical: 10)
        )
        XCTAssertEqual(p.capsule, CGRect(x: 14, y: 949 - 10 - 44, width: 300, height: 44))
        XCTAssertEqual(p.viewport, CGRect(x: 14, y: p.capsule.minY - 8 - 200, width: 320, height: 200))
    }

    func testBottomRightStacksViewportAboveCapsuleAndRightAligns() {
        let p = CornerLayout.place(
            corner: .bottomRight,
            visibleFrame: visible,
            capsuleSize: CGSize(width: 300, height: 44),
            viewportSize: CGSize(width: 320, height: 200)
        )
        XCTAssertEqual(p.capsule.maxX, visible.maxX - 14)
        XCTAssertEqual(p.capsule.minY, visible.minY + 10)
        XCTAssertEqual(p.viewport?.maxX, visible.maxX - 14)
        XCTAssertEqual(p.viewport?.minY, p.capsule.maxY + 8)
        XCTAssertTrue(visible.contains(p.union))
    }

    func testTopRightAvoidanceStrategies() {
        let banner = HotZoneEstimator.bannerColumn(visibleFrame: visible)
        let size = CGSize(width: 200, height: 44)

        let flush = CornerLayout.place(corner: .topRight, visibleFrame: visible, capsuleSize: size, viewportSize: nil, topRightAvoidance: .none, bannerColumn: banner)
        XCTAssertTrue(flush.capsule.intersects(banner))

        let dropped = CornerLayout.place(corner: .topRight, visibleFrame: visible, capsuleSize: size, viewportSize: nil, topRightAvoidance: .dropBelowBanners, bannerColumn: banner)
        XCTAssertFalse(dropped.capsule.intersects(banner))
        XCTAssertEqual(dropped.capsule.maxX, visible.maxX - 14)

        let shifted = CornerLayout.place(corner: .topRight, visibleFrame: visible, capsuleSize: size, viewportSize: nil, topRightAvoidance: .shiftLeftOfBanners, bannerColumn: banner)
        XCTAssertFalse(shifted.capsule.intersects(banner))
        XCTAssertEqual(shifted.capsule.maxY, visible.maxY - 10)

        // Avoidance only applies to the top-right corner.
        let topLeft = CornerLayout.place(corner: .topLeft, visibleFrame: visible, capsuleSize: size, viewportSize: nil, topRightAvoidance: .dropBelowBanners, bannerColumn: banner)
        XCTAssertEqual(topLeft.capsule.maxY, visible.maxY - 10)
    }

    // MARK: - Viewport framing

    func testFramingFitLetterboxes() {
        let r = FramingMath.imageRect(imageSize: CGSize(width: 800, height: 600), box: CGSize(width: 340, height: 212), fill: false, focus: nil)
        XCTAssertEqual(r.height, 212, accuracy: 0.01)
        XCTAssertEqual(r.midX, 170, accuracy: 0.01)
        XCTAssertGreaterThan(r.minX, 0)
    }

    func testFramingFillFollowKeepsFocusInsideAndNeverExposesEdges() {
        let box = CGSize(width: 340, height: 212)
        let img = CGSize(width: 800, height: 600)
        for focus in [CGPoint(x: 0, y: 0), CGPoint(x: 0.5, y: 0.5), CGPoint(x: 1, y: 1), CGPoint(x: 0.8, y: 0.2)] {
            for zoom in [1.0, 1.8] as [CGFloat] {
                let r = FramingMath.imageRect(imageSize: img, box: box, fill: true, zoom: zoom, focus: focus)
                XCTAssertLessThanOrEqual(r.minX, 0.001)
                XCTAssertLessThanOrEqual(r.minY, 0.001)
                XCTAssertGreaterThanOrEqual(r.maxX, box.width - 0.001)
                XCTAssertGreaterThanOrEqual(r.maxY, box.height - 0.001)
                let p = CGPoint(x: r.minX + focus.x * r.width, y: r.minY + focus.y * r.height)
                XCTAssertTrue(CGRect(origin: .zero, size: box).insetBy(dx: -0.5, dy: -0.5).contains(p), "focus \(focus) zoom \(zoom) -> \(p)")
            }
        }
    }

    // MARK: - Hot zones

    func testHotZonesFlagTopRightOnly() {
        let zones = HotZoneEstimator.zones(screenFrame: screen, visibleFrame: visible, environment: HotZoneEnvironment())
        XCTAssertEqual(Set(zones.map(\.kind)), [.menuBarSystemCluster, .notificationBanners])

        let size = CGSize(width: 300, height: 44)
        for corner in Corner.allCases {
            let p = CornerLayout.place(corner: corner, visibleFrame: visible, capsuleSize: size, viewportSize: nil)
            let near = HotZoneEstimator.neighbours(of: p.capsule, in: zones, within: 12)
            if corner == .topRight {
                XCTAssertFalse(near.isEmpty, "top-right must report collisions")
            } else {
                XCTAssertTrue(near.isEmpty, "\(corner) should be clear: \(near)")
            }
        }
    }

    func testHotCornersAndStageManager() {
        let env = HotZoneEnvironment(hotCorners: [.bottomLeft], stageManagerEnabled: true)
        let zones = HotZoneEstimator.zones(screenFrame: screen, visibleFrame: visible, environment: env)
        XCTAssertTrue(zones.contains { $0.kind == .hotCorner && $0.rect.minX == 0 && $0.rect.minY == 0 })
        let p = CornerLayout.place(corner: .bottomLeft, visibleFrame: visible, capsuleSize: CGSize(width: 300, height: 44), viewportSize: nil)
        XCTAssertTrue(HotZoneEstimator.conflicts(of: p.capsule, in: zones).contains { $0.kind == .stageManagerStrip })
    }

    // MARK: - Naming

    func testTitleIdentityAndDedupe() {
        XCTAssertEqual(FusionNaming.title(task: "东京机票调研", role: .browser), "✦ 东京机票调研 · 浏览器")
        let existing = ["✦ 排错 · 终端", "✦ 排错 · 终端 2"]
        XCTAssertEqual(FusionNaming.title(task: "排错", role: .terminal, existingTitles: existing), "✦ 排错 · 终端 3")
        XCTAssertEqual(FusionNaming.title(task: "  ", role: .app("GIMP")), "✦ 未命名任务 · GIMP")
    }

    func testTaskNameFromInstruction() {
        XCTAssertEqual(FusionNaming.taskName(fromInstruction: "帮我调研东京机票"), "调研东京机票")
        XCTAssertEqual(FusionNaming.taskName(fromInstruction: "   "), "新任务")
        XCTAssertEqual(FusionNaming.taskName(fromInstruction: "请整理一份下季度的竞品分析报告", maxLength: 6), "整理一份下季…")
    }

    // MARK: - Delivery

    func testDeliveryDecisions() {
        XCTAssertEqual(DeliveryDecider.decide(policy: .quietChip, secondsSinceLastHostInput: 0, deferredSoFar: 0), .showChip)
        XCTAssertEqual(DeliveryDecider.decide(policy: .popWindow, secondsSinceLastHostInput: 0, deferredSoFar: 0), .presentWindow)
        XCTAssertEqual(DeliveryDecider.decide(policy: .smart, secondsSinceLastHostInput: 5, deferredSoFar: 0), .showChip)
        XCTAssertEqual(DeliveryDecider.decide(policy: .smart, secondsSinceLastHostInput: 0.5, deferredSoFar: 0), .deferFor(2.0))
        XCTAssertEqual(DeliveryDecider.decide(policy: .smart, secondsSinceLastHostInput: 0, deferredSoFar: 60), .showChip)
    }

    // MARK: - Arbiter

    func testArbiterYieldsOnHumanInputAndResumesOnHandBack() {
        var arb = WindowArbiter()
        XCTAssertFalse(arb.humanInput(windowId: "w1"), "no-op while idle")
        XCTAssertTrue(arb.agentBegin(windowId: "w1"))
        XCTAssertTrue(arb.agentBegin(windowId: "w2"), "a second task may drive another window concurrently")
        XCTAssertFalse(arb.humanInput(windowId: "w3"), "input in an undriven window does not yield")
        XCTAssertTrue(arb.humanInput(windowId: "w1"))
        XCTAssertTrue(arb.isYielded(windowId: "w1"))
        XCTAssertTrue(arb.isAgentDriving(windowId: "w2"), "yielding w1 leaves w2 alone")
        XCTAssertFalse(arb.agentBegin(windowId: "w1"), "agent cannot grab back a held window")
        arb.handBack(windowId: "w1")
        XCTAssertTrue(arb.isAgentDriving(windowId: "w1"))
        arb.agentEnd(windowId: "w1")
        arb.forget(windowId: "w2")
        XCTAssertEqual(arb, WindowArbiter())
    }

    // MARK: - Cursor

    func testCursorFollowerConvergesWithoutOvershootingFar() {
        var f = CursorFollower(position: CGPointValue(x: 0, y: 0), smoothTime: 0.2)
        f.target = CGPointValue(x: 400, y: 300)
        var maxX = 0.0
        for _ in 0 ..< 120 {
            f.step(dt: 1.0 / 60.0)
            maxX = max(maxX, f.position.x)
        }
        XCTAssertTrue(f.isSettled)
        XCTAssertLessThan(maxX, 402)
    }
}
