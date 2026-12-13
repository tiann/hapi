import Foundation
@testable import HapiUI
import Testing

/// Prose runs share one selectable view; blockquote copy text.
@Suite("MarkdownSegment")
struct MarkdownSegmentTests {
    @Test func mergesConsecutiveProseAcrossParagraphsHeadingsAndLists() {
        let blocks = MarkdownBlockTree.build(from: "# Title\n\nfirst\n\nsecond\n\n- a\n- b\n\n```swift\nlet x = 1\n```\n\nafter")
        let segments = MarkdownSegment.segments(of: blocks)
        #expect(segments.count == 3)
        guard case .text(let prose) = segments[0] else { Issue.record("expected prose run"); return }
        #expect(prose.count == 4)
        guard case .block(.codeBlock) = segments[1] else { Issue.record("expected code block"); return }
        guard case .text(let tail) = segments[2] else { Issue.record("expected trailing prose"); return }
        #expect(tail.count == 1)
    }

    @Test func keepsBlockquotesAndListsWithCodeAsTheirOwnBlocks() {
        let blocks = MarkdownBlockTree.build(from: "intro\n\n> quoted\n\n- item\n\n  ```\n  code\n  ```\n")
        let segments = MarkdownSegment.segments(of: blocks)
        #expect(segments.count == 3)
        guard case .block(.blockquote) = segments[1] else { Issue.record("expected blockquote"); return }
        guard case .block(.list) = segments[2] else { Issue.record("expected standalone list"); return }
    }

    @Test func blockquotePlainTextKeepsParagraphsAndListMarkers() throws {
        let blocks = MarkdownBlockTree.build(from: "> line **one**\n>\n> - a\n> - b\n>\n> 2. two")
        guard case .blockquote(let children) = try #require(blocks.first) else {
            Issue.record("expected blockquote"); return
        }
        #expect(MarkdownPlainText.text(of: children) == "line one\n\n• a\n• b\n\n2. two")
    }
}
