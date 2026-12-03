import Foundation
import HapiUI
import Testing

@Suite("Chat markdown cache")
struct MarkdownRenderCacheTests {
    @Test func prewarmingMatchesTheExistingRenderer() async {
        let cache = MarkdownRenderCache()
        let text = "## History\n\n```swift\nlet stable = true\n```"
        await cache.prepare([text])
        #expect(cache.cached(text) == MarkdownBlockTree.build(from: text))
        await cache.prepare([text])
        #expect(cache.cached(text) != nil)
    }

    @Test func retentionIsBoundedAndHugeEntriesDoNotEvictNormalOnes() async {
        let cache = MarkdownRenderCache(maxCost: 32)
        await cache.prepare(["one"])
        await cache.prepare([String(repeating: "x", count: 100)])
        #expect(cache.cached("one") != nil)
        await cache.prepare(["second"])
        #expect(cache.cached("one") == nil)
        #expect(cache.cached("second") != nil)
    }

    @Test func streamingUpdatesDoNotPolluteSharedLRUCacheAndMatchFullParse() async {
        let cache = MarkdownRenderCache(maxCost: 8 * 1024)
        let history = "Settled history message that must stay cached."
        await cache.prepare([history])
        #expect(cache.settledEntryCount == 1)

        // Simulate a long streaming reply growing across multiple paragraphs and a code fence.
        let para1 = String(repeating: "Alpha beta gamma delta. ", count: 60)
        let codeBlock = "```swift\nlet value = 42\nprint(value)\n```"
        let para2 = "Final summary paragraph with **bold** and `inline.swift`."

        let steps = [
            para1,
            para1 + "\n\n```swift\nlet value =",
            para1 + "\n\n" + codeBlock,
            para1 + "\n\n" + codeBlock + "\n\n" + para2,
        ]
        for (idx, step) in steps.enumerated() {
            await cache.prepare(settled: [], streaming: [.init(id: "msg-1", text: step)])
            #expect(cache.cached(step) == MarkdownBlockTree.build(from: step))
            // Intermediate prefixes never enter the shared LRU or evict settled history.
            #expect(cache.settledEntryCount == 1)
            #expect(cache.cached(history) != nil)
            if idx == 1 {
                #expect(cache.hasOpenCodeFence(for: step))
            } else {
                #expect(!cache.hasOpenCodeFence(for: step))
            }
        }

        // Settling promotes the final text once and drops the streaming slot.
        let finalText = steps.last!
        await cache.prepare(settled: [finalText], streaming: [])
        #expect(cache.settledEntryCount == 2)
        #expect(cache.cached(finalText) == MarkdownBlockTree.build(from: finalText))
        #expect(!cache.hasOpenCodeFence(for: finalText))
    }

    @Test func splitterBailsOutOnReferenceDefinitionsAndLooseLists() {
        let refDoc = String(repeating: "Paragraph with [ref]. ", count: 60) + "\n\n[ref]: https://example.com"
        #expect(!StreamingMarkdownSplitter.canSplitIncrementally(refDoc))
        #expect(StreamingMarkdownSplitter.safeSealOffset(in: refDoc) == nil)

        let htmlDoc = String(repeating: "Intro text. ", count: 100) + "\n\n<div>\nhello\n</div>"
        #expect(!StreamingMarkdownSplitter.canSplitIncrementally(htmlDoc))
        #expect(StreamingMarkdownSplitter.safeSealOffset(in: htmlDoc) == nil)

        let looseList = "- " + String(repeating: "item one ", count: 150) + "\n\n- item two"
        #expect(StreamingMarkdownSplitter.safeSealOffset(in: looseList) == nil)

        #expect(StreamingMarkdownSplitter.hasUnclosedCodeFence("```python\nx = 1"))
        #expect(!StreamingMarkdownSplitter.hasUnclosedCodeFence("```python\nx = 1\n```"))
        #expect(StreamingMarkdownSplitter.hasUnclosedCodeFence("~~~~\n```nested\n```"))
        #expect(!StreamingMarkdownSplitter.hasUnclosedCodeFence("~~~~\n```nested\n~~~~"))
    }

    @Test func markdownTableModelSerializesToMarkdownAndTSV() {
        let table = MarkdownTableModel(
            columnAlignments: [.left, .center, .right],
            header: [AttributedString("Name"), AttributedString("Role"), AttributedString("Score")],
            rows: [
                [AttributedString("Alice"), AttributedString("Lead | iOS"), AttributedString("98")],
                [AttributedString("Bob"), AttributedString("Backend\nHub"), AttributedString("95")],
            ]
        )
        #expect(table.markdownText() == """
        | Name | Role | Score |
        | :--- | :---: | ---: |
        | Alice | Lead \\| iOS | 98 |
        | Bob | Backend<br>Hub | 95 |
        """)
        #expect(table.tsvText() == "Name\tRole\tScore\nAlice\tLead | iOS\t98\nBob\tBackend Hub\t95")
    }
}
