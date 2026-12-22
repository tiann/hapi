import CoreGraphics
import Foundation

// MARK: - Colors & Palette

public struct TerminalRGB: Equatable, Hashable, Sendable {
    public var r: UInt8
    public var g: UInt8
    public var b: UInt8

    public init(_ r: UInt8, _ g: UInt8, _ b: UInt8) {
        self.r = r
        self.g = g
        self.b = b
    }

    public init(hex: UInt32) {
        self.r = UInt8((hex >> 16) & 0xFF)
        self.g = UInt8((hex >> 8) & 0xFF)
        self.b = UInt8(hex & 0xFF)
    }

    public var cgColor: CGColor {
        CGColor(
            srgbRed: CGFloat(r) / 255.0,
            green: CGFloat(g) / 255.0,
            blue: CGFloat(b) / 255.0,
            alpha: 1.0
        )
    }

    /// Formats RGB for xterm OSC 10/11 replies (`rgb:rrrr/gggg/bbbb`).
    public var oscRGBString: String {
        let rr = String(format: "%02x%02x", r, r)
        let gg = String(format: "%02x%02x", g, g)
        let bb = String(format: "%02x%02x", b, b)
        return "rgb:\(rr)/\(gg)/\(bb)"
    }
}

public enum TerminalColor: Equatable, Hashable, Sendable {
    case defaultForeground
    case defaultBackground
    case ansi(UInt8)
    case rgb(UInt8, UInt8, UInt8)
}

/// Complete terminal color palette aligned with `HapiTheme.Variant`.
public struct TerminalPalette: Equatable, Sendable {
    public var background: TerminalRGB
    public var foreground: TerminalRGB
    public var cursor: TerminalRGB
    public var cursorText: TerminalRGB
    public var selection: TerminalRGB
    public var selectionAlpha: CGFloat
    /// The 16 ANSI colors (`0...7` standard, `8...15` bright).
    public var ansi16: [TerminalRGB]

    public init(
        background: TerminalRGB,
        foreground: TerminalRGB,
        cursor: TerminalRGB,
        cursorText: TerminalRGB,
        selection: TerminalRGB,
        selectionAlpha: CGFloat,
        ansi16: [TerminalRGB]
    ) {
        self.background = background
        self.foreground = foreground
        self.cursor = cursor
        self.cursorText = cursorText
        self.selection = selection
        self.selectionAlpha = selectionAlpha
        self.ansi16 = ansi16
    }

    public static func forTheme(_ variant: HapiTheme.Variant) -> TerminalPalette {
        switch variant {
        case .light:
            return TerminalPalette(
                background: TerminalRGB(hex: 0xFFFFFF),
                foreground: TerminalRGB(hex: 0x1C1D22),
                cursor: TerminalRGB(hex: 0x2563EB),
                cursorText: TerminalRGB(hex: 0xFFFFFF),
                selection: TerminalRGB(hex: 0x3B82F6),
                selectionAlpha: 0.24,
                ansi16: [
                    TerminalRGB(hex: 0x1C1D22), // 0 black
                    TerminalRGB(hex: 0xC92A2A), // 1 red
                    TerminalRGB(hex: 0x15803D), // 2 green
                    TerminalRGB(hex: 0xB45309), // 3 yellow
                    TerminalRGB(hex: 0x1D4ED8), // 4 blue
                    TerminalRGB(hex: 0x7E22CE), // 5 magenta
                    TerminalRGB(hex: 0x0E7490), // 6 cyan
                    TerminalRGB(hex: 0x6B7280), // 7 white
                    TerminalRGB(hex: 0x52555E), // 8 bright black
                    TerminalRGB(hex: 0xDC2626), // 9 bright red
                    TerminalRGB(hex: 0x16A34A), // 10 bright green
                    TerminalRGB(hex: 0xD97706), // 11 bright yellow
                    TerminalRGB(hex: 0x2563EB), // 12 bright blue
                    TerminalRGB(hex: 0x9333EA), // 13 bright magenta
                    TerminalRGB(hex: 0x0891B2), // 14 bright cyan
                    TerminalRGB(hex: 0x111827), // 15 bright white
                ]
            )
        case .dark:
            return TerminalPalette(
                background: TerminalRGB(hex: 0x0F1115),
                foreground: TerminalRGB(hex: 0xE8EAED),
                cursor: TerminalRGB(hex: 0x6C9EFF),
                cursorText: TerminalRGB(hex: 0x0F1115),
                selection: TerminalRGB(hex: 0x6C9EFF),
                selectionAlpha: 0.30,
                ansi16: [
                    TerminalRGB(hex: 0x282C34), // 0 black
                    TerminalRGB(hex: 0xF85149), // 1 red
                    TerminalRGB(hex: 0x3FB950), // 2 green
                    TerminalRGB(hex: 0xD29922), // 3 yellow
                    TerminalRGB(hex: 0x58A6FF), // 4 blue
                    TerminalRGB(hex: 0xBC8CFF), // 5 magenta
                    TerminalRGB(hex: 0x39C5CF), // 6 cyan
                    TerminalRGB(hex: 0xB1BAC4), // 7 white
                    TerminalRGB(hex: 0x6E7681), // 8 bright black
                    TerminalRGB(hex: 0xFF7B72), // 9 bright red
                    TerminalRGB(hex: 0x56D364), // 10 bright green
                    TerminalRGB(hex: 0xE3B341), // 11 bright yellow
                    TerminalRGB(hex: 0x79C0FF), // 12 bright blue
                    TerminalRGB(hex: 0xD2A8FF), // 13 bright magenta
                    TerminalRGB(hex: 0x56D4DD), // 14 bright cyan
                    TerminalRGB(hex: 0xF0F6FC), // 15 bright white
                ]
            )
        case .oled:
            var dark = TerminalPalette.forTheme(.dark)
            dark.background = TerminalRGB(hex: 0x000000)
            dark.cursorText = TerminalRGB(hex: 0x000000)
            return dark
        }
    }

    public func resolve(_ color: TerminalColor, dim: Bool = false) -> TerminalRGB {
        let base: TerminalRGB
        switch color {
        case .defaultForeground:
            base = foreground
        case .defaultBackground:
            base = background
        case .rgb(let r, let g, let b):
            base = TerminalRGB(r, g, b)
        case .ansi(let index):
            if index < 16 {
                base = ansi16[Int(index)]
            } else if index < 232 {
                // 6x6x6 xterm color cube.
                let offset = Int(index) - 16
                let rIdx = offset / 36
                let gIdx = (offset % 36) / 6
                let bIdx = offset % 6
                let levels: [UInt8] = [0, 95, 135, 175, 215, 255]
                base = TerminalRGB(levels[rIdx], levels[gIdx], levels[bIdx])
            } else {
                // 24-step grayscale ramp (8 .. 238).
                let level = UInt8(8 + (Int(index) - 232) * 10)
                base = TerminalRGB(level, level, level)
            }
        }
        guard dim else { return base }
        // Blend 35% toward background for legible dim text on both light & dark themes.
        func blend(_ a: UInt8, _ b: UInt8) -> UInt8 {
            UInt8((Int(a) * 65 + Int(b) * 35) / 100)
        }
        return TerminalRGB(
            blend(base.r, background.r),
            blend(base.g, background.g),
            blend(base.b, background.b)
        )
    }
}

// MARK: - Cell, Row, Cursor, Selection

public struct TerminalCellStyle: OptionSet, Equatable, Hashable, Sendable {
    public let rawValue: UInt8
    public init(rawValue: UInt8) { self.rawValue = rawValue }

    public static let bold          = TerminalCellStyle(rawValue: 1 << 0)
    public static let dim           = TerminalCellStyle(rawValue: 1 << 1)
    public static let italic        = TerminalCellStyle(rawValue: 1 << 2)
    public static let underline     = TerminalCellStyle(rawValue: 1 << 3)
    public static let inverse       = TerminalCellStyle(rawValue: 1 << 4)
    public static let hidden        = TerminalCellStyle(rawValue: 1 << 5)
    public static let strikethrough = TerminalCellStyle(rawValue: 1 << 6)
}

public struct TerminalCell: Equatable, Sendable {
    /// Empty string represents a blank space cell.
    public var grapheme: String
    /// Display column width: `1` normal, `2` wide lead cell, `0` trailing spacer of a wide glyph.
    public var width: UInt8
    public var fg: TerminalColor
    public var bg: TerminalColor
    public var style: TerminalCellStyle

    public static let blank = TerminalCell(
        grapheme: "",
        width: 1,
        fg: .defaultForeground,
        bg: .defaultBackground,
        style: []
    )

    public init(
        grapheme: String = "",
        width: UInt8 = 1,
        fg: TerminalColor = .defaultForeground,
        bg: TerminalColor = .defaultBackground,
        style: TerminalCellStyle = []
    ) {
        self.grapheme = grapheme
        self.width = width
        self.fg = fg
        self.bg = bg
        self.style = style
    }

    public static func blank(bg: TerminalColor) -> TerminalCell {
        TerminalCell(grapheme: "", width: 1, fg: .defaultForeground, bg: bg, style: [])
    }

    public static func wideSpacer(fg: TerminalColor, bg: TerminalColor, style: TerminalCellStyle) -> TerminalCell {
        TerminalCell(grapheme: "", width: 0, fg: fg, bg: bg, style: style)
    }
}

public struct TerminalRow: Equatable, Sendable {
    public var cells: [TerminalCell]
    /// True when the line soft-wrapped onto the following row (no explicit newline).
    public var wrapped: Bool

    public init(cols: Int, fill: TerminalCell = .blank, wrapped: Bool = false) {
        self.cells = Array(repeating: fill, count: max(1, cols))
        self.wrapped = wrapped
    }

    /// Plain text of the row with trailing blank spaces trimmed.
    public func plainText(trimTrailingSpaces: Bool = true) -> String {
        var out = ""
        out.reserveCapacity(cells.count)
        for cell in cells {
            if cell.width == 0 { continue }
            out.append(cell.grapheme.isEmpty ? " " : cell.grapheme)
        }
        if trimTrailingSpaces {
            while out.last == " " {
                out.removeLast()
            }
        }
        return out
    }
}

public enum TerminalCursorStyle: Equatable, Sendable {
    case block
    case underline
    case bar
}

public struct TerminalGridPosition: Equatable, Comparable, Sendable {
    /// Absolute line index in `0 ..< totalLineCount`.
    public var line: Int
    public var col: Int

    public init(line: Int, col: Int) {
        self.line = line
        self.col = col
    }

    public static func < (lhs: TerminalGridPosition, rhs: TerminalGridPosition) -> Bool {
        lhs.line != rhs.line ? lhs.line < rhs.line : lhs.col < rhs.col
    }
}

public struct TerminalSelection: Equatable, Sendable {
    public var anchor: TerminalGridPosition
    public var focus: TerminalGridPosition

    public init(anchor: TerminalGridPosition, focus: TerminalGridPosition) {
        self.anchor = anchor
        self.focus = focus
    }

    public var normalized: (start: TerminalGridPosition, end: TerminalGridPosition) {
        anchor <= focus ? (anchor, focus) : (focus, anchor)
    }

    public func contains(line: Int, col: Int) -> Bool {
        let (start, end) = normalized
        if line < start.line || line > end.line { return false }
        if start.line == end.line {
            return col >= start.col && col <= end.col
        }
        if line == start.line { return col >= start.col }
        if line == end.line { return col <= end.col }
        return true
    }
}

// MARK: - Display Width (wcwidth / East Asian Wide + Emoji + Combining)

public enum TerminalCharWidth {
    /// Returns terminal column width: `0` (combining/zero-width), `1` (narrow), or `2` (wide/emoji).
    public static func width(of scalar: UnicodeScalar) -> Int {
        let v = scalar.value
        if v == 0 || v < 0x20 || (v >= 0x7F && v < 0xA0) { return 0 }
        if v < 0x7F { return 1 }

        // Combining marks, variation selectors, ZWJ, format controls.
        if v == 0x200D || v == 0x200B || v == 0x200C || v == 0xFEFF { return 0 }
        if (0x0300...0x036F).contains(v)
            || (0x1AB0...0x1AFF).contains(v)
            || (0x1DC0...0x1DFF).contains(v)
            || (0x20D0...0x20FF).contains(v)
            || (0xFE00...0xFE0F).contains(v)
            || (0xFE20...0xFE2F).contains(v)
            || (0xE0100...0xE01EF).contains(v)
        {
            return 0
        }
        let cat = scalar.properties.generalCategory
        if cat == .nonspacingMark || cat == .enclosingMark { return 0 }

        // Emoji modifiers (skin tones) attach to preceding emoji.
        if (0x1F3FB...0x1F3FF).contains(v) { return 0 }

        // East Asian Wide / Fullwidth & common Emoji presentation ranges.
        if (0x1100...0x115F).contains(v)
            || v == 0x2329 || v == 0x232A
            || (0x231A...0x231B).contains(v)
            || (0x23E9...0x23EC).contains(v)
            || v == 0x23F0 || v == 0x23F3
            || (0x25FD...0x25FE).contains(v)
            || (0x2614...0x2615).contains(v)
            || (0x2648...0x2653).contains(v)
            || v == 0x267F || v == 0x2693 || v == 0x26A1
            || (0x26AA...0x26AB).contains(v)
            || (0x26BD...0x26BE).contains(v)
            || (0x26C4...0x26C5).contains(v)
            || v == 0x26CE || v == 0x26D4 || v == 0x26EA
            || (0x26F2...0x26F3).contains(v)
            || v == 0x26F5 || v == 0x26FA || v == 0x26FD
            || v == 0x2705 || (0x270A...0x270B).contains(v)
            || v == 0x2728 || v == 0x274C || v == 0x274E
            || (0x2753...0x2755).contains(v)
            || v == 0x2757 || (0x2795...0x2797).contains(v)
            || v == 0x27B0 || v == 0x27BF
            || (0x2B1B...0x2B1C).contains(v)
            || v == 0x2B50 || v == 0x2B55
            || (0x2E80...0x303E).contains(v)
            || (0x3041...0x33FF).contains(v)
            || (0x3400...0x4DBF).contains(v)
            || (0x4E00...0x9FFF).contains(v)
            || (0xA000...0xA4CF).contains(v)
            || (0xA960...0xA97F).contains(v)
            || (0xAC00...0xD7A3).contains(v)
            || (0xF900...0xFAFF).contains(v)
            || (0xFE10...0xFE19).contains(v)
            || (0xFE30...0xFE6F).contains(v)
            || (0xFF01...0xFF60).contains(v)
            || (0xFFE0...0xFFE6).contains(v)
            || (0x1F004...0x1F0CF).contains(v)
            || (0x1F18E...0x1F1FF).contains(v)
            || (0x1F200...0x1F2FF).contains(v)
            || (0x1F300...0x1F64F).contains(v)
            || (0x1F680...0x1F6FF).contains(v)
            || (0x1F900...0x1FAFF).contains(v)
            || (0x20000...0x3FFFD).contains(v)
        {
            return 2
        }

        return 1
    }
}
