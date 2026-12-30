import AppKit
import FusionCore
import SwiftUI

extension Color {
    init(hex: String) {
        let clean = hex.trimmingCharacters(in: .whitespacesAndNewlines).replacingOccurrences(of: "#", with: "")
        let full = clean.count == 3 ? clean.map { "\($0)\($0)" }.joined() : clean
        let value = UInt64(full, radix: 16) ?? 0x07080D
        self.init(
            red: Double((value >> 16) & 0xFF) / 255.0,
            green: Double((value >> 8) & 0xFF) / 255.0,
            blue: Double(value & 0xFF) / 255.0
        )
    }

    static func perceivedLuma(hex: String) -> Double {
        let clean = hex.trimmingCharacters(in: .whitespacesAndNewlines).replacingOccurrences(of: "#", with: "")
        let full = clean.count == 3 ? clean.map { "\($0)\($0)" }.joined() : clean
        let value = UInt64(full, radix: 16) ?? 0
        let r = Double((value >> 16) & 0xFF) / 255.0
        let g = Double((value >> 8) & 0xFF) / 255.0
        let b = Double(value & 0xFF) / 255.0
        return 0.2126 * r + 0.7152 * g + 0.0722 * b
    }
}

/// Visual tokens synced with `packages/design-system/tokens.json` (Hi0 HIG v2.0:
/// Cloud light × Abyss / Dark Obsidian × Switch 2 Iridescent × Salt-Lake Cyan).
enum Theme {
    /// 盐湖青 (`tokens.json` dark.terminal.ansi.regular6 `#4FD1D9` / bright6 `#7CE5EC`).
    static let saltLake = Color(hex: "#4FD1D9")
    static let saltLakeBright = Color(hex: "#7CE5EC")
    static let saltLakeDeep = Color(hex: "#0E7C86")
    static let saltLakeNS = NSColor(srgbRed: 0.31, green: 0.82, blue: 0.85, alpha: 1)
    static let saltLakeDeepNS = NSColor(srgbRed: 0.055, green: 0.486, blue: 0.525, alpha: 1)

    /// Hi0 HIG accent (`#2474DB` / `#58A0F8`).
    static let accent = Color(hex: "#2474DB")
    static let accentBright = Color(hex: "#58A0F8")

    /// Switch 2 signature iridescent stops from `tokens.json`.
    static let iridescent: [Color] = [
        Color(hex: "#42b9ff"),
        Color(hex: "#7f9cff"),
        Color(hex: "#d78bf9"),
        Color(hex: "#f89ec4"),
        Color(hex: "#66d2ff"),
    ]

    /// Handoff / yielded tokens from `tokens.json` (`dark.handoff`).
    static let amber = Color(hex: "#FBBF24")
    static let amberInk = Color(hex: "#FEF3C7")
    static let amberNS = NSColor(srgbRed: 0.984, green: 0.749, blue: 0.141, alpha: 1)
    static let doneGreen = Color(hex: "#34D399")

    /// L3 error override coral red (`#F06A6A`).
    static let errorRed = Color(hex: "#F06A6A")
    static let errorRedInk = Color(hex: "#FEE2E2")
    static let errorRedNS = NSColor(srgbRed: 0.941, green: 0.416, blue: 0.416, alpha: 1)

    /// L1 3-task ring slot colors (`DESKTOP_TASK_SLOT_COLORS`: `#4FD1D9`, `#58A0F8`, `#B084F8`).
    static let slotCyan = Color(hex: "#4FD1D9")
    static let slotBlue = Color(hex: "#58A0F8")
    static let slotLavender = Color(hex: "#B084F8")
    static let slotColors: [Color] = [slotCyan, slotBlue, slotLavender]

    static func slotColor(_ slot: OrbTaskSlot) -> Color {
        slotColors[slot.index]
    }

    /// Dark Obsidian capsule shell (`tokens.json` `scopes.darkObsidian`).
    static let obsidianTop = Color(hex: "#11161F")
    static let obsidianBottom = Color(hex: "#090B10")
    static let obsidianInk = Color(hex: "#EEF3F9")
    static let obsidianSecondary = Color(hex: "#92A2B4")
    static let obsidianRim = Color(red: 0.77, green: 0.89, blue: 0.97)

    /// Handoff warm obsidian gradient (`tokens.json` `dark.handoff.barBg`).
    static let handoffTop = Color(hex: "#17140E")
    static let handoffBottom = Color(hex: "#0B0A09")

    /// Cloud light capsule shell (`tokens.json` `themes.light`).
    static let cloudTop = Color(hex: "#FFFFFF")
    static let cloudBottom = Color(hex: "#F4F5F8")
    static let cloudInk = Color(hex: "#111318")
    static let cloudSecondary = Color(hex: "#525866")

    static let capsuleHeight: CGFloat = 58
    static let orbSize: CGFloat = 58
    /// Transparent padding around the capsule canvas so drop shadows & 1.86x orb mist/rings never clip.
    static let canvasPadding: CGFloat = 34
}

enum CapsuleSurface: String, CaseIterable, Codable {
    /// Hi0 Dark Obsidian (`scopes.darkObsidian` — works universally on white & dark).
    case obsidian
    /// Hi0 Cloud White (`themes.light` — matte porcelain with crisp dark outer hairline).
    case cloud
    /// Follow macOS system light/dark appearance.
    case auto

    var displayName: String {
        switch self {
        case .obsidian: return "深海黑曜（默认）"
        case .cloud: return "亮色云感"
        case .auto: return "跟随系统深浅"
        }
    }

    func resolvedDark(systemIsDark: Bool) -> Bool {
        switch self {
        case .obsidian: return true
        case .cloud: return false
        case .auto: return systemIsDark
        }
    }
}

enum BorderStyle: String, CaseIterable, Codable {
    /// High-contrast dual hairline (dark outer + luminous inner rim + grounded shadow),
    /// readable over pure white pages, dark IDEs, and saturated media.
    case physical
    /// Single faint hairline, for A/B comparison in the field test.
    case subtle

    var displayName: String {
        switch self {
        case .physical: return "高对比物理描边"
        case .subtle: return "极简细描边（对照组）"
        }
    }
}

struct PhysicalBorder: ViewModifier {
    var cornerRadius: CGFloat
    var style: BorderStyle
    var isDark: Bool = true
    var accentRim: Color? = nil

    func body(content: Content) -> some View {
        let shape = RoundedRectangle(cornerRadius: cornerRadius, style: .continuous)
        switch style {
        case .physical:
            let innerRim = accentRim ?? (isDark ? Theme.obsidianRim.opacity(0.20) : Color.white.opacity(0.95))
            let outerRim = isDark ? Color.black.opacity(0.86) : Color(hex: "#111318").opacity(0.32)
            content
                .clipShape(shape)
                .overlay(shape.inset(by: 0.75).strokeBorder(innerRim, lineWidth: 1))
                .overlay(shape.strokeBorder(outerRim, lineWidth: 1))
                .shadow(color: .black.opacity(isDark ? 0.46 : 0.18), radius: 14, x: 0, y: 7)
                .shadow(color: .black.opacity(isDark ? 0.30 : 0.12), radius: 2, x: 0, y: 1)
        case .subtle:
            content
                .clipShape(shape)
                .overlay(shape.strokeBorder(isDark ? Color.white.opacity(0.10) : Color.black.opacity(0.10), lineWidth: 0.5))
        }
    }
}

extension View {
    func physicalBorder(cornerRadius: CGFloat, style: BorderStyle, isDark: Bool = true, accentRim: Color? = nil) -> some View {
        modifier(PhysicalBorder(cornerRadius: cornerRadius, style: style, isDark: isDark, accentRim: accentRim))
    }
}

/// Exact multiplayer Agent Cursor outline from `AgentPointerOverlay.tsx`:
/// `d="M2.2 1.8L17.4 11.4L10.3 12.7L7.3 19.6L2.2 1.8Z"` (viewBox 0 0 20 22,
/// shifted so the tip `(2.2, 1.8)` sits at `(0, 0)`).
enum AgentCursorGeometry {
    static let unitPoints: [CGPoint] = [
        CGPoint(x: 0.000, y: 0.000),
        CGPoint(x: 0.760, y: 0.480),
        CGPoint(x: 0.405, y: 0.545),
        CGPoint(x: 0.255, y: 0.890),
    ]

    static func cgPath(size: CGFloat, flipped: Bool) -> CGPath {
        let path = CGMutablePath()
        let pts = unitPoints.map { CGPoint(x: $0.x * size, y: (flipped ? $0.y : -$0.y) * size) }
        path.move(to: pts[0])
        for pt in pts.dropFirst() {
            path.addLine(to: pt)
        }
        path.closeSubpath()
        return path
    }
}

struct AgentCursorShape: Shape {
    func path(in rect: CGRect) -> Path {
        var p = Path()
        let pts = AgentCursorGeometry.unitPoints.map { CGPoint(x: rect.minX + $0.x * rect.width, y: rect.minY + $0.y * rect.height) }
        p.move(to: pts[0])
        for pt in pts.dropFirst() {
            p.addLine(to: pt)
        }
        p.closeSubpath()
        return p
    }
}

/// SwiftUI rendering of the real Hi0 Agent Cursor (used in the mini live viewport).
struct AgentCursorGlyph: View {
    var size: CGFloat
    var tint: Color = Theme.saltLake

    var body: some View {
        AgentCursorShape()
            .fill(LinearGradient(colors: [tint, Theme.saltLakeDeep], startPoint: .topLeading, endPoint: .bottomTrailing))
            .overlay(AgentCursorShape().stroke(Color.white, style: StrokeStyle(lineWidth: max(1.1, size / 11), lineJoin: .round)))
            .overlay(AgentCursorShape().stroke(Color.black.opacity(0.45), style: StrokeStyle(lineWidth: 0.5, lineJoin: .round)).padding(-0.4))
            .frame(width: size, height: size)
            .shadow(color: Color.black.opacity(0.38), radius: 2.5, x: 0, y: 1.5)
    }
}
