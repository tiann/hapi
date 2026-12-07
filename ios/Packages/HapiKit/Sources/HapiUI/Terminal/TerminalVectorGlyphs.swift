import CoreGraphics
import CoreText
import Foundation

// MARK: - Whole-pixel CoreText Grid Metrics

/// Whole-pixel monospaced cell geometry measured from `CTFont` at the display scale.
public struct TerminalGridMetrics: Equatable, Sendable {
    public let fontSize: CGFloat
    public let scale: CGFloat
    public let cellWidth: CGFloat
    public let cellHeight: CGFloat
    public let baselineOffset: CGFloat
    public let underlineOffset: CGFloat
    public let underlineThickness: CGFloat

    public init(fontSize: CGFloat, scale: CGFloat = 2.0) {
        let clampedSize = max(9, min(28, fontSize))
        let safeScale = max(1, scale)
        self.fontSize = clampedSize
        self.scale = safeScale

        let font = Self.makeFont(size: clampedSize, bold: false, italic: false)
        let ascent = CTFontGetAscent(font)
        let descent = CTFontGetDescent(font)
        let leading = CTFontGetLeading(font)

        var glyph: CGGlyph = 0
        var char: UniChar = 0x004D // 'M'
        CTFontGetGlyphsForCharacters(font, &char, &glyph, 1)
        var advance = CGSize.zero
        CTFontGetAdvancesForGlyphs(font, .horizontal, &glyph, &advance, 1)
        let rawWidth = advance.width > 0 ? advance.width : clampedSize * 0.6

        // Snap cell dimensions to whole device pixels so adjacent rows/columns never
        // show subpixel seams on box-drawing lines or colored backgrounds.
        let lineHeightRaw = ascent + descent + max(leading, clampedSize * 0.14)
        self.cellWidth = ceil(rawWidth * safeScale) / safeScale
        self.cellHeight = ceil(lineHeightRaw * safeScale) / safeScale
        self.baselineOffset = ceil((ascent + (self.cellHeight - (ascent + descent)) * 0.45) * safeScale) / safeScale
        self.underlineOffset = max(1, ceil(descent * 0.45 * safeScale) / safeScale)
        self.underlineThickness = max(1 / safeScale, ceil(max(1.0, clampedSize / 14.0) * safeScale) / safeScale)
    }

    public func gridSize(for bounds: CGSize, horizontalInset: CGFloat = 6, verticalInset: CGFloat = 4) -> (cols: Int, rows: Int) {
        let usableW = max(0, bounds.width - horizontalInset * 2)
        let usableH = max(0, bounds.height - verticalInset * 2)
        let cols = max(20, Int(floor(usableW / max(1, cellWidth))))
        let rows = max(6, Int(floor(usableH / max(1, cellHeight))))
        return (cols, rows)
    }

    public static func makeFont(size: CGFloat, bold: Bool, italic: Bool) -> CTFont {
        let base = CTFontCreateUIFontForLanguage(.userFixedPitch, size, nil)
            ?? CTFontCreateWithName("Menlo" as CFString, size, nil)
        var traits: CTFontSymbolicTraits = []
        if bold { traits.insert(.traitBold) }
        if italic { traits.insert(.traitItalic) }
        guard !traits.isEmpty else { return base }
        return CTFontCreateCopyWithSymbolicTraits(base, size, nil, traits, traits) ?? base
    }
}

// MARK: - Crisp CGPath Vector Box Drawing & Block Elements

/// Renders Box Drawing (`U+2500...U+257F`) and Block Elements (`U+2580...U+259F`)
/// directly as pixel-snapped vector geometry, eliminating hairline seams in TUIs
/// (Claude Code Ink, Codex, Bubbletea, tmux, lazygit).
public enum TerminalVectorGlyphs {
    public static func canDraw(_ grapheme: String) -> Bool {
        guard grapheme.unicodeScalars.count == 1, let scalar = grapheme.unicodeScalars.first else {
            return false
        }
        let v = scalar.value
        return (0x2500...0x259F).contains(v)
    }

    /// Draws the vector glyph into `rect` (UIKit top-down coordinates). Returns `true` if drawn.
    @discardableResult
    public static func draw(
        _ grapheme: String,
        in rect: CGRect,
        color: CGColor,
        scale: CGFloat,
        context ctx: CGContext
    ) -> Bool {
        guard grapheme.unicodeScalars.count == 1, let scalar = grapheme.unicodeScalars.first else {
            return false
        }
        let v = scalar.value
        if (0x2580...0x259F).contains(v) {
            return drawBlockElement(v, in: rect, color: color, context: ctx)
        }
        if (0x2500...0x257F).contains(v) {
            return drawBoxDrawing(v, in: rect, color: color, scale: scale, context: ctx)
        }
        return false
    }

    // MARK: Block Elements (U+2580..U+259F)

    private static func drawBlockElement(_ v: UInt32, in rect: CGRect, color: CGColor, context ctx: CGContext) -> Bool {
        ctx.saveGState()
        defer { ctx.restoreGState() }
        ctx.setFillColor(color)

        let x = rect.minX, y = rect.minY, w = rect.width, h = rect.height

        switch v {
        case 0x2580: // ▀ Upper half
            ctx.fill(CGRect(x: x, y: y, width: w, height: h * 0.5))
        case 0x2581...0x2588: // ▁..█ Lower 1/8..8/8
            let frac = CGFloat(v - 0x2580) / 8.0
            let bh = h * frac
            ctx.fill(CGRect(x: x, y: y + h - bh, width: w, height: bh))
        case 0x2589...0x258F: // ▉..▏ Left 7/8..1/8
            let frac = CGFloat(0x2590 - v) / 8.0
            ctx.fill(CGRect(x: x, y: y, width: w * frac, height: h))
        case 0x2590: // ▐ Right half
            ctx.fill(CGRect(x: x + w * 0.5, y: y, width: w * 0.5, height: h))
        case 0x2591: // ░ Light shade
            ctx.setAlpha(0.25); ctx.fill(rect)
        case 0x2592: // ▒ Medium shade
            ctx.setAlpha(0.50); ctx.fill(rect)
        case 0x2593: // ▓ Dark shade
            ctx.setAlpha(0.75); ctx.fill(rect)
        case 0x2594: // ▔ Upper 1/8
            ctx.fill(CGRect(x: x, y: y, width: w, height: h / 8.0))
        case 0x2595: // ▕ Right 1/8
            ctx.fill(CGRect(x: x + w * 7.0 / 8.0, y: y, width: w / 8.0, height: h))
        case 0x2596...0x259F: // Quadrant blocks
            let hw = w * 0.5, hh = h * 0.5
            let ul = CGRect(x: x, y: y, width: hw, height: hh)
            let ur = CGRect(x: x + hw, y: y, width: hw, height: hh)
            let ll = CGRect(x: x, y: y + hh, width: hw, height: hh)
            let lr = CGRect(x: x + hw, y: y + hh, width: hw, height: hh)
            switch v {
            case 0x2596: ctx.fill(ll)
            case 0x2597: ctx.fill(lr)
            case 0x2598: ctx.fill(ul)
            case 0x2599: ctx.fill([ul, ll, lr])
            case 0x259A: ctx.fill([ul, lr])
            case 0x259B: ctx.fill([ul, ur, ll])
            case 0x259C: ctx.fill([ul, ur, lr])
            case 0x259D: ctx.fill(ur)
            case 0x259E: ctx.fill([ur, ll])
            case 0x259F: ctx.fill([ur, ll, lr])
            default: return false
            }
        default:
            return false
        }
        return true
    }

    // MARK: Box Drawing (U+2500..U+257F)

    private enum Arm: UInt8 {
        case none = 0
        case light = 1
        case heavy = 2
        case double = 3
    }

    private static func drawBoxDrawing(
        _ v: UInt32,
        in rect: CGRect,
        color: CGColor,
        scale: CGFloat,
        context ctx: CGContext
    ) -> Bool {
        let s = max(1, scale)
        func snap(_ val: CGFloat) -> CGFloat { round(val * s) / s }

        let light = max(1 / s, snap(max(1.0, rect.width * 0.12)))
        let heavy = max(light * 2, snap(max(2.0, rect.width * 0.24)))
        let midX = snap(rect.midX)
        let midY = snap(rect.midY)

        ctx.saveGState()
        defer { ctx.restoreGState() }
        ctx.setStrokeColor(color)
        ctx.setFillColor(color)
        ctx.setLineCap(.butt)
        ctx.setLineJoin(.miter)

        // Rounded corners used heavily by Claude Code / Ink / Bubbletea (`╭ ╮ ╯ ╰`).
        if (0x256D...0x2570).contains(v) {
            let r = min(rect.width, rect.height) * 0.45
            let path = CGMutablePath()
            switch v {
            case 0x256D: // ╭ down + right
                path.move(to: CGPoint(x: rect.maxX, y: midY))
                path.addArc(tangent1End: CGPoint(x: midX, y: midY), tangent2End: CGPoint(x: midX, y: rect.maxY), radius: r)
                path.addLine(to: CGPoint(x: midX, y: rect.maxY))
            case 0x256E: // ╮ down + left
                path.move(to: CGPoint(x: rect.minX, y: midY))
                path.addArc(tangent1End: CGPoint(x: midX, y: midY), tangent2End: CGPoint(x: midX, y: rect.maxY), radius: r)
                path.addLine(to: CGPoint(x: midX, y: rect.maxY))
            case 0x256F: // ╯ up + left
                path.move(to: CGPoint(x: rect.minX, y: midY))
                path.addArc(tangent1End: CGPoint(x: midX, y: midY), tangent2End: CGPoint(x: midX, y: rect.minY), radius: r)
                path.addLine(to: CGPoint(x: midX, y: rect.minY))
            case 0x2570: // ╰ up + right
                path.move(to: CGPoint(x: rect.maxX, y: midY))
                path.addArc(tangent1End: CGPoint(x: midX, y: midY), tangent2End: CGPoint(x: midX, y: rect.minY), radius: r)
                path.addLine(to: CGPoint(x: midX, y: rect.minY))
            default:
                break
            }
            ctx.setLineWidth(light)
            ctx.addPath(path)
            ctx.strokePath()
            return true
        }

        // Diagonals `╱ ╲ ╳`
        if (0x2571...0x2573).contains(v) {
            ctx.setLineWidth(light)
            if v == 0x2571 || v == 0x2573 {
                ctx.move(to: CGPoint(x: rect.minX, y: rect.maxY))
                ctx.addLine(to: CGPoint(x: rect.maxX, y: rect.minY))
            }
            if v == 0x2572 || v == 0x2573 {
                ctx.move(to: CGPoint(x: rect.minX, y: rect.minY))
                ctx.addLine(to: CGPoint(x: rect.maxX, y: rect.maxY))
            }
            ctx.strokePath()
            return true
        }

        // Dashed horizontal / vertical lines (`┄ ┅ ┆ ┇ ┈ ┉ ┊ ┋ ╌ ╍ ╎ ╏`)
        if (0x2504...0x250B).contains(v) || (0x254C...0x254F).contains(v) {
            let isHeavy = (v == 0x2505 || v == 0x2507 || v == 0x2509 || v == 0x250B || v == 0x254D || v == 0x254F)
            let isVertical = (v == 0x2506 || v == 0x2507 || v == 0x250A || v == 0x250B || v == 0x254E || v == 0x254F)
            let dashes = (v >= 0x254C) ? 2 : ((v >= 0x2508) ? 4 : 3)
            let thick = isHeavy ? heavy : light
            let total = isVertical ? rect.height : rect.width
            let step = total / CGFloat(dashes)
            let seg = max(1 / s, step * 0.6)
            for i in 0..<dashes {
                let offset = CGFloat(i) * step + (step - seg) * 0.5
                if isVertical {
                    ctx.fill(CGRect(x: midX - thick * 0.5, y: rect.minY + offset, width: thick, height: seg))
                } else {
                    ctx.fill(CGRect(x: rect.minX + offset, y: midY - thick * 0.5, width: seg, height: thick))
                }
            }
            return true
        }

        guard let (left, right, up, down) = arms(for: v) else {
            return false
        }

        let gap = max(light * 1.5, snap(rect.width * 0.18))

        // Draw arm segments cleanly with pixel-snapped fill rectangles (zero antialias fuzz!).
        func drawHoriz(from x0: CGFloat, to x1: CGFloat, arm: Arm) {
            switch arm {
            case .none: break
            case .light:
                ctx.fill(CGRect(x: x0, y: midY - light * 0.5, width: x1 - x0, height: light))
            case .heavy:
                ctx.fill(CGRect(x: x0, y: midY - heavy * 0.5, width: x1 - x0, height: heavy))
            case .double:
                ctx.fill(CGRect(x: x0, y: midY - gap - light * 0.5, width: x1 - x0, height: light))
                ctx.fill(CGRect(x: x0, y: midY + gap - light * 0.5, width: x1 - x0, height: light))
            }
        }

        func drawVert(from y0: CGFloat, to y1: CGFloat, arm: Arm) {
            switch arm {
            case .none: break
            case .light:
                ctx.fill(CGRect(x: midX - light * 0.5, y: y0, width: light, height: y1 - y0))
            case .heavy:
                ctx.fill(CGRect(x: midX - heavy * 0.5, y: y0, width: heavy, height: y1 - y0))
            case .double:
                ctx.fill(CGRect(x: midX - gap - light * 0.5, y: y0, width: light, height: y1 - y0))
                ctx.fill(CGRect(x: midX + gap - light * 0.5, y: y0, width: light, height: y1 - y0))
            }
        }

        // Extend into the center junction so corners meet without a 1px notch.
        let centerHalfW: CGFloat = (up == .double || down == .double) ? (gap + light * 0.5)
            : ((up == .heavy || down == .heavy) ? heavy * 0.5 : light * 0.5)
        let centerHalfH: CGFloat = (left == .double || right == .double) ? (gap + light * 0.5)
            : ((left == .heavy || right == .heavy) ? heavy * 0.5 : light * 0.5)

        if left != .none { drawHoriz(from: rect.minX, to: midX + (right == .none ? centerHalfW : 0), arm: left) }
        if right != .none { drawHoriz(from: midX - (left == .none ? centerHalfW : 0), to: rect.maxX, arm: right) }
        if up != .none { drawVert(from: rect.minY, to: midY + (down == .none ? centerHalfH : 0), arm: up) }
        if down != .none { drawVert(from: midY - (up == .none ? centerHalfH : 0), to: rect.maxY, arm: down) }
        return true
    }

    private static func arms(for v: UInt32) -> (Arm, Arm, Arm, Arm)? {
        // (left, right, up, down)
        switch v {
        case 0x2500: return (.light, .light, .none, .none)   // ─
        case 0x2501: return (.heavy, .heavy, .none, .none)   // ━
        case 0x2502: return (.none, .none, .light, .light)   // │
        case 0x2503: return (.none, .none, .heavy, .heavy)   // ┃
        case 0x250C: return (.none, .light, .none, .light)   // ┌
        case 0x250D: return (.none, .heavy, .none, .light)   // ┍
        case 0x250E: return (.none, .light, .none, .heavy)   // ┎
        case 0x250F: return (.none, .heavy, .none, .heavy)   // ┏
        case 0x2510: return (.light, .none, .none, .light)   // ┐
        case 0x2511: return (.heavy, .none, .none, .light)   // ┑
        case 0x2512: return (.light, .none, .none, .heavy)   // ┒
        case 0x2513: return (.heavy, .none, .none, .heavy)   // ┓
        case 0x2514: return (.none, .light, .light, .none)   // └
        case 0x2515: return (.none, .heavy, .light, .none)   // ┕
        case 0x2516: return (.none, .light, .heavy, .none)   // ┖
        case 0x2517: return (.none, .heavy, .heavy, .none)   // ┗
        case 0x2518: return (.light, .none, .light, .none)   // ┘
        case 0x2519: return (.heavy, .none, .light, .none)   // ┙
        case 0x251A: return (.light, .none, .heavy, .none)   // ┚
        case 0x251B: return (.heavy, .none, .heavy, .none)   // ┛
        case 0x251C: return (.none, .light, .light, .light)  // ├
        case 0x251D: return (.none, .heavy, .light, .light)  // ┝
        case 0x251E: return (.none, .light, .heavy, .light)  // ┞
        case 0x251F: return (.none, .light, .light, .heavy)  // ┟
        case 0x2520: return (.none, .light, .heavy, .heavy)  // ┠
        case 0x2521: return (.none, .heavy, .heavy, .light)  // ┡
        case 0x2522: return (.none, .heavy, .light, .heavy)  // ┢
        case 0x2523: return (.none, .heavy, .heavy, .heavy)  // ┣
        case 0x2524: return (.light, .none, .light, .light)  // ┤
        case 0x2525: return (.heavy, .none, .light, .light)  // ┥
        case 0x2526: return (.light, .none, .heavy, .light)  // ┦
        case 0x2527: return (.light, .none, .light, .heavy)  // ┧
        case 0x2528: return (.light, .none, .heavy, .heavy)  // ┨
        case 0x2529: return (.heavy, .none, .heavy, .light)  // ┩
        case 0x252A: return (.heavy, .none, .light, .heavy)  // ┪
        case 0x252B: return (.heavy, .none, .heavy, .heavy)  // ┫
        case 0x252C: return (.light, .light, .none, .light)  // ┬
        case 0x252D: return (.heavy, .light, .none, .light)  // ┭
        case 0x252E: return (.light, .heavy, .none, .light)  // ┮
        case 0x252F: return (.heavy, .heavy, .none, .light)  // ┯
        case 0x2530: return (.light, .light, .none, .heavy)  // ┰
        case 0x2531: return (.heavy, .light, .none, .heavy)  // ┱
        case 0x2532: return (.light, .heavy, .none, .heavy)  // ┲
        case 0x2533: return (.heavy, .heavy, .none, .heavy)  // ┳
        case 0x2534: return (.light, .light, .light, .none)  // ┴
        case 0x2535: return (.heavy, .light, .light, .none)  // ┵
        case 0x2536: return (.light, .heavy, .light, .none)  // ┶
        case 0x2537: return (.heavy, .heavy, .light, .none)  // ┷
        case 0x2538: return (.light, .light, .heavy, .none)  // ┸
        case 0x2539: return (.heavy, .light, .heavy, .none)  // ┹
        case 0x253A: return (.light, .heavy, .heavy, .none)  // ┺
        case 0x253B: return (.heavy, .heavy, .heavy, .none)  // ┻
        case 0x253C: return (.light, .light, .light, .light) // ┼
        case 0x254B: return (.heavy, .heavy, .heavy, .heavy) // ╋
        case 0x2550: return (.double, .double, .none, .none) // ═
        case 0x2551: return (.none, .none, .double, .double) // ║
        case 0x2552: return (.none, .double, .none, .light)  // ╒
        case 0x2553: return (.none, .light, .none, .double)  // ╓
        case 0x2554: return (.none, .double, .none, .double) // ╔
        case 0x2555: return (.double, .none, .none, .light)  // ╕
        case 0x2556: return (.light, .none, .none, .double)  // ╖
        case 0x2557: return (.double, .none, .none, .double) // ╗
        case 0x2558: return (.none, .double, .light, .none)  // ╘
        case 0x2559: return (.none, .light, .double, .none)  // ╙
        case 0x255A: return (.none, .double, .double, .none) // ╚
        case 0x255B: return (.double, .none, .light, .none)  // ╛
        case 0x255C: return (.light, .none, .double, .none)  // ╜
        case 0x255D: return (.double, .none, .double, .none) // ╝
        case 0x255E: return (.none, .double, .light, .light) // ╞
        case 0x255F: return (.none, .light, .double, .double)// ╟
        case 0x2560: return (.none, .double, .double, .double)// ╠
        case 0x2561: return (.double, .none, .light, .light) // ╡
        case 0x2562: return (.light, .none, .double, .double)// ╢
        case 0x2563: return (.double, .none, .double, .double)// ╣
        case 0x2564: return (.double, .double, .none, .light)// ╤
        case 0x2565: return (.light, .light, .none, .double) // ╥
        case 0x2566: return (.double, .double, .none, .double)// ╦
        case 0x2567: return (.double, .double, .light, .none)// ╧
        case 0x2568: return (.light, .light, .double, .none) // ╨
        case 0x2569: return (.double, .double, .double, .none)// ╩
        case 0x256A: return (.double, .double, .light, .light)// ╪
        case 0x256B: return (.light, .light, .double, .double)// ╫
        case 0x256C: return (.double, .double, .double, .double)// ╬
        case 0x2574: return (.light, .none, .none, .none)    // ╴
        case 0x2575: return (.none, .none, .light, .none)    // ╵
        case 0x2576: return (.none, .light, .none, .none)    // ╶
        case 0x2577: return (.none, .none, .none, .light)    // ╷
        case 0x2578: return (.heavy, .none, .none, .none)    // ╸
        case 0x2579: return (.none, .none, .heavy, .none)    // ╹
        case 0x257A: return (.none, .heavy, .none, .none)    // ╺
        case 0x257B: return (.none, .none, .none, .heavy)    // ╻
        case 0x257C: return (.light, .heavy, .none, .none)   // ╼
        case 0x257D: return (.none, .none, .light, .heavy)   // ╽
        case 0x257E: return (.heavy, .light, .none, .none)   // ╾
        case 0x257F: return (.none, .none, .heavy, .light)   // ╿
        default:
            return nil
        }
    }
}
