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
    case computer
    case panel
    case settings
    case classic

    public static func parse(_ raw: String?) -> FusionWindowKind {
        guard let raw else { return .artifact }
        return FusionWindowKind(rawValue: raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()) ?? .artifact
    }

    public var parksOnClose: Bool {
        switch self {
        case .browser, .wayland, .computer:
            return true
        case .artifact, .panel, .settings, .classic:
            return false
        }
    }

    public var defaultSize: (width: Double, height: Double) {
        switch self {
        case .computer: return (1280, 800)
        case .browser: return (1220, 820)
        case .artifact: return (1120, 760)
        case .panel: return (1040, 700)
        case .wayland: return (980, 660)
        case .settings: return (880, 640)
        case .classic: return (1360, 880)
        }
    }
}

/// Resolves whether macOS should stay in `.regular` (Dock icon visible) or drop back to
/// `.accessory` (menu bar + floating orb only, Dock icon hidden) for Native Fusion windows.
public func shouldUseRegularActivationPolicyForFusion(
    hasVisibleNativeWindows: Bool,
    hasVisibleClassicWindow: Bool,
    isAccessoryUIElement: Bool
) -> Bool {
    if !isAccessoryUIElement { return true }
    return hasVisibleNativeWindows || hasVisibleClassicWindow
}

/// Decides whether the global corner Spirit Orb should auto-yield (temporarily hide)
/// while "Zero's Computer" (`.computer`) is the active foreground Key Window so it never
/// occludes the 16:10 desktop canvas or dock unless Live Duplex Voice is actively conversing.
public func shouldAutoHideOrbForActiveComputerWindow(
    isComputerWindowKey: Bool,
    isVoiceActive: Bool,
    isOrbInUserStandby: Bool
) -> Bool {
    guard !isOrbInUserStandby else { return false }
    return isComputerWindowKey && !isVoiceActive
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

public struct FusionPoint: Equatable, Sendable {
    public let x: Double
    public let y: Double

    public init(x: Double, y: Double) {
        self.x = x
        self.y = y
    }
}

/// Returns the screen corner closest to `point` inside macOS AppKit coordinates
/// (bottom-left origin, increasing Y upward). Exact center ties favor `.bottomRight`.
public func nearestFusionCorner(point: FusionPoint, visibleFrame: FusionRect) -> FusionCorner {
    let midX = visibleFrame.x + max(0, visibleFrame.width) * 0.5
    let midY = visibleFrame.y + max(0, visibleFrame.height) * 0.5
    let isRight = point.x >= midX
    let isTop = point.y > midY
    switch (isRight, isTop) {
    case (true, false):
        return .bottomRight
    case (false, false):
        return .bottomLeft
    case (false, true):
        return .topLeft
    case (true, true):
        return .topRight
    }
}

/// Bounds limits and anti-jitter coalescing policy for the floating Layer-1 Orb panel.
public enum FusionOrbBoundsPolicy {
    public static let minWidth: Double = 128.0
    public static let maxWidth: Double = 480.0
    public static let minHeight: Double = 128.0
    public static let maxHeight: Double = 640.0
    public static let sizeDeltaThreshold: Double = 1.5
    public static let heightCoalesceThreshold: Double = 6.0
}

public struct FusionOrbBoundsDecision: Equatable, Sendable {
    public let targetWidth: Double
    public let targetHeight: Double
    public let shouldUpdateFrame: Bool
    public let shouldAnimate: Bool

    public init(
        targetWidth: Double,
        targetHeight: Double,
        shouldUpdateFrame: Bool,
        shouldAnimate: Bool
    ) {
        self.targetWidth = targetWidth
        self.targetHeight = targetHeight
        self.shouldUpdateFrame = shouldUpdateFrame
        self.shouldAnimate = shouldAnimate
    }
}

/// Evaluates an incoming `setOrbBounds` request against the panel's current size, clamping to
/// generous 480x640 Live Viewport + subtitle headroom, ignoring updates during active drags,
/// and coalescing tiny height deltas (<= 6pt) so streaming captions never cause frame jitter.
public func evaluateOrbBoundsUpdate(
    currentWidth: Double,
    currentHeight: Double,
    requestedWidth: Double,
    requestedHeight: Double,
    cornerChanged: Bool,
    immediate: Bool,
    isInteractionLocked: Bool
) -> FusionOrbBoundsDecision {
    if isInteractionLocked {
        return FusionOrbBoundsDecision(
            targetWidth: currentWidth,
            targetHeight: currentHeight,
            shouldUpdateFrame: false,
            shouldAnimate: false
        )
    }

    let safeW = requestedWidth.isFinite ? requestedWidth : currentWidth
    let safeH = requestedHeight.isFinite ? requestedHeight : currentHeight
    let clampedW = ceil(max(FusionOrbBoundsPolicy.minWidth, min(safeW, FusionOrbBoundsPolicy.maxWidth)))
    let clampedH = ceil(max(FusionOrbBoundsPolicy.minHeight, min(safeH, FusionOrbBoundsPolicy.maxHeight)))

    let dw = abs(clampedW - currentWidth)
    let dh = abs(clampedH - currentHeight)

    if !cornerChanged && dw <= FusionOrbBoundsPolicy.sizeDeltaThreshold && dh <= FusionOrbBoundsPolicy.sizeDeltaThreshold {
        return FusionOrbBoundsDecision(
            targetWidth: currentWidth,
            targetHeight: currentHeight,
            shouldUpdateFrame: false,
            shouldAnimate: false
        )
    }

    // Coalesce tiny height-only deltas (<= 6pt) when not immediate to avoid 0.16s animation jitter
    // during streaming captions while bounding maximum drift to 6pt (well within the 68pt aura pad).
    if !cornerChanged && !immediate
        && dw <= FusionOrbBoundsPolicy.sizeDeltaThreshold
        && dh <= FusionOrbBoundsPolicy.heightCoalesceThreshold {
        return FusionOrbBoundsDecision(
            targetWidth: currentWidth,
            targetHeight: currentHeight,
            shouldUpdateFrame: false,
            shouldAnimate: false
        )
    }

    let shouldAnimate = !immediate && (
        cornerChanged
            || dw > FusionOrbBoundsPolicy.sizeDeltaThreshold
            || dh > FusionOrbBoundsPolicy.heightCoalesceThreshold
    )
    return FusionOrbBoundsDecision(
        targetWidth: clampedW,
        targetHeight: clampedH,
        shouldUpdateFrame: true,
        shouldAnimate: shouldAnimate
    )
}

/// Configurable on-device offline wake-word preset.
/// Defaults to `.lingHao` ("零号") to avoid phonetic collisions with Apple's "Hey Siri".
public enum FusionWakeWordOption: String, CaseIterable, Codable, Hashable, Sendable {
    case lingHao = "ling-hao"
    case zero = "zero"
    case hiZero = "hi-zero"

    public static let defaultOption: FusionWakeWordOption = .lingHao

    public var phrase: String {
        switch self {
        case .lingHao: return "零号"
        case .zero: return "Zero"
        case .hiZero: return "Hi Zero"
        }
    }

    public var contextualStrings: [String] {
        switch self {
        case .lingHao: return ["零号", "你好零号", "零号同学"]
        case .zero: return ["Zero", "零号"]
        case .hiZero: return ["Hi Zero", "Hey Zero", "你好零", "嗨零"]
        }
    }
}

/// Pure offline wake-word phrase matcher for on-device Apple Speech recognition transcripts.
public enum FusionWakeWordMatcher {
    private static let lingHaoCjkPhrases: [(needle: String, canonical: String)] = [
        ("零号", "零号"),
        ("0号", "零号"),
    ]

    private static let hiZeroEnglishPhrases: [(tokens: [String], canonical: String)] = [
        (["hi", "zero"], "hi zero"),
        (["hey", "zero"], "hey zero"),
        (["hi", "0"], "hi zero"),
        (["hey", "0"], "hey zero"),
    ]

    private static let hiZeroCjkPhrases: [(needle: String, canonical: String)] = [
        ("你好零", "你好零"),
        ("嗨零", "嗨零"),
        ("你好0", "你好零"),
        ("嗨0", "嗨零"),
    ]

    public static func normalizeTranscript(_ raw: String) -> String {
        let lowered = raw.lowercased()
        let cleaned = lowered.unicodeScalars.map { scalar -> Character in
            if CharacterSet.punctuationCharacters.contains(scalar)
                || CharacterSet.symbols.contains(scalar)
                || CharacterSet.whitespacesAndNewlines.contains(scalar) {
                return " "
            }
            return Character(scalar)
        }
        return String(cleaned)
            .split(whereSeparator: \.isWhitespace)
            .joined(separator: " ")
    }

    /// Returns the matched canonical wake phrase if `transcript` contains the active wake word
    /// preset (defaulting to low-collision `.lingHao` / "零号"), using whole-word matching for
    /// English phrases and space-insensitive matching for Chinese phrases.
    public static func matchPhrase(
        in transcript: String,
        option: FusionWakeWordOption = .defaultOption
    ) -> String? {
        let normalized = normalizeTranscript(transcript)
        guard !normalized.isEmpty else { return nil }

        let compact = normalized.replacingOccurrences(of: " ", with: "")
        switch option {
        case .lingHao:
            for entry in lingHaoCjkPhrases where compact.contains(entry.needle) {
                return entry.canonical
            }
            return nil

        case .zero:
            for entry in lingHaoCjkPhrases where compact.contains(entry.needle) {
                return entry.canonical
            }
            let tokens = normalized.split(separator: " ").map(String.init)
            if tokens.contains("zero") {
                return "zero"
            }
            return nil

        case .hiZero:
            for entry in hiZeroCjkPhrases where compact.contains(entry.needle) {
                return entry.canonical
            }
            let tokens = normalized.split(separator: " ").map(String.init)
            if tokens.count >= 2 {
                for entry in hiZeroEnglishPhrases {
                    let len = entry.tokens.count
                    guard tokens.count >= len else { continue }
                    for idx in 0...(tokens.count - len) {
                        if Array(tokens[idx..<(idx + len)]) == entry.tokens {
                            return entry.canonical
                        }
                    }
                }
            }
            return nil
        }
    }
}

/// Stateful cooldown and active-voice suppression gate for the offline wake-word controller.
public struct FusionWakeWordGate: Equatable, Sendable {
    public static let defaultCooldownSeconds: TimeInterval = 2.5

    public let cooldownSeconds: TimeInterval
    public var option: FusionWakeWordOption
    private var lastTriggerUptime: TimeInterval?

    public init(
        cooldownSeconds: TimeInterval = FusionWakeWordGate.defaultCooldownSeconds,
        option: FusionWakeWordOption = .defaultOption
    ) {
        self.cooldownSeconds = max(0, cooldownSeconds)
        self.option = option
    }

    public mutating func reset() {
        lastTriggerUptime = nil
    }

    /// Evaluates a speech transcript at monotonic `now`. Returns the matched canonical wake phrase
    /// only when Live Duplex Voice is inactive and the cooldown window has elapsed.
    public mutating func evaluate(
        transcript: String,
        now: TimeInterval,
        isVoiceActive: Bool
    ) -> String? {
        guard !isVoiceActive else { return nil }
        guard let matched = FusionWakeWordMatcher.matchPhrase(in: transcript, option: option) else {
            return nil
        }
        if let last = lastTriggerUptime, (now - last) < cooldownSeconds {
            return nil
        }
        lastTriggerUptime = now
        return matched
    }
}

/// Bounded security and size limits for native drag-and-drop onto the corner orb.
public enum FusionDropFilePolicy {
    public static let maxFiles: Int = 5
    public static let maxInlineBase64Bytes: Int = 8 * 1024 * 1024
    public static let maxTotalInlineBase64Bytes: Int = 16 * 1024 * 1024
    public static let maxPlainTextChars: Int = 32_768

    /// Classifies a dropped plain-text string: promotes single-line `http(s)://` URLs into the
    /// `url` slot, and truncates long text payloads safely to `maxPlainTextChars`.
    public static func classifyDroppedText(_ raw: String?) -> (url: String?, text: String?) {
        guard let raw else { return (nil, nil) }
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return (nil, nil) }

        if !trimmed.contains(where: \.isWhitespace),
           let parsed = URL(string: trimmed),
           let scheme = parsed.scheme?.lowercased(),
           (scheme == "http" || scheme == "https"),
           let host = parsed.host,
           !host.isEmpty {
            return (trimmed, nil)
        }

        if trimmed.count > maxPlainTextChars {
            return (nil, String(trimmed.prefix(maxPlainTextChars)))
        }
        return (nil, trimmed)
    }
}

/// Decides whether Hub startup status should be treated as requiring onboarding takeover.
/// When Native Fusion is active and an agent provider is already configured (`agentConfigured == true`)
/// or onboarding has completed, never falsely trigger classic onboarding takeover.
public func shouldTreatAsNeedsOnboarding(
    rawNeedsOnboarding: Bool,
    isNativeFusionEnabled: Bool,
    agentConfigured: Bool,
    onboardingCompleted: Bool
) -> Bool {
    guard rawNeedsOnboarding else { return false }
    if onboardingCompleted { return false }
    if isNativeFusionEnabled && agentConfigured { return false }
    return true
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

/// Formats Hi0 native window titles cleanly without symbol noise or technical jargon.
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

    switch kind {
    case .panel:
        return "Hi0"
    case .settings:
        return isZh ? "Hi0 设置" : "Hi0 Settings"
    case .computer:
        return isZh ? "Zero 的电脑" : "Zero's Computer"
    case .browser:
        let fallback = isZh ? "Hi0 浏览器" : "Hi0 Browser"
        if stripped.isEmpty || stripped == "Hi0 浏览器" || stripped == "Hi0 Browser" {
            return fallback
        }
        return stripped.hasSuffix("— Hi0") ? stripped : "\(stripped) — Hi0"
    case .artifact, .wayland:
        if stripped.isEmpty || stripped == "Hi0" {
            return "Hi0"
        }
        return stripped.hasSuffix("— Hi0") ? stripped : "\(stripped) — Hi0"
    case .classic:
        return stripped.isEmpty ? "Hi0" : stripped
    }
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

/// Zero-permission macOS system file-drag detector.
/// Tracks `NSPasteboard(name: .drag).changeCount` while the primary mouse button is held down
/// and checks only public pasteboard UTI type names (`public.file-url` / `NSFilenamesPboardType`,
/// never reading contents) so dragging real files in Finder/Desktop/IDEs auto-expands the corner
/// Spirit Orb, while dragging web/Electron links, browser tabs, text, or UI widgets stays quiet.
public struct FusionSystemDragDetector: Equatable, Sendable {
    public static let fileDragPasteboardTypes: Set<String> = [
        "public.file-url",
        "NSFilenamesPboardType",
    ]

    /// Returns true only when the drag pasteboard advertises a real file payload.
    public static func isFileDrag(pasteboardTypes: [String]) -> Bool {
        pasteboardTypes.contains { fileDragPasteboardTypes.contains($0) }
    }

    private var baselineDragCount: Int?
    public private(set) var isActive: Bool = false

    public init() {}

    /// Samples current mouse/pasteboard state and returns the new active state only on transitions.
    /// `dragPasteboardTypes` is evaluated lazily only when `dragPasteboardChangeCount` changes while
    /// the primary button is held down. If `types` is transiently empty (e.g. between `clearContents`
    /// and `addTypes`), the baseline is held so the next tick still sees the populated drag types.
    public mutating func sample(
        leftMouseDown: Bool,
        dragPasteboardChangeCount: Int,
        isOrbSelfDragging: Bool,
        dragPasteboardTypes: () -> [String]
    ) -> Bool? {
        if !leftMouseDown {
            baselineDragCount = dragPasteboardChangeCount
            if isActive {
                isActive = false
                return false
            }
            return nil
        }

        guard let baseline = baselineDragCount else {
            baselineDragCount = dragPasteboardChangeCount
            return nil
        }

        if isOrbSelfDragging {
            if isActive {
                isActive = false
                return false
            }
            return nil
        }

        if !isActive && dragPasteboardChangeCount != baseline {
            let types = dragPasteboardTypes()
            guard !types.isEmpty else {
                return nil
            }
            baselineDragCount = dragPasteboardChangeCount
            guard Self.isFileDrag(pasteboardTypes: types) else {
                return nil
            }
            isActive = true
            return true
        }
        return nil
    }

    public mutating func reset() {
        baselineDragCount = nil
        isActive = false
    }
}
