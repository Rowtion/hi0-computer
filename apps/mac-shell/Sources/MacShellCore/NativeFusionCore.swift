import Foundation

/// Screen corner where the floating Hi0 Native Fusion Spirit Orb + Dynamic Island docks.
/// Defaults to `.bottomRight` to stay clear of macOS top-right Siri / Control Center / Notification Center.
public enum FusionCorner: String, CaseIterable, Equatable, Sendable {
    case bottomRight = "bottom-right"
    case bottomLeft = "bottom-left"
    case topLeft = "top-left"
    case topRight = "top-right"

    public static func parse(_ raw: String?) -> FusionCorner {
        guard let raw else { return .bottomRight }
        let normalized = raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        return FusionCorner(rawValue: normalized) ?? .bottomRight
    }
}

public enum FusionWindowKind: String, Equatable, Sendable {
    case artifact
    case browser
    case wayland
    case panel
    case settings
    case classic

    public static func parse(_ raw: String?) -> FusionWindowKind {
        guard let raw else { return .artifact }
        return FusionWindowKind(rawValue: raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()) ?? .artifact
    }
}

public struct FusionRect: Equatable, Sendable {
    public let x: Double
    public let y: Double
    public let width: Double
    public let height: Double

    public init(x: Double, y: Double, width: Double, height: Double) {
        self.x = x
        self.y = y
        self.width = width
        self.height = height
    }
}

/// Decides whether the macOS Keychain CLI vault helper should be advertised to `wland-hub`.
///
/// Ad-hoc signed (`codesign --sign -`) local development builds change CDHash on every compile,
/// causing legacy macOS Login Keychain ACL checks to pop a blocking password dialog on launch.
/// Only Apple Developer-signed binaries (having a non-empty 10-char TeamIdentifier) or explicit
/// `HI0_FORCE_MACOS_KEYCHAIN=1` enable the Keychain helper; unsigned/ad-hoc builds cleanly use
/// Hub's built-in `0600` AES-256-GCM `encrypted-vault` with zero OS password prompts.
public func shouldEnableMacKeychainVaultHelper(
    teamIdentifier: String?,
    forceEnvValue: String?
) -> Bool {
    if let force = forceEnvValue?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(),
       force == "1" || force == "true" || force == "yes" {
        return true
    }
    guard let team = teamIdentifier?.trimmingCharacters(in: .whitespacesAndNewlines),
          !team.isEmpty else {
        return false
    }
    return true
}

/// Native Fusion (floating corner orb + native windows) is the default macOS desktop mode
/// unless `HI0_CLASSIC_WINDOW=1` is explicitly requested.
public func shouldLaunchNativeFusion(env: [String: String]) -> Bool {
    let classic = (env["HI0_CLASSIC_WINDOW"] ?? "")
        .trimmingCharacters(in: .whitespacesAndNewlines)
        .lowercased()
    return !(classic == "1" || classic == "true" || classic == "yes")
}

/// Computes the exact macOS AppKit (bottom-left origin) screen frame for the transparent
/// borderless orb panel so it tightly wraps the visible orb/capsule/live-viewport with zero
/// dead click-blocking area and respects macOS top-right Siri/Notification Center clearance.
public func computeOrbPanelFrame(
    visibleFrame: FusionRect,
    corner: FusionCorner,
    contentWidth: Double,
    contentHeight: Double,
    edgeInset: Double = 18,
    topRightExtraClearance: Double = 16
) -> FusionRect {
    let maxW = max(120, visibleFrame.width - edgeInset * 2)
    let maxH = max(120, visibleFrame.height - edgeInset * 2)
    let w = min(max(contentWidth, 88), maxW)
    let h = min(max(contentHeight, 88), maxH)

    let x: Double
    let y: Double
    switch corner {
    case .bottomRight:
        x = visibleFrame.x + visibleFrame.width - w - edgeInset
        y = visibleFrame.y + edgeInset
    case .bottomLeft:
        x = visibleFrame.x + edgeInset
        y = visibleFrame.y + edgeInset
    case .topLeft:
        x = visibleFrame.x + edgeInset
        y = visibleFrame.y + visibleFrame.height - h - edgeInset
    case .topRight:
        x = visibleFrame.x + visibleFrame.width - w - edgeInset
        y = visibleFrame.y + visibleFrame.height - h - (edgeInset + topRightExtraClearance)
    }

    let clampedX = max(visibleFrame.x + 8, min(x, visibleFrame.x + visibleFrame.width - w - 8))
    let clampedY = max(visibleFrame.y + 8, min(y, visibleFrame.y + visibleFrame.height - h - 8))
    return FusionRect(x: clampedX, y: clampedY, width: w, height: h)
}

/// Formats every Hi0 native window title with the `✦` identity badge + role suffix so users
/// never confuse Hi0 isolated windows with host Chrome or host Terminal windows.
public func formatFusionWindowTitle(
    kind: FusionWindowKind,
    rawTitle: String,
    locale: String
) -> String {
    let trimmed = rawTitle.trimmingCharacters(in: .whitespacesAndNewlines)
    let isZh = locale.lowercased().hasPrefix("zh")

    let stripped: String
    if trimmed.hasPrefix("✦ ") {
        stripped = String(trimmed.dropFirst(2)).trimmingCharacters(in: .whitespacesAndNewlines)
    } else if trimmed.hasPrefix("✦") {
        stripped = String(trimmed.dropFirst(1)).trimmingCharacters(in: .whitespacesAndNewlines)
    } else {
        stripped = trimmed
    }

    let role: String
    let fallback: String
    switch kind {
    case .browser:
        role = isZh ? "浏览器" : "Browser"
        fallback = isZh ? "Hi0 隔离浏览器" : "Hi0 Isolated Browser"
    case .artifact:
        role = "Hi0"
        fallback = isZh ? "Hi0 作品" : "Hi0 Artifact"
    case .wayland:
        role = isZh ? "隔离应用" : "Isolated App"
        fallback = isZh ? "Hi0 车间应用" : "Hi0 Workshop App"
    case .panel:
        role = "Hi0"
        fallback = isZh ? "Hi0" : "Hi0"
    case .settings:
        return isZh ? "✦ Hi0 设置" : "✦ Hi0 Settings"
    case .classic:
        return stripped.isEmpty ? "Hi0 Computer" : stripped
    }

    let base = stripped.isEmpty ? fallback : stripped
    if base.hasSuffix("· \(role)") || base.hasSuffix("· Hi0") {
        return "✦ \(base)"
    }
    return "✦ \(base) · \(role)"
}

/// Policy for releasing the Layer-3 on-demand Command/Library/Settings panel WKWebView
/// after it stays hidden past the grace interval (reclaims WebContent RAM).
public enum FusionPanelGracePolicy {
    public static let defaultHiddenUnloadDelaySeconds: TimeInterval = 60.0

    public static func shouldUnloadPanel(isVisible: Bool, hiddenDurationSeconds: TimeInterval) -> Bool {
        guard !isVisible else { return false }
        return hiddenDurationSeconds >= defaultHiddenUnloadDelaySeconds
    }
}
