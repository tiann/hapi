import Foundation
import HapiUI
import Testing

@Suite("MarkdownAdmonitionAndCopy")
struct MarkdownAdmonitionAndCopyTests {
    @Test func parsesAllFiveGfmAdmonitions() throws {
        let samples: [(String, MarkdownAdmonitionKind)] = [
            ("> [!NOTE]\n> Useful context.", .note),
            ("> [!TIP]\n> Try keyboard shortcuts.", .tip),
            ("> [!IMPORTANT]\n> Keep tokens secret.", .important),
            ("> [!WARNING]\n> Breaking change ahead.", .warning),
            ("> [!caution]\n> Destructive action.", .caution),
        ]
        for (source, expected) in samples {
            let blocks = MarkdownBlockTree.build(from: source)
            guard case .admonition(let kind, let children) = try #require(blocks.first) else {
                Issue.record("Expected admonition for \(source)")
                return
            }
            #expect(kind == expected)
            #expect(!children.isEmpty)
            #expect(MarkdownPlainText.text(of: blocks).hasPrefix("\(expected.title): "))
        }
    }

    @Test func leavesRegularBlockquotesUnchanged() throws {
        let blocks = MarkdownBlockTree.build(from: "> Just a normal quote.")
        guard case .blockquote(let children) = try #require(blocks.first) else {
            Issue.record("Expected plain blockquote")
            return
        }
        #expect(children.count == 1)
    }

    @Test func extractsCleanMarkdownAndPlainTextFromSelections() {
        let source = """
        ## Summary

        Check **bold**, *italic*, `code`, and [Docs](https://example.com).

        - First item
        - Second item
        """
        let blocks = MarkdownBlockTree.build(from: source)
        let annotated = MarkdownSelectionExtractor.buildMetadataAttributedString(from: blocks)
        let fullRange = NSRange(location: 0, length: annotated.length)

        // Plain text must never contain synthetic "•\t" bullet tabs.
        let plain = MarkdownSelectionExtractor.extractPlainText(from: annotated, range: fullRange)
        #expect(!plain.contains("•\t"))
        #expect(plain.contains("First item"))
        #expect(plain.contains("Second item"))

        let extracted = MarkdownSelectionExtractor.extractMarkdown(from: annotated, range: fullRange)
        #expect(extracted.contains("## Summary"))
        #expect(extracted.contains("**bold**"))
        #expect(extracted.contains("*italic*"))
        #expect(extracted.contains("`code`"))
        #expect(extracted.contains("[Docs](https://example.com)"))
        #expect(extracted.contains("- First item\n- Second item"))
    }

    @Test func extractsPartialMidParagraphSelectionWithoutHeadingPrefix() {
        let blocks = MarkdownBlockTree.build(from: "# Welcome to HAPI")
        let annotated = MarkdownSelectionExtractor.buildMetadataAttributedString(from: blocks)
        let full = annotated.string as NSString
        let subRange = full.range(of: "HAPI")
        let extracted = MarkdownSelectionExtractor.extractMarkdown(from: annotated, range: subRange)
        #expect(extracted == "HAPI")
    }
}
