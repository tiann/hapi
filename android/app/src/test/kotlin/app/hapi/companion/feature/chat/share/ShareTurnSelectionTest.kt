package app.hapi.companion.feature.chat.share

import app.hapi.companion.feature.chat.stableId
import app.hapi.protocol.chat.AgentEvent
import app.hapi.protocol.chat.AgentEventBlock
import app.hapi.protocol.chat.AgentReasoningBlock
import app.hapi.protocol.chat.AgentTextBlock
import app.hapi.protocol.chat.ChatAttachment
import app.hapi.protocol.chat.ChatToolCall
import app.hapi.protocol.chat.CliOutputBlock
import app.hapi.protocol.chat.CodexReview
import app.hapi.protocol.chat.CodexReviewBlock
import app.hapi.protocol.chat.GeneratedImageBlock
import app.hapi.protocol.chat.ToolCallBlock
import app.hapi.protocol.chat.UserTextBlock
import app.hapi.protocol.chat.VisibleChatBlock
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

class ShareTurnSelectionTest {

    private fun user(id: String, text: String = "question-$id") =
        UserTextBlock(id, null, 0, null, text, null, null, null, null)

    private fun agent(id: String, text: String = "answer-$id") =
        AgentTextBlock(id, null, 0, null, null, null, null, null, text, null)

    private fun reasoning(id: String, text: String = "thinking-$id") =
        AgentReasoningBlock(id, null, 0, null, null, null, null, null, text, null)

    private fun cliOutput(id: String, text: String, source: String) =
        CliOutputBlock(id, null, 0, null, null, null, null, null, text, source, null)

    private fun toolCall(id: String) = ToolCallBlock(
        id, null, 0, null, null, null, null, null,
        ChatToolCall(id, "Read", "completed", null, 0, description = null),
        emptyList(), null,
    )

    private fun generatedImage(id: String, fileName: String = "card.png", mimeType: String? = "image/png") =
        GeneratedImageBlock(id, null, 0, null, id, fileName, mimeType, null, null, null)

    private fun review(id: String) = CodexReviewBlock(
        id, null, 0, null, null, null, null, null,
        CodexReview(findings = emptyList(), overallCorrectness = null, overallExplanation = "looks fine", overallConfidenceScore = null),
        null,
    )

    private fun event(id: String) =
        AgentEventBlock(id, 0, null, null, AgentEvent.Custom(buildJsonObject { put("type", "message") }), null)

    private fun ids(blocks: List<VisibleChatBlock>) = blocks.map { it.stableId }

    // ------------------------------------------------------ turn boundary --

    @Test fun assistantTargetSelectsItsOwnTurn() {
        val blocks = listOf(user("u1"), agent("a1"), user("u2"), agent("a2"))
        assertEquals(listOf("u2", "a2"), ids(ShareTurnSelection.selectTurnBlocks(blocks, blocks[3])))
    }

    @Test fun earlierAssistantTurnIsReachable() {
        val blocks = listOf(user("u1"), agent("a1"), user("u2"), agent("a2"))
        assertEquals(listOf("u1", "a1"), ids(ShareTurnSelection.selectTurnBlocks(blocks, blocks[1])))
    }

    @Test fun userTargetStartsTheTurnAtItself() {
        val blocks = listOf(user("u1"), agent("a1"), user("u2"), agent("a2"))
        assertEquals(listOf("u2", "a2"), ids(ShareTurnSelection.selectTurnBlocks(blocks, blocks[2])))
    }

    @Test fun targetWithoutEarlierUserStartsAtTarget() {
        val blocks = listOf(agent("a0"), agent("a1"))
        assertEquals(listOf("a1"), ids(ShareTurnSelection.selectTurnBlocks(blocks, blocks[1])))
    }

    @Test fun userSourcedCliOutputStartsATurn() {
        val blocks = listOf(user("u1"), agent("a1"), cliOutput("c1", "$ command", "user"), agent("a2"))
        assertEquals(listOf("c1", "a2"), ids(ShareTurnSelection.selectTurnBlocks(blocks, blocks[3])))
    }

    @Test fun missingTargetFallsBackToTheTargetBlock() {
        val blocks = listOf(user("u1"), agent("a1"))
        val outsider = agent("zzz")
        assertEquals(listOf("zzz"), ids(ShareTurnSelection.selectTurnBlocks(blocks, outsider)))
    }

    // ------------------------------------------------- shareable content --

    @Test fun segmentsDropThinkingToolActivityAndEvents() {
        val blocks = listOf(
            user("u1", "what happened?"),
            reasoning("r1"),
            toolCall("t1"),
            event("e1"),
            agent("a1", "this happened"),
        )
        val segments = ShareTurnSelection.shareableSegments(blocks)
        assertEquals(listOf("user" to "what happened?", "assistant" to "this happened"), segments.map { it.role to it.text })
    }

    @Test fun segmentsKeepThreadOrderAndCarryKinds() {
        val blocks = listOf(
            cliOutput("c0", "past output", "user"),
            user("u1", "draw something"),
            agent("a1", "here you go"),
            generatedImage("g1", "drawing.png"),
            cliOutput("c2", "assistant-side log", "assistant"),
            review("rv1"),
        )
        val segments = ShareTurnSelection.shareableSegments(blocks)
        assertEquals(
            listOf(
                // CLI output is a code block, not prose (B).
                "user" to ShareTurnSegmentKind.CODE,
                "user" to ShareTurnSegmentKind.TEXT,
                "assistant" to ShareTurnSegmentKind.TEXT,
                // A generated picture carries the bytes it draws (D).
                "assistant" to ShareTurnSegmentKind.IMAGE,
                "assistant" to ShareTurnSegmentKind.CODE,
                "assistant" to ShareTurnSegmentKind.TEXT,
            ),
            segments.map { it.role to it.kind },
        )
        assertEquals("drawing.png", segments[3].text)
        assertEquals(
            ShareMediaRef.Generated("g1", "drawing.png", "image/png"),
            segments[3].media,
        )
        assertTrue(segments[5].text.contains("looks fine"))
    }

    @Test fun aNonImageGeneratedFileStaysANameRow() {
        val blocks = listOf(generatedImage("g2", "report.pdf", mimeType = "application/pdf"))
        val segment = ShareTurnSelection.shareableSegments(blocks).single()
        assertEquals(ShareTurnSegmentKind.FILE, segment.kind)
        assertEquals("report.pdf", segment.text)
        assertEquals(null, segment.media, "only pictures carry bytes")
    }

    @Test fun aUserMessagesPictureAttachmentsBecomeImageSegments() {
        val attachment = ChatAttachment(
            id = "att-1",
            filename = "screenshot.png",
            mimeType = "image/png",
            size = 1024.0,
            path = "/work/screenshot.png",
            previewUrl = "data:image/png;base64,AAAA",
        )
        val blocks = listOf(
            UserTextBlock("u1", null, 0, null, "look at this", listOf(attachment), null, null, null),
        )
        val segments = ShareTurnSelection.shareableSegments(blocks)
        assertEquals(
            listOf(ShareTurnSegmentKind.TEXT, ShareTurnSegmentKind.IMAGE),
            segments.map { it.kind },
        )
        assertEquals(
            ShareMediaRef.Attachment(
                messageId = "u1",
                attachmentId = "att-1",
                fileName = "screenshot.png",
                mimeType = "image/png",
                previewUrl = "data:image/png;base64,AAAA",
            ),
            segments[1].media,
        )
    }

    @Test fun aNonImageAttachmentKeepsItsName() {
        val attachment = ChatAttachment(
            id = "att-2",
            filename = "notes.txt",
            mimeType = "text/plain",
            size = 12.0,
            path = "/work/notes.txt",
        )
        val blocks = listOf(
            UserTextBlock("u1", null, 0, null, "read this", listOf(attachment), null, null, null),
        )
        val segments = ShareTurnSelection.shareableSegments(blocks)
        assertEquals(ShareTurnSegmentKind.FILE, segments[1].kind)
        assertEquals("notes.txt", segments[1].text)
    }

    @Test fun blankTextsProduceNoSegment() {
        val blocks = listOf(user("u1", "   "), agent("a1", ""))
        assertTrue(ShareTurnSelection.shareableSegments(blocks).isEmpty())
    }

    @Test fun plainTextJoinsSegmentsWithBlankLines() {
        val segments = listOf(
            ShareTurnSegment("user", ShareTurnSegmentKind.TEXT, "question"),
            ShareTurnSegment("assistant", ShareTurnSegmentKind.TEXT, "answer"),
        )
        assertEquals("question\n\nanswer", ShareTurnSelection.plainText(segments))
    }

    // -------------------------------------------------------- anchoring --

    @Test fun everyRowButAnEventCanAnchorAShare() {
        assertTrue(ShareTurnSelection.canAnchorShareTurn(user("u1")))
        assertTrue(ShareTurnSelection.canAnchorShareTurn(agent("a1")))
        assertTrue(ShareTurnSelection.canAnchorShareTurn(cliOutput("c1", "x", "user")))
        assertTrue(ShareTurnSelection.canAnchorShareTurn(generatedImage("g1")))
        assertTrue(ShareTurnSelection.canAnchorShareTurn(review("rv1")))
        // As on the web: every message's row, a thinking block and a lone tool card too.
        assertTrue(ShareTurnSelection.canAnchorShareTurn(reasoning("r1")))
        assertTrue(ShareTurnSelection.canAnchorShareTurn(toolCall("t1")))
        assertFalse(ShareTurnSelection.canAnchorShareTurn(event("e1")))
    }
}
