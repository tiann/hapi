import Foundation
import Testing
@testable import HapiProtocol

@Suite("Message action footers")
struct MessageFootersTests {
    private func user(_ id: String, _ text: String = "hi", meta: JSONValue? = nil) -> VisibleChatBlock {
        .block(.userText(UserTextBlock(
            id: id, localId: nil, createdAt: 0, invokedAt: nil, text: text,
            attachments: nil, status: nil, originalText: nil, meta: meta
        )))
    }

    private func text(_ id: String, _ body: String, at: Int = 0, localId: String? = nil, durationMs: Int? = nil,
                      usage: UsageData? = nil, model: String? = nil) -> VisibleChatBlock {
        .block(.agentText(AgentTextBlock(
            id: id, localId: localId, createdAt: at, invokedAt: nil,
            durationMs: durationMs, usage: usage, model: model, text: body, meta: nil
        )))
    }

    private func reasoning(_ id: String, at: Int = 0) -> VisibleChatBlock {
        .block(.agentReasoning(AgentReasoningBlock(
            id: id, localId: nil, createdAt: at, invokedAt: nil,
            durationMs: nil, usage: nil, model: nil, text: "thinking", meta: nil
        )))
    }

    private func cli(_ id: String, _ source: CliOutputBlock.Source, _ body: String) -> VisibleChatBlock {
        .block(.cliOutput(CliOutputBlock(
            id: id, localId: nil, createdAt: 0, invokedAt: nil,
            durationMs: nil, usage: nil, model: nil, text: body, source: source, meta: nil
        )))
    }

    private func tool(_ id: String, at: Int = 0, completedAt: Int? = nil) -> VisibleChatBlock {
        .block(.toolCall(ToolCallBlock(
            id: id, localId: nil, createdAt: at, invokedAt: nil,
            durationMs: nil, usage: nil, model: nil,
            tool: ChatToolCall(id: id, name: "Bash", state: .completed, createdAt: at, completedAt: completedAt),
            children: [], meta: nil
        )))
    }

    @Test func oneFooterPerResponseUnderItsLastBlock() {
        let footers = buildMessageFooters([
            user("u1"), reasoning("r1"), text("a1", "first"), tool("t1"), text("a2", "second"),
            user("u2"), text("a3", "third"),
        ])
        #expect(Set(footers.keys) == ["a2", "a3"])
    }

    @Test func copyJoinsTrimmedProseAndSkipsReasoningAndTools() {
        let footers = buildMessageFooters([reasoning("r1"), text("a1", "  first \n"), tool("t1"), text("a2", "second")])
        #expect(footers["a2"]?.copyText == "first\n\nsecond")
        #expect(buildMessageFooters([user("u1"), tool("t1")])["t1"]?.copyText == nil)
    }

    @Test func userSourceCliOutputIsABoundaryWithoutARow() {
        let footers = buildMessageFooters([text("a1", "x"), cli("c1", .user, "$ ls"), cli("c2", .assistant, "out")])
        #expect(Set(footers.keys) == ["a1", "c2"])
        #expect(footers["c2"]?.copyText == "out")
    }

    @Test func shareTextQuotesWhatTheUserTyped() {
        let translated = user("u1", "Fix the login bug", meta: .object(["translatedFrom": .string("修复登录问题")]))
        #expect(turnShareText([translated, text("a1", "fixed")], anchorID: "a1") == "> 修复登录问题\n\nfixed")
    }

    @Test func timestampIsTheNewestBlockAndIgnoresLateToolResults() {
        let footers = buildMessageFooters([text("a1", "x", at: 300), tool("t1", at: 100, completedAt: 900), text("a2", "y", at: 200)])
        #expect(footers["a2"]?.timestamp == 300)
    }

    @Test func detailsComeFromTheFirstBlockWithUsageLabels() {
        let footers = buildMessageFooters([text("a1", "first"), text("a2", "second", model: "claude-opus")])
        #expect(footers["a2"]?.detailLabels == ["Model: claude-opus"])
        #expect(buildMessageFooters([text("a1", "first")])["a1"]?.detailLabels == [])
    }

    @Test func multiTurnResponsesAggregateUsageAndModels() {
        let footers = buildMessageFooters([
            text("a1", "one", localId: "l1", durationMs: 1200,
                 usage: UsageData(inputTokens: 1000, outputTokens: 200), model: "opus"),
            text("a2", "two", localId: "l2",
                 usage: UsageData(inputTokens: 500, outputTokens: 34), model: "sonnet"),
        ])
        #expect(footers["a2"]?.detailLabels == ["Models: opus, sonnet", "Tokens: 1,734 total (1,500 in / 234 out)", "2 turns"])
    }

    @Test func singleMessageLabelsMatchTheWebFormat() {
        let labels = buildMessageMetadataLabels(MessageMetadataInput(
            durationMs: 83_400,
            usage: UsageData(inputTokens: 12, outputTokens: 3, serviceTier: "priority"),
            model: "opus"
        ))
        #expect(labels == ["Duration: 1m 23s", "Model: opus (priority)", "Tokens: 15 total (12 in / 3 out)"])
        #expect(buildMessageMetadataLabels(MessageMetadataInput(durationMs: 1_240)) == ["Duration: 1.2s"])
        #expect(buildMessageMetadataLabels(MessageMetadataInput()) == [])
    }

    @Test func shareTextIsTheWholeTurnAroundTheAnchor() {
        let blocks = [
            user("u1", "line one\nline two"), reasoning("r1"), text("a1", "first"), tool("t1"),
            cli("c1", .user, "$ ls"), text("a2", "second"),
            user("u2", "next"), text("a3", "third"),
        ]
        let turn = "> line one\n> line two\n\nfirst\n\nsecond"
        #expect(turnShareText(blocks, anchorID: "u1") == turn)
        #expect(turnShareText(blocks, anchorID: "a1") == turn)
        #expect(turnShareText(blocks, anchorID: "a2") == turn)
        #expect(turnShareText(blocks, anchorID: "a3") == "> next\n\nthird")
        #expect(turnShareText([text("a0", "orphan")], anchorID: "a0") == "orphan")
        #expect(turnShareText([tool("t1")], anchorID: "t1") == nil)
        #expect(turnShareText(blocks, anchorID: "missing") == nil)
    }

    @Test func shareTextKeepsLinkCardWhenAnswerIsOnlyDisplayLinks() {
        let href = "https://example.com/report"
        let links = VisibleChatBlock.block(.displayLinks(DisplayLinksBlock(
            id: "d1", localId: nil, createdAt: 0, invokedAt: nil,
            urls: [DisplayLinkItem(href: href, title: "Q3 report")],
            meta: nil
        )))
        let blocks = [user("u1", "show the report"), links]
        #expect(turnShareText(blocks, anchorID: "d1") == "> show the report\n\nQ3 report\n\(href)")
        #expect(buildMessageFooters(blocks)["d1"]?.copyText == "Q3 report\n\(href)")
    }

    @Test func copyAndShareKeepTrailingNonBreakingSpaceOnHref() {
        let href = "https://example.com/report\u{00A0}"
        let links = VisibleChatBlock.block(.displayLinks(DisplayLinksBlock(
            id: "d1", localId: nil, createdAt: 0, invokedAt: nil,
            urls: [DisplayLinkItem(href: href, title: "Q3 report")],
            meta: nil
        )))
        let blocks = [user("u1", "show the report"), links]
        #expect(turnShareText(blocks, anchorID: "d1") == "> show the report\n\nQ3 report\n\(href)")
        #expect(buildMessageFooters(blocks)["d1"]?.copyText == "Q3 report\n\(href)")
        #expect(formatDisplayLinksText([DisplayLinkItem(href: href, title: "Q3 report")]) == "Q3 report\n\(href)")
    }

    @Test func codexReviewCopyMatchesTheWebFormatter() {
        let review = CodexReview(
            findings: [
                CodexReviewFinding(title: "Null deref", body: "Guard it.", priority: 1, filePath: "src/a.ts", lineStart: 12, lineEnd: 14),
                CodexReviewFinding(title: "Typo", body: "Fix spelling.", filePath: "README.md", lineStart: 3, lineEnd: 3),
            ],
            overallCorrectness: "patch is incorrect",
            overallExplanation: "One crash."
        )
        #expect(formatCodexReviewText(review) ==
            "Codex review\nOverall: patch is incorrect\n\nOne crash.\n\nFindings:\n"
            + "- [P1] Null deref (src/a.ts:12-14)\n  Guard it.\n- Typo (README.md:3)\n  Fix spelling.")
    }
}
