import CoreGraphics

/// Screen corner the floating capsule docks to.
///
/// All geometry in this file uses AppKit screen coordinates (origin at the
/// bottom-left of the primary display, y grows upward) so values can be fed
/// straight into `NSWindow.setFrame`.
public enum Corner: String, CaseIterable, Codable, Sendable {
    case topLeft
    case topRight
    case bottomLeft
    case bottomRight

    public var isTop: Bool { self == .topLeft || self == .topRight }
    public var isLeft: Bool { self == .topLeft || self == .bottomLeft }

    public var displayName: String {
        switch self {
        case .topLeft: return "左上"
        case .topRight: return "右上"
        case .bottomLeft: return "左下"
        case .bottomRight: return "右下"
        }
    }
}

/// How the capsule avoids the macOS notification banner column when docked
/// top-right. This is a tuning knob for the four-corner field test.
public enum TopRightAvoidance: String, CaseIterable, Codable, Sendable {
    /// Sit flush in the corner (accept overlap with notification banners).
    case none
    /// Drop below the notification banner column.
    case dropBelowBanners
    /// Shift left of the notification banner column.
    case shiftLeftOfBanners

    public var displayName: String {
        switch self {
        case .none: return "贴角（不避让）"
        case .dropBelowBanners: return "下移避开通知横幅"
        case .shiftLeftOfBanners: return "左移避开通知横幅"
        }
    }
}

public struct CornerMargins: Equatable, Sendable {
    public var horizontal: CGFloat
    public var vertical: CGFloat

    public init(horizontal: CGFloat = 14, vertical: CGFloat = 10) {
        self.horizontal = horizontal
        self.vertical = vertical
    }
}

/// Result of laying the capsule (and optional live viewport) into a corner.
public struct CornerPlacement: Equatable, Sendable {
    /// Screen-space frame of the capsule pill.
    public var capsule: CGRect
    /// Screen-space frame of the live viewport, if shown.
    public var viewport: CGRect?

    /// Smallest rect containing every visible element.
    public var union: CGRect {
        guard let viewport else { return capsule }
        return capsule.union(viewport)
    }
}

/// Where to draw a window snapshot inside the mini live viewport.
public enum FramingMath {
    /// - Parameters:
    ///   - imageSize: snapshot size.
    ///   - box: viewport size.
    ///   - fill: fill the box (cropping) instead of letterboxing.
    ///   - zoom: extra magnification on top of fill (≥ 1).
    ///   - focus: normalized (0…1, top-left origin) point to keep centred,
    ///     typically the agent cursor. `nil` frames the top of the page.
    /// - Returns: rect in box coordinates (top-left origin) for the full image.
    public static func imageRect(imageSize: CGSize, box: CGSize, fill: Bool, zoom: CGFloat = 1, focus: CGPoint?) -> CGRect {
        guard imageSize.width > 0, imageSize.height > 0, box.width > 0, box.height > 0 else {
            return CGRect(origin: .zero, size: box)
        }
        let sx = box.width / imageSize.width
        let sy = box.height / imageSize.height
        if !fill {
            let s = min(sx, sy)
            let w = imageSize.width * s
            let h = imageSize.height * s
            return CGRect(x: (box.width - w) / 2, y: (box.height - h) / 2, width: w, height: h)
        }
        let s = max(sx, sy) * max(1, zoom)
        let w = imageSize.width * s
        let h = imageSize.height * s
        let f = focus ?? CGPoint(x: 0.5, y: 0)
        let x = min(0, max(box.width - w, box.width / 2 - f.x * w))
        let y = min(0, max(box.height - h, box.height / 2 - f.y * h))
        return CGRect(x: x, y: y, width: w, height: h)
    }
}

public enum CornerLayout {
    /// Nearest corner of `frame` to `point` (used when a drag ends).
    public static func nearestCorner(to point: CGPoint, in frame: CGRect) -> Corner {
        let left = point.x < frame.midX
        let top = point.y >= frame.midY
        switch (top, left) {
        case (true, true): return .topLeft
        case (true, false): return .topRight
        case (false, true): return .bottomLeft
        case (false, false): return .bottomRight
        }
    }

    /// Lays out the capsule against `corner` of `visibleFrame`.
    ///
    /// The capsule always hugs the screen edge; the viewport stacks on the
    /// inner side (below the capsule for top corners, above it for bottom
    /// corners) and is aligned to the same vertical screen edge so the pair
    /// reads as one object.
    public static func place(
        corner: Corner,
        visibleFrame: CGRect,
        capsuleSize: CGSize,
        viewportSize: CGSize?,
        gap: CGFloat = 8,
        margins: CornerMargins = CornerMargins(),
        topRightAvoidance: TopRightAvoidance = .none,
        bannerColumn: CGRect? = nil
    ) -> CornerPlacement {
        var anchor = visibleFrame.insetBy(dx: margins.horizontal, dy: margins.vertical)

        if corner == .topRight, let banner = bannerColumn {
            switch topRightAvoidance {
            case .none:
                break
            case .dropBelowBanners:
                anchor.size.height = max(0, banner.minY - margins.vertical - anchor.minY)
            case .shiftLeftOfBanners:
                anchor.size.width = max(0, banner.minX - margins.horizontal - anchor.minX)
            }
        }

        func alignX(_ width: CGFloat) -> CGFloat {
            corner.isLeft ? anchor.minX : anchor.maxX - width
        }

        let capsuleY = corner.isTop ? anchor.maxY - capsuleSize.height : anchor.minY
        let capsule = CGRect(x: alignX(capsuleSize.width), y: capsuleY, width: capsuleSize.width, height: capsuleSize.height)

        var viewport: CGRect?
        if let size = viewportSize {
            let y = corner.isTop ? capsule.minY - gap - size.height : capsule.maxY + gap
            viewport = CGRect(x: alignX(size.width), y: y, width: size.width, height: size.height)
        }
        return CornerPlacement(capsule: capsule, viewport: viewport)
    }
}
