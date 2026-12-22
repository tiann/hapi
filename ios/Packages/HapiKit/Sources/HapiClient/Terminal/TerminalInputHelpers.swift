import Foundation

/// Sticky Ctrl / Alt modifier state shared by the touch quick-key bar and
/// raw keyboard input (`web/src/components/QuickKeys/QuickKeys.tsx` parity).
public struct TerminalModifierState: Equatable, Sendable {
    public var ctrl: Bool
    public var alt: Bool

    public init(ctrl: Bool = false, alt: Bool = false) {
        self.ctrl = ctrl
        self.alt = alt
    }

    public var hasActiveModifier: Bool { ctrl || alt }
}

/// Terminal special keys mapped to VT100/xterm escape sequences.
public enum TerminalSpecialKey: Equatable, Sendable {
    case escape
    case tab
    case shiftTab
    case enter
    case backspace
    case deleteForward
    case arrowUp
    case arrowDown
    case arrowLeft
    case arrowRight
    case home
    case end
    case pageUp
    case pageDown

    /// Wire byte sequence respecting `DECCKM` (application cursor keys mode).
    public func sequence(applicationCursorKeys: Bool = false) -> String {
        switch self {
        case .escape: return "\u{1b}"
        case .tab: return "\t"
        case .shiftTab: return "\u{1b}[Z"
        case .enter: return "\r"
        case .backspace: return "\u{7f}"
        case .deleteForward: return "\u{1b}[3~"
        case .arrowUp: return applicationCursorKeys ? "\u{1b}OA" : "\u{1b}[A"
        case .arrowDown: return applicationCursorKeys ? "\u{1b}OB" : "\u{1b}[B"
        case .arrowRight: return applicationCursorKeys ? "\u{1b}OC" : "\u{1b}[C"
        case .arrowLeft: return applicationCursorKeys ? "\u{1b}OD" : "\u{1b}[D"
        case .home: return applicationCursorKeys ? "\u{1b}OH" : "\u{1b}[H"
        case .end: return applicationCursorKeys ? "\u{1b}OF" : "\u{1b}[F"
        case .pageUp: return "\u{1b}[5~"
        case .pageDown: return "\u{1b}[6~"
        }
    }
}

public enum TerminalInputEncoding {
    /// Applies Ctrl/Alt modifiers to an input sequence, matching web's
    /// `applyModifierState` plus standard control punctuation (`Ctrl+Space`,
    /// `Ctrl+[`, `Ctrl+\`, `Ctrl+]`, `Ctrl+^`, `Ctrl+_`).
    public static func applyModifiers(_ sequence: String, state: TerminalModifierState) -> String {
        guard !sequence.isEmpty else { return sequence }
        var result = sequence

        if state.ctrl, result.unicodeScalars.count == 1, let scalar = result.unicodeScalars.first {
            if let ctrlByte = controlByte(for: scalar) {
                result = String(UnicodeScalar(ctrlByte))
            }
        }
        if state.alt {
            result = "\u{1b}\(result)"
        }
        return result
    }

    /// Maps a single ASCII scalar pressed with Control to its C0 control byte.
    public static func controlByte(for scalar: UnicodeScalar) -> UInt8? {
        let v = scalar.value
        if v == 0x20 || v == 0x40 { // Space or @ -> NUL
            return 0x00
        }
        if v >= 0x61 && v <= 0x7A { // a..z -> 1..26
            return UInt8(v - 0x60)
        }
        if v >= 0x41 && v <= 0x5F { // A..Z, [, \, ], ^, _ -> 1..31
            return UInt8(v - 0x40)
        }
        if v == 0x3F { // ? -> DEL
            return 0x7F
        }
        return nil
    }

    private static let pasteEnd = "\u{1b}[201~"

    /// Normalizes newlines to CR and optionally wraps in bracketed-paste markers
    /// (`DECSET 2004`) while stripping embedded paste-end escapes for safety.
    public static func encodePaste(_ text: String, bracketedPasteMode: Bool) -> String {
        let normalized = text
            .replacingOccurrences(of: "\r\n", with: "\r")
            .replacingOccurrences(of: "\n", with: "\r")
        guard bracketedPasteMode else { return normalized }
        // Strip ESC[201~ inside untrusted pasted text so paste cannot prematurely
        // break out of bracketed paste and execute shell commands. Repeat until
        // none is left: one pass would let `ESC[20ESC[201~1~` rebuild the
        // terminator from the pieces around the removed one.
        var safe = normalized
        while safe.contains(pasteEnd) {
            safe = safe.replacingOccurrences(of: pasteEnd, with: "")
        }
        return "\u{1b}[200~\(safe)\(pasteEnd)"
    }

    /// Formats a terminal text excerpt for pasting into the chat composer.
    public static func formatExcerptForChat(_ selection: String) -> String {
        let trimmed = selection.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return "" }
        let fence = trimmed.contains("```") ? "~~~~" : "```"
        return "\(fence)text\n\(trimmed)\n\(fence)"
    }
}
