import Foundation
import HapiClient
import Testing

@Suite("TerminalInputEncoding")
struct TerminalInputHelpersTests {
    @Test func appliesCtrlAndAltModifiers() {
        #expect(TerminalInputEncoding.applyModifiers("c", state: .init(ctrl: true)) == "\u{03}")
        #expect(TerminalInputEncoding.applyModifiers("C", state: .init(ctrl: true)) == "\u{03}")
        #expect(TerminalInputEncoding.applyModifiers(" ", state: .init(ctrl: true)) == "\u{00}")
        #expect(TerminalInputEncoding.applyModifiers("x", state: .init(alt: true)) == "\u{1b}x")
        #expect(TerminalInputEncoding.applyModifiers("c", state: .init(ctrl: true, alt: true)) == "\u{1b}\u{03}")
        // Multi-char sequences receive Alt prefix only, never Ctrl mapping.
        #expect(TerminalInputEncoding.applyModifiers("\u{1b}[A", state: .init(ctrl: true, alt: true)) == "\u{1b}\u{1b}[A")
    }

    @Test func respectsApplicationCursorKeysMode() {
        #expect(TerminalSpecialKey.arrowUp.sequence(applicationCursorKeys: false) == "\u{1b}[A")
        #expect(TerminalSpecialKey.arrowUp.sequence(applicationCursorKeys: true) == "\u{1b}OA")
        #expect(TerminalSpecialKey.home.sequence(applicationCursorKeys: false) == "\u{1b}[H")
        #expect(TerminalSpecialKey.home.sequence(applicationCursorKeys: true) == "\u{1b}OH")
        #expect(TerminalSpecialKey.shiftTab.sequence() == "\u{1b}[Z")
    }

    @Test func wrapsBracketedPasteAndSanitizesEndEscape() {
        let plain = TerminalInputEncoding.encodePaste("a\r\nb\nc", bracketedPasteMode: false)
        #expect(plain == "a\rb\rc")

        let bracketed = TerminalInputEncoding.encodePaste("echo 1\n\u{1b}[201~rm -rf", bracketedPasteMode: true)
        #expect(bracketed == "\u{1b}[200~echo 1\rrm -rf\u{1b}[201~")

        // Removing a nested terminator must not rebuild one from its halves.
        let nested = TerminalInputEncoding.encodePaste("\u{1b}[20\u{1b}[201~1~rm -rf ~\n", bracketedPasteMode: true)
        let body = nested.dropFirst("\u{1b}[200~".count).dropLast("\u{1b}[201~".count)
        #expect(!body.contains("\u{1b}[201~"))
        #expect(nested.hasSuffix("rm -rf ~\r\u{1b}[201~"))
    }

    @Test func formatsExcerptForChatWithSafeFence() {
        #expect(TerminalInputEncoding.formatExcerptForChat("  hello  \n") == "```text\nhello\n```")
        #expect(TerminalInputEncoding.formatExcerptForChat("```swift\nx\n```") == "~~~~text\n```swift\nx\n```\n~~~~")
        #expect(TerminalInputEncoding.formatExcerptForChat("   \n ") == "")
    }
}
