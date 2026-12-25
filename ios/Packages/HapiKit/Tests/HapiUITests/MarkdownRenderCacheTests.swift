import Foundation
import HapiUI
import Testing

@Suite("Chat markdown cache")
struct MarkdownRenderCacheTests {
    @Test func fileURLContainmentIsScopedToEachChatCache() async {
        let text = "[file](file:///workspace/docs/a.md)"
        let inside = MarkdownRenderCache(workspacePath: "/workspace")
        let outside = MarkdownRenderCache(workspacePath: "/elsewhere")
        await inside.prepare([text])
        await outside.prepare([text])
        #expect(inside.cached(text) != outside.cached(text))
        for source in [text, text + "\n\nTail"] {
            await inside.prepare(settled: [], streaming: [.init(id: "file", text: source)])
            #expect(inside.cached(source) == MarkdownBlockTree.build(from: source, workspacePath: "/workspace"))
        }
    }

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

    @Test func reuseKindClassifiesProseCodeTableAndRichEntries() async {
        let cache = MarkdownRenderCache()
        let prose = "## Heading\n\nJust paragraphs and a list.\n\n- Item one\n- Item two"
        let code = "Intro paragraph.\n\n```swift\nlet x = 1\n```"
        let table = "| A | B |\n| - | - |\n| 1 | 2 |"
        let rich = "> Quoted note\n\nTrailing paragraph."

        await cache.prepare([prose, code, table, rich])
        #expect(cache.cachedReuseKind(prose) == "prose")
        #expect(cache.cachedReuseKind(code) == "code")
        #expect(cache.cachedReuseKind(table) == "table")
        #expect(cache.cachedReuseKind(rich) == "rich")

        let streaming = "Streaming\n\n| K | V |\n| - | - |\n| a | b |"
        await cache.prepare(settled: [], streaming: [.init(id: "s1", text: streaming)])
        #expect(cache.cachedReuseKind(streaming) == "table")
        #expect(cache.cachedReuseKind("not-cached") == nil)
    }

    @Test func highlightrCachedHighlightServesSynchronouslyAndSeparatesThemes() {
        let engine = HighlightrEngine()
        let code = "func greet(_ name: String) -> String { \"Hello, \\(name)\" }"
        #expect(engine.cachedHighlight(code, language: "swift", dark: false) == nil)
        #expect(engine.cachedHighlight(code, language: "text", dark: false) == nil)
        #expect(engine.cachedHighlight(code, language: nil, dark: false) == nil)

        let light = engine.highlight(code, language: "swift", dark: false)
        #expect(light != nil)
        #expect(engine.cachedHighlight(code, language: "swift", dark: false) == light)
        #expect(engine.cachedHighlight(code, language: "SWIFT", dark: false) == light)
        #expect(engine.cachedHighlight(code, language: "swift", dark: true) == nil)

        let dark = engine.highlight(code, language: "swift", dark: true)
        #expect(dark != nil)
        #expect(engine.cachedHighlight(code, language: "swift", dark: true) == dark)
    }
}
