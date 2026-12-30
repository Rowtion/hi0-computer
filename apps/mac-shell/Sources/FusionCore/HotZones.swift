import CoreGraphics

/// A region of the screen where macOS system UI is likely to collide with the
/// capsule. These are estimates for the four-corner field test, not exact
/// system metrics (Apple exposes no public API for them).
public struct HotZone: Equatable, Sendable {
    public enum Kind: String, Sendable, CaseIterable {
        /// Right side of the menu bar: Control Center, Siri, clock, extras.
        case menuBarSystemCluster
        /// Column where notification banners and the Notification Center slide in.
        case notificationBanners
        /// A configured Mission Control hot corner (`com.apple.dock wvous-*`).
        case hotCorner
        /// Stage Manager's recent-apps strip on the left edge.
        case stageManagerStrip

        public var displayName: String {
            switch self {
            case .menuBarSystemCluster: return "控制中心 / Siri / 时钟"
            case .notificationBanners: return "通知横幅"
            case .hotCorner: return "触发角"
            case .stageManagerStrip: return "台前调度条"
            }
        }
    }

    public var kind: Kind
    public var rect: CGRect
    public var detail: String

    public init(kind: Kind, rect: CGRect, detail: String = "") {
        self.kind = kind
        self.rect = rect
        self.detail = detail
    }
}

/// Environment facts that change which hot zones exist.
public struct HotZoneEnvironment: Equatable, Sendable {
    public var hotCorners: Set<Corner>
    public var stageManagerEnabled: Bool

    public init(hotCorners: Set<Corner> = [], stageManagerEnabled: Bool = false) {
        self.hotCorners = hotCorners
        self.stageManagerEnabled = stageManagerEnabled
    }
}

public enum HotZoneEstimator {
    /// Width of the right-hand system cluster in the menu bar.
    public static let menuBarClusterWidth: CGFloat = 280
    /// Width of the notification banner column (banner + margins).
    public static let bannerColumnWidth: CGFloat = 380
    /// Height reserved for up to two stacked banners.
    public static let bannerColumnHeight: CGFloat = 170
    /// Activation box for a hot corner.
    public static let hotCornerSize: CGFloat = 24
    /// Width of the Stage Manager strip.
    public static let stageManagerWidth: CGFloat = 110

    /// - Parameters:
    ///   - screenFrame: full `NSScreen.frame`.
    ///   - visibleFrame: `NSScreen.visibleFrame` (excludes menu bar and Dock).
    public static func zones(screenFrame: CGRect, visibleFrame: CGRect, environment: HotZoneEnvironment) -> [HotZone] {
        var zones: [HotZone] = []
        let menuBarHeight = max(0, screenFrame.maxY - visibleFrame.maxY)

        if menuBarHeight > 0 {
            zones.append(HotZone(
                kind: .menuBarSystemCluster,
                rect: CGRect(x: screenFrame.maxX - menuBarClusterWidth, y: visibleFrame.maxY, width: menuBarClusterWidth, height: menuBarHeight),
                detail: "点击菜单栏右侧会弹出控制中心 / Siri 面板，覆盖其下方区域"
            ))
        }

        zones.append(HotZone(kind: .notificationBanners, rect: bannerColumn(visibleFrame: visibleFrame), detail: "系统通知横幅从右上角滑入并堆叠"))

        for corner in environment.hotCorners {
            let s = hotCornerSize
            let x = corner.isLeft ? screenFrame.minX : screenFrame.maxX - s
            let y = corner.isTop ? screenFrame.maxY - s : screenFrame.minY
            zones.append(HotZone(kind: .hotCorner, rect: CGRect(x: x, y: y, width: s, height: s), detail: "已配置触发角，拖动胶囊经过时可能误触发"))
        }

        if environment.stageManagerEnabled {
            zones.append(HotZone(
                kind: .stageManagerStrip,
                rect: CGRect(x: visibleFrame.minX, y: visibleFrame.minY, width: stageManagerWidth, height: visibleFrame.height),
                detail: "台前调度开启时左侧会显示最近应用条"
            ))
        }
        return zones
    }

    public static func bannerColumn(visibleFrame: CGRect) -> CGRect {
        CGRect(
            x: visibleFrame.maxX - bannerColumnWidth,
            y: visibleFrame.maxY - bannerColumnHeight,
            width: bannerColumnWidth,
            height: bannerColumnHeight
        )
    }

    /// Zones that intersect `rect`.
    public static func conflicts(of rect: CGRect, in zones: [HotZone]) -> [HotZone] {
        zones.filter { $0.rect.intersects(rect) }
    }

    /// Zones whose rect lies within `distance` points of `rect` (proximity is
    /// what matters for mis-clicks and visual crowding, not only overlap).
    public static func neighbours(of rect: CGRect, in zones: [HotZone], within distance: CGFloat) -> [HotZone] {
        let grown = rect.insetBy(dx: -distance, dy: -distance)
        return zones.filter { $0.rect.intersects(grown) }
    }
}
