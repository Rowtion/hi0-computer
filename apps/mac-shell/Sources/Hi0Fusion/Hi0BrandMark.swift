import AppKit
import SwiftUI

/// Exact Hi0 Computer brand mark from `apps/mac-shell/Sources/main.swift`
/// and `assets/hi0-mark-*.svg` (viewBox 132 132 760 760).
enum Hi0BrandMark {
    static func cgPath(in rect: CGRect) -> CGPath {
        let s = min(rect.width, rect.height) / 760.0
        let ox = rect.minX + (rect.width - 760.0 * s) * 0.5 - 132.0 * s
        let oy = rect.minY + (rect.height - 760.0 * s) * 0.5 - 132.0 * s
        var t = CGAffineTransform(translationX: ox, y: oy).scaledBy(x: s, y: s)

        let p = CGMutablePath()
        p.move(to: CGPoint(x: 452.5, y: 184.1))
        p.addCurve(to: CGPoint(x: 472.4, y: 181.9), control1: CGPoint(x: 458.6, y: 180.8), control2: CGPoint(x: 465.7, y: 180.1))
        p.addLine(to: CGPoint(x: 753.9, y: 259.7))
        p.addCurve(to: CGPoint(x: 773.0, y: 284.8), control1: CGPoint(x: 765.2, y: 262.8), control2: CGPoint(x: 773.0, y: 273.1))
        p.addLine(to: CGPoint(x: 773.0, y: 304.6))
        p.addCurve(to: CGPoint(x: 777.2, y: 310.3), control1: CGPoint(x: 773.0, y: 307.2), control2: CGPoint(x: 774.7, y: 309.5))
        p.addLine(to: CGPoint(x: 800.0, y: 317.6))
        p.addCurve(to: CGPoint(x: 814.0, y: 336.6), control1: CGPoint(x: 808.3, y: 320.2), control2: CGPoint(x: 814.0, y: 327.9))
        p.addLine(to: CGPoint(x: 814.0, y: 524.6))
        p.addCurve(to: CGPoint(x: 804.7, y: 542.6), control1: CGPoint(x: 814.0, y: 531.8), control2: CGPoint(x: 810.5, y: 538.5))
        p.addLine(to: CGPoint(x: 772.1, y: 565.5))
        p.addCurve(to: CGPoint(x: 770.0, y: 569.6), control1: CGPoint(x: 770.8, y: 566.4), control2: CGPoint(x: 770.0, y: 568.0))
        p.addLine(to: CGPoint(x: 770.0, y: 573.3))
        p.addCurve(to: CGPoint(x: 773.6, y: 578.1), control1: CGPoint(x: 770.0, y: 575.5), control2: CGPoint(x: 771.5, y: 577.5))
        p.addLine(to: CGPoint(x: 799.7, y: 585.8))
        p.addCurve(to: CGPoint(x: 814.0, y: 604.9), control1: CGPoint(x: 808.2, y: 588.3), control2: CGPoint(x: 814.0, y: 596.1))
        p.addLine(to: CGPoint(x: 814.0, y: 664.4))
        p.addCurve(to: CGPoint(x: 804.4, y: 682.5), control1: CGPoint(x: 814.0, y: 671.6), control2: CGPoint(x: 810.4, y: 678.4))
        p.addLine(to: CGPoint(x: 576.2, y: 838.0))
        p.addCurve(to: CGPoint(x: 554.1, y: 841.4), control1: CGPoint(x: 569.7, y: 842.4), control2: CGPoint(x: 561.6, y: 843.7))
        p.addLine(to: CGPoint(x: 227.1, y: 743.1))
        p.addCurve(to: CGPoint(x: 210.0, y: 720.2), control1: CGPoint(x: 217.0, y: 740.1), control2: CGPoint(x: 210.0, y: 730.8))
        p.addLine(to: CGPoint(x: 210.0, y: 695.0))
        p.addCurve(to: CGPoint(x: 216.3, y: 679.6), control1: CGPoint(x: 210.0, y: 689.2), control2: CGPoint(x: 212.3, y: 683.7))
        p.addLine(to: CGPoint(x: 296.7, y: 597.4))
        p.addCurve(to: CGPoint(x: 316.6, y: 591.2), control1: CGPoint(x: 301.9, y: 592.1), control2: CGPoint(x: 309.3, y: 589.8))
        p.addLine(to: CGPoint(x: 351.1, y: 597.9))
        p.addCurve(to: CGPoint(x: 355.2, y: 596.8), control1: CGPoint(x: 352.6, y: 598.2), control2: CGPoint(x: 354.1, y: 597.8))
        p.addCurve(to: CGPoint(x: 357.0, y: 592.9), control1: CGPoint(x: 356.4, y: 595.8), control2: CGPoint(x: 357.0, y: 594.4))
        p.addLine(to: CGPoint(x: 357.0, y: 584.7))
        p.addCurve(to: CGPoint(x: 353.5, y: 579.9), control1: CGPoint(x: 357.0, y: 582.5), control2: CGPoint(x: 355.6, y: 580.6))
        p.addLine(to: CGPoint(x: 320.5, y: 569.5))
        p.addCurve(to: CGPoint(x: 303.0, y: 545.7), control1: CGPoint(x: 310.1, y: 566.2), control2: CGPoint(x: 303.0, y: 556.6))
        p.addLine(to: CGPoint(x: 303.0, y: 278.4))
        p.addCurve(to: CGPoint(x: 315.7, y: 257.2), control1: CGPoint(x: 303.0, y: 269.5), control2: CGPoint(x: 307.9, y: 261.4))
        p.closeSubpath()

        // Barrel-curved CRT screen cutout
        p.move(to: CGPoint(x: 374.5, y: 322.8))
        p.addCurve(to: CGPoint(x: 572.5, y: 382.2), control1: CGPoint(x: 420.2, y: 328.0), control2: CGPoint(x: 526.8, y: 360.0))
        p.addCurve(to: CGPoint(x: 600.5, y: 418.6), control1: CGPoint(x: 589.9, y: 387.4), control2: CGPoint(x: 600.5, y: 401.2))
        p.addCurve(to: CGPoint(x: 600.5, y: 574.6), control1: CGPoint(x: 606.0, y: 453.7), control2: CGPoint(x: 606.0, y: 542.8))
        p.addCurve(to: CGPoint(x: 572.5, y: 594.2), control1: CGPoint(x: 600.5, y: 592.0), control2: CGPoint(x: 589.9, y: 599.4))
        p.addCurve(to: CGPoint(x: 374.5, y: 534.8), control1: CGPoint(x: 526.8, y: 589.0), control2: CGPoint(x: 420.2, y: 557.0))
        p.addCurve(to: CGPoint(x: 346.5, y: 498.4), control1: CGPoint(x: 357.1, y: 529.6), control2: CGPoint(x: 346.5, y: 515.8))
        p.addCurve(to: CGPoint(x: 346.5, y: 342.4), control1: CGPoint(x: 341.0, y: 463.3), control2: CGPoint(x: 341.0, y: 374.2))
        p.addCurve(to: CGPoint(x: 374.5, y: 322.8), control1: CGPoint(x: 346.5, y: 325.0), control2: CGPoint(x: 357.1, y: 317.6))
        p.closeSubpath()

        // Floppy slot cutout
        p.move(to: CGPoint(x: 318.3, y: 689.3))
        p.addCurve(to: CGPoint(x: 325.9, y: 687.3), control1: CGPoint(x: 320.3, y: 687.3), control2: CGPoint(x: 323.2, y: 686.5))
        p.addLine(to: CGPoint(x: 465.1, y: 729.1))
        p.addCurve(to: CGPoint(x: 469.6, y: 733.8), control1: CGPoint(x: 467.3, y: 729.8), control2: CGPoint(x: 469.0, y: 731.5))
        p.addCurve(to: CGPoint(x: 467.9, y: 740.0), control1: CGPoint(x: 470.1, y: 736.0), control2: CGPoint(x: 469.5, y: 738.4))
        p.addLine(to: CGPoint(x: 462.2, y: 745.9))
        p.addCurve(to: CGPoint(x: 454.6, y: 747.9), control1: CGPoint(x: 460.2, y: 747.9), control2: CGPoint(x: 457.3, y: 748.7))
        p.addLine(to: CGPoint(x: 315.4, y: 706.1))
        p.addCurve(to: CGPoint(x: 310.9, y: 701.4), control1: CGPoint(x: 313.2, y: 705.4), control2: CGPoint(x: 311.5, y: 703.7))
        p.addCurve(to: CGPoint(x: 312.6, y: 695.2), control1: CGPoint(x: 310.4, y: 699.2), control2: CGPoint(x: 311.0, y: 696.8))
        p.closeSubpath()

        // Power indicator cutout
        p.move(to: CGPoint(x: 559.2, y: 694.9))
        p.addCurve(to: CGPoint(x: 564.7, y: 693.5), control1: CGPoint(x: 560.6, y: 693.5), control2: CGPoint(x: 562.7, y: 692.9))
        p.addLine(to: CGPoint(x: 586.8, y: 700.1))
        p.addCurve(to: CGPoint(x: 590.6, y: 704.0), control1: CGPoint(x: 588.6, y: 700.6), control2: CGPoint(x: 590.1, y: 702.1))
        p.addCurve(to: CGPoint(x: 589.2, y: 709.2), control1: CGPoint(x: 591.1, y: 705.8), control2: CGPoint(x: 590.5, y: 707.8))
        p.addLine(to: CGPoint(x: 576.8, y: 721.9))
        p.addCurve(to: CGPoint(x: 571.3, y: 723.3), control1: CGPoint(x: 575.4, y: 723.3), control2: CGPoint(x: 573.3, y: 723.9))
        p.addLine(to: CGPoint(x: 549.2, y: 716.7))
        p.addCurve(to: CGPoint(x: 545.4, y: 712.8), control1: CGPoint(x: 547.4, y: 716.2), control2: CGPoint(x: 545.9, y: 714.7))
        p.addCurve(to: CGPoint(x: 546.8, y: 707.6), control1: CGPoint(x: 544.9, y: 711.0), control2: CGPoint(x: 545.5, y: 709.0))
        p.closeSubpath()

        // Two isometric pill eyes
        p.move(to: CGPoint(x: 432.0, y: 425.8))
        p.addLine(to: CGPoint(x: 432.0, y: 464.8))
        p.addCurve(to: CGPoint(x: 413.0, y: 478.1), control1: CGPoint(x: 432.0, y: 475.2), control2: CGPoint(x: 423.5, y: 481.2))
        p.addCurve(to: CGPoint(x: 394.0, y: 453.3), control1: CGPoint(x: 402.5, y: 474.9), control2: CGPoint(x: 394.0, y: 463.8))
        p.addLine(to: CGPoint(x: 394.0, y: 414.3))
        p.addCurve(to: CGPoint(x: 413.0, y: 401.1), control1: CGPoint(x: 394.0, y: 403.9), control2: CGPoint(x: 402.5, y: 397.9))
        p.addCurve(to: CGPoint(x: 432.0, y: 425.8), control1: CGPoint(x: 423.5, y: 404.2), control2: CGPoint(x: 432.0, y: 415.3))
        p.closeSubpath()

        p.move(to: CGPoint(x: 544.5, y: 459.5))
        p.addLine(to: CGPoint(x: 544.5, y: 498.5))
        p.addCurve(to: CGPoint(x: 525.5, y: 511.8), control1: CGPoint(x: 544.5, y: 509.0), control2: CGPoint(x: 536.0, y: 514.9))
        p.addCurve(to: CGPoint(x: 506.5, y: 487.1), control1: CGPoint(x: 515.0, y: 508.7), control2: CGPoint(x: 506.5, y: 497.6))
        p.addLine(to: CGPoint(x: 506.5, y: 448.1))
        p.addCurve(to: CGPoint(x: 525.5, y: 434.8), control1: CGPoint(x: 506.5, y: 437.6), control2: CGPoint(x: 515.0, y: 431.7))
        p.addCurve(to: CGPoint(x: 544.5, y: 459.5), control1: CGPoint(x: 536.0, y: 437.9), control2: CGPoint(x: 544.5, y: 449.0))
        p.closeSubpath()

        return p.copy(using: &t) ?? p
    }

    static func menuBarImage(standbyDot: Bool = false) -> NSImage {
        let size = NSSize(width: 18, height: 18)
        let image = NSImage(size: size, flipped: true) { rect in
            guard let ctx = NSGraphicsContext.current?.cgContext else { return false }
            ctx.saveGState()
            let markRect = standbyDot ? CGRect(x: 0.2, y: 0.2, width: 15.6, height: 15.6) : rect
            NSColor.black.setFill()
            ctx.addPath(cgPath(in: markRect))
            ctx.fillPath(using: .evenOdd)
            if standbyDot {
                // Subtle bottom-right standby indicator dot with a crisp cutout ring.
                let dotCenter = CGPoint(x: 14.8, y: 14.8)
                let haloRect = CGRect(x: dotCenter.x - 2.6, y: dotCenter.y - 2.6, width: 5.2, height: 5.2)
                ctx.setBlendMode(.clear)
                ctx.fillEllipse(in: haloRect)
                ctx.setBlendMode(.normal)
                let dotRect = CGRect(x: dotCenter.x - 1.85, y: dotCenter.y - 1.85, width: 3.7, height: 3.7)
                NSColor.black.withAlphaComponent(0.92).setFill()
                ctx.fillEllipse(in: dotRect)
            }
            ctx.restoreGState()
            return true
        }
        image.isTemplate = true
        return image
    }
}

struct Hi0MarkIcon: View {
    var size: CGFloat = 14
    var color: Color = .primary

    var body: some View {
        Canvas { ctx, sz in
            ctx.fill(Path(Hi0BrandMark.cgPath(in: CGRect(origin: .zero, size: sz))), with: .color(color), style: FillStyle(eoFill: true))
        }
        .frame(width: size, height: size)
    }
}
