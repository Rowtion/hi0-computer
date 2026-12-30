import AppKit
import FusionCore

/// Corner-lab overlay: paints the estimated macOS hot zones and the four
/// candidate capsule placements (green = clear, orange = crowded) on every
/// screen, so testers can see collisions instead of guessing.
@MainActor
final class HotZoneOverlay {
    private var windows: [NSWindow] = []

    var isVisible: Bool { !windows.isEmpty }

    func show(capsuleSize: CGSize, settings: AppSettings) {
        hide()
        let env = HostSignals.hotZoneEnvironment()
        for screen in NSScreen.screens {
            let w = NSWindow(contentRect: screen.frame, styleMask: [.borderless], backing: .buffered, defer: false)
            w.isOpaque = false
            w.backgroundColor = .clear
            w.ignoresMouseEvents = true
            w.level = .floating
            w.collectionBehavior = [.canJoinAllSpaces, .stationary, .ignoresCycle, .fullScreenAuxiliary]
            w.isExcludedFromWindowsMenu = true
            w.isReleasedWhenClosed = false
            let view = HotZoneView(frame: NSRect(origin: .zero, size: screen.frame.size))
            view.screenFrame = screen.frame
            view.zones = HotZoneEstimator.zones(screenFrame: screen.frame, visibleFrame: screen.visibleFrame, environment: env)
            view.candidates = Corner.allCases.map { corner in
                let p = CornerLayout.place(
                    corner: corner,
                    visibleFrame: screen.visibleFrame,
                    capsuleSize: capsuleSize,
                    viewportSize: settings.viewportSize.size,
                    topRightAvoidance: settings.topRightAvoidance,
                    bannerColumn: HotZoneEstimator.bannerColumn(visibleFrame: screen.visibleFrame)
                )
                let near = HotZoneEstimator.neighbours(of: p.union, in: view.zones, within: 12)
                return (corner, p, near)
            }
            w.contentView = view
            w.orderFrontRegardless()
            windows.append(w)
        }
        LabLog.record("hot_zone_overlay", ["visible": true, "hotCorners": env.hotCorners.map(\.rawValue), "stageManager": env.stageManagerEnabled])
    }

    func hide() {
        windows.forEach { $0.orderOut(nil) }
        windows.removeAll()
    }
}

private final class HotZoneView: NSView {
    var screenFrame: CGRect = .zero
    var zones: [HotZone] = []
    var candidates: [(Corner, CornerPlacement, [HotZone])] = []

    private func local(_ r: CGRect) -> CGRect {
        r.offsetBy(dx: -screenFrame.minX, dy: -screenFrame.minY)
    }

    private func color(for kind: HotZone.Kind) -> NSColor {
        switch kind {
        case .menuBarSystemCluster: return .systemRed
        case .notificationBanners: return .systemOrange
        case .hotCorner: return .systemYellow
        case .stageManagerStrip: return .systemPurple
        }
    }

    override func draw(_ dirtyRect: NSRect) {
        for zone in zones {
            let r = local(zone.rect)
            let c = color(for: zone.kind)
            c.withAlphaComponent(0.14).setFill()
            NSBezierPath(roundedRect: r, xRadius: 6, yRadius: 6).fill()
            c.withAlphaComponent(0.8).setStroke()
            let p = NSBezierPath(roundedRect: r.insetBy(dx: 0.5, dy: 0.5), xRadius: 6, yRadius: 6)
            p.lineWidth = 1
            p.stroke()
            // Keep the menu-bar label just below the bar so it never hides macOS icons.
            let labelY = zone.kind == .menuBarSystemCluster ? max(4, r.minY - 20) : r.minY + 6
            label(zone.kind.displayName, at: CGPoint(x: r.minX + 8, y: labelY), color: c)
        }
        for (corner, placement, near) in candidates {
            let ok = near.isEmpty
            let c: NSColor = ok ? .systemGreen : .systemOrange
            for rect in [placement.capsule] + (placement.viewport.map { [$0] } ?? []) {
                let p = NSBezierPath(roundedRect: local(rect), xRadius: 12, yRadius: 12)
                p.setLineDash([6, 4], count: 2, phase: 0)
                p.lineWidth = 1.5
                c.withAlphaComponent(0.9).setStroke()
                p.stroke()
            }
            let text = ok ? "\(corner.displayName)：无冲突" : "\(corner.displayName)：靠近 " + near.map(\.kind.displayName).joined(separator: "、")
            let vp = local(placement.viewport ?? placement.capsule)
            // Place the status tag along the inner edge of the viewport box so the capsule never covers it.
            let tagY = corner.isTop ? (vp.minY + 8) : (vp.maxY - 22)
            label(text, at: CGPoint(x: vp.minX + 8, y: tagY), color: c)
        }
    }

    private func label(_ text: String, at point: CGPoint, color: NSColor) {
        let attrs: [NSAttributedString.Key: Any] = [
            .font: NSFont.systemFont(ofSize: 11, weight: .semibold),
            .foregroundColor: NSColor.white,
            .backgroundColor: color.withAlphaComponent(0.85),
        ]
        (" " + text + " " as NSString).draw(at: point, withAttributes: attrs)
    }
}
