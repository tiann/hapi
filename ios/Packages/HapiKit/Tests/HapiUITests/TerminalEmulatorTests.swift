import Foundation
import HapiUI
import Testing

@Suite("TerminalEmulator")
struct TerminalEmulatorTests {
    @Test func printsTextHandlesCRLFAndScrollback() {
        let emu = TerminalEmulator(cols: 10, rows: 3, maxScrollback: 10)
        emu.feed("line1\r\nline2\r\nline3\r\nline4")

        #expect(emu.availableScrollbackCount == 1)
        #expect(emu.row(atAbsoluteLine: 0)?.plainText() == "line1")
        #expect(emu.grid[0].plainText() == "line2")
        #expect(emu.grid[1].plainText() == "line3")
        #expect(emu.grid[2].plainText() == "line4")
        #expect(emu.cursorRow == 2)
        #expect(emu.cursorCol == 5)
    }

    @Test func clampsHugeCSIParametersFromUntrustedOutput() {
        let emu = TerminalEmulator(cols: 10, rows: 3)
        // Int.max and beyond-Int digit runs must not overflow cursor math.
        emu.feed("a\u{1b}[9223372036854775807C")
        #expect(emu.cursorRow == 0)
        #expect(emu.cursorCol == 9)
        emu.feed("\u{1b}[H\u{1b}[99999999999999999999999B")
        #expect(emu.cursorRow == 2)
        emu.feed("\u{1b}[1;1H\u{1b}[9223372036854775807E\u{1b}[9223372036854775807X")
        #expect(emu.cursorRow == 2)
        #expect(emu.cursorCol == 0)
        // Tab counts beyond the width stop at the edge instead of looping.
        emu.feed("\u{1b}[1;1H\u{1b}[999999999999I")
        #expect(emu.cursorCol == 9)
        emu.feed("\u{1b}[999999999999Z")
        #expect(emu.cursorCol == 0)
    }

    @Test func decodesSplitUTF8AndWideCJKAndEmoji() {
        let emu = TerminalEmulator(cols: 6, rows: 3)
        // "中文" split mid-UTF-8 byte sequence across chunks.
        let utf8 = Array("中".utf8)
        emu.feed([utf8[0]])
        emu.feed([utf8[1], utf8[2]])
        emu.feed("文A🚀")

        // Col 0-1: 中, Col 2-3: 文, Col 4: A, Col 5: blank (🚀 width 2 wraps to row 1!)
        #expect(emu.grid[0].cells[0].grapheme == "中")
        #expect(emu.grid[0].cells[0].width == 2)
        #expect(emu.grid[0].cells[1].width == 0)
        #expect(emu.grid[0].cells[2].grapheme == "文")
        #expect(emu.grid[0].cells[4].grapheme == "A")
        #expect(emu.grid[0].wrapped == true)
        #expect(emu.grid[1].cells[0].grapheme == "🚀")
        #expect(emu.grid[1].cells[0].width == 2)
        #expect(emu.grid[1].cells[1].width == 0)
    }

    @Test func parsesSGRColorsInStandard256AndTruecolorColonFormats() {
        let emu = TerminalEmulator(cols: 20, rows: 2)
        emu.feed("\u{1b}[1;3;4;38;5;196;48;2;10;20;30mA")
        emu.feed("\u{1b}[0;38:2::200:100:50;4:3mB")
        emu.feed("\u{1b}[38:5:42mC")

        let cellA = emu.grid[0].cells[0]
        #expect(cellA.grapheme == "A")
        #expect(cellA.style.contains([.bold, .italic, .underline]))
        #expect(cellA.fg == .ansi(196))
        #expect(cellA.bg == .rgb(10, 20, 30))

        let cellB = emu.grid[0].cells[1]
        #expect(cellB.grapheme == "B")
        #expect(cellB.style == [.underline])
        #expect(cellB.fg == .rgb(200, 100, 50))
        #expect(cellB.bg == .defaultBackground)

        let cellC = emu.grid[0].cells[2]
        #expect(cellC.fg == .ansi(42))
    }

    @Test func handlesAlternateScreenSaveRestoreAndScrollRegions() {
        let emu = TerminalEmulator(cols: 12, rows: 4)
        emu.feed("primary-0\r\nprimary-1")
        #expect(!emu.isUsingAlternateScreen)

        // Enter alt screen (1049h), set scroll region rows 2..3, scroll inside it.
        emu.feed("\u{1b}[?1049h\u{1b}[1;1Hheader\u{1b}[4;1Hfooter\u{1b}[2;3r\u{1b}[2;1Ha\r\nb\r\nc")
        #expect(emu.isUsingAlternateScreen)
        #expect(emu.grid[0].plainText() == "header")
        #expect(emu.grid[1].plainText() == "b")
        #expect(emu.grid[2].plainText() == "c")
        #expect(emu.grid[3].plainText() == "footer")

        // Full-region scroll-up must not crash when count >= region height.
        emu.feed("\u{1b}[10S\u{1b}[10T")
        #expect(emu.grid[0].plainText() == "header")
        #expect(emu.grid[3].plainText() == "footer")

        // Leave alt screen (1049l) restores primary grid and cursor.
        emu.feed("\u{1b}[?1049l")
        #expect(!emu.isUsingAlternateScreen)
        #expect(emu.grid[0].plainText() == "primary-0")
        #expect(emu.grid[1].plainText() == "primary-1")
    }

    @Test func answersCursorPositionDAAndOSCColorQueries() {
        let emu = TerminalEmulator(cols: 40, rows: 10)
        emu.palette = .forTheme(.dark)
        var replies: [String] = []
        emu.onReply = { replies.append($0) }

        emu.feed("\u{1b}[3;7H\u{1b}[6n\u{1b}[c\u{1b}]11;?\u{07}")

        #expect(replies.count == 3)
        #expect(replies[0] == "\u{1b}[3;7R")
        #expect(replies[1] == "\u{1b}[?62;22c")
        #expect(replies[2] == "\u{1b}]11;\(emu.palette.background.oscRGBString)\u{1b}\\")
    }

    @Test func batchesGenerationDuringSynchronizedOutputAndHandlesDECSpecialGraphics() {
        let emu = TerminalEmulator(cols: 20, rows: 4)
        let before = emu.generation

        emu.feed("\u{1b}[?2026h")
        #expect(emu.synchronizedOutputActive)
        let midGen = emu.generation
        emu.feed("\u{1b}(0lqqk\u{1b}(B")
        #expect(emu.generation == midGen) // Held during sync block

        emu.feed("\u{1b}[?2026l")
        #expect(!emu.synchronizedOutputActive)
        #expect(emu.generation > before)
        #expect(emu.grid[0].plainText() == "┌──┐")
    }

    @Test func extractsSelectionJoiningSoftWrappedLines() {
        let emu = TerminalEmulator(cols: 5, rows: 4)
        // "abcdefgh" wraps across row 0 ("abcde") + row 1 ("fgh"); row 2 is separate.
        emu.feed("abcdefgh\r\nxyz")

        let selection = TerminalSelection(
            anchor: TerminalGridPosition(line: 0, col: 0),
            focus: TerminalGridPosition(line: 2, col: 2)
        )
        #expect(emu.extractText(for: selection) == "abcdefgh\nxyz")
    }

    @Test func computesWholePixelGridMetricsAndRecognizesVectorBoxGlyphs() {
        let metrics = TerminalGridMetrics(fontSize: 13, scale: 3.0)
        #expect(metrics.cellWidth > 0)
        #expect(metrics.cellHeight > 0)
        #expect((metrics.cellWidth * 3.0).rounded() == metrics.cellWidth * 3.0)
        #expect((metrics.cellHeight * 3.0).rounded() == metrics.cellHeight * 3.0)

        let (cols, rows) = metrics.gridSize(for: CGSize(width: 390, height: 600))
        #expect(cols >= 35 && cols <= 70)
        #expect(rows >= 20 && rows <= 50)

        #expect(TerminalVectorGlyphs.canDraw("─"))
        #expect(TerminalVectorGlyphs.canDraw("╭"))
        #expect(TerminalVectorGlyphs.canDraw("█"))
        #expect(TerminalVectorGlyphs.canDraw("▓"))
        #expect(!TerminalVectorGlyphs.canDraw("A"))
        #expect(!TerminalVectorGlyphs.canDraw("中"))
    }
}
