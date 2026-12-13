package app.hapi.companion.feature.chat

import app.hapi.protocol.chat.NormalizedMessage
import app.hapi.protocol.window.MessageStatus
import app.hapi.protocol.window.MessageWindowState
import app.hapi.protocol.window.WindowMessage
import app.hapi.protocol.window.buildOptimisticMessage
import app.hapi.protocol.wire.DecryptedMessage
import app.hapi.protocol.wire.TruncatedContentMeta
import kotlinx.serialization.json.Json
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotSame
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Test

class ChatWindowNormalizationTest {
    @Test
    fun `same message list returns the same result without visiting the window`() {
        val memo = ChatWindowNormalization()
        val row = user("one")
        var reads = 0
        val messages = object : AbstractList<WindowMessage>() {
            override val size: Int get() = 1

            override fun get(index: Int): WindowMessage {
                check(index == 0)
                reads++
                return row
            }
        }
        val window = MessageWindowState(sessionId = "session", messages = messages, epoch = 1)
        val initial = memo.normalize(window.messages)
        assertEquals(1, reads)

        val syncing = window.copy(isSyncingTail = true, isLoadingMore = true, epoch = 2)
        assertSame(initial, memo.normalize(syncing.messages))
        assertEquals(1, reads)

        val newList = listOf(row)
        assertEquals(messages, newList)
        val rebuilt = memo.normalize(newList)
        assertNotSame(initial, rebuilt)
        assertSame(initial.messages.single(), rebuilt.messages.single())

        // Even an equal row is a miss if the store replaced its instance.
        val replacement = row.copy()
        val replaced = memo.normalize(listOf(replacement))
        assertEquals(rebuilt.messages, replaced.messages)
        assertNotSame(rebuilt.messages.single(), replaced.messages.single())
    }

    @Test
    fun `composer-only changes do not rerun the transcript pipeline`() {
        val normalization = ChatWindowNormalization()
        val timeline = ChatTimelineMemo()
        val messages = List(80) { user("history-$it") }
        val initial = normalization.normalize(messages)
        val reduced = timeline.reduce(initial, null, 1L)
        fun group(result: app.hapi.protocol.chat.ReduceChatBlocksResult) = timeline.group(
            result, concise = false, groupingMode = "grouped", hasMore = true, explorationCollapsed = false,
        )
        val visible = group(reduced)
        val projected = timeline.transcript(visible, detailedTerminal = false)
        repeat(40) { revision ->
            val draft = buildOptimisticMessage("waiting-${revision % 3}", "Updated composer draft $revision", createdAt = 2)
            val next = normalization.normalize(if (revision % 2 == 0) messages + draft else listOf(draft) + messages)
            assertSame(initial.messages, next.messages)
            assertEquals(80, next.visibleMessageCount)
            val sameReduction = timeline.reduce(next, null, 1L)
            assertSame(reduced, sameReduction)
            assertSame(visible, group(sameReduction))
            assertSame(projected, timeline.transcript(group(sameReduction), detailedTerminal = false))
        }
        val unsent = buildOptimisticMessage("waiting-0", "Put the draft in the transcript", createdAt = 2)
        val sent = normalization.normalize(messages + unsent.withInvokedAt(3).copy(status = MessageStatus.Sent))
        assertEquals(81, sent.visibleMessageCount)
        assertEquals("waiting-0", sent.messages.last().id)
        assertNotSame(reduced, timeline.reduce(sent, null, 1L))
        val reordered = normalization.normalize(messages.asReversed())
        assertEquals(messages.asReversed().map { it.id }, reordered.messages.map { it.id })
        val shortened = normalization.normalize(messages.asReversed().take(5))
        assertEquals(messages.asReversed().take(5).map { it.id }, shortened.messages.map { it.id })
        assertSame(reordered.messages.first(), shortened.messages.first())
        assertEquals(80, reordered.messages.size)
    }

    @Test
    fun `delivery changes update only the replaced row and keep queued eligibility`() {
        val memo = ChatWindowNormalization()
        val untouched = user("untouched")
        val queued = buildOptimisticMessage("send", "draft", createdAt = 2)
        val queuedResult = memo.normalize(listOf(untouched, queued))
        assertEquals(listOf("untouched"), queuedResult.messages.map { it.id })
        assertEquals(1, queuedResult.visibleMessageCount)

        val failed = queued.copy(status = MessageStatus.Failed)
        val failedResult = memo.normalize(listOf(untouched, failed))
        assertEquals(2, failedResult.visibleMessageCount)
        assertSame(queuedResult.messages.first(), failedResult.messages.first())
        val failedMessage = failedResult.messages.last() as NormalizedMessage.User
        assertEquals("failed", failedMessage.status)
        assertFalse(failedMessage.steered)

        val sent = failed.withInvokedAt(3).copy(status = MessageStatus.Sent)
        val sentResult = memo.normalize(listOf(untouched, sent))
        val sentMessage = sentResult.messages.last() as NormalizedMessage.User
        assertEquals("sent", sentMessage.status)
        assertFalse(sentMessage.steered)

        val steeredResult = memo.normalize(listOf(untouched, sent.copy(steered = true)))
        val steeredMessage = steeredResult.messages.last() as NormalizedMessage.User
        assertEquals("sent", steeredMessage.status)
        assertTrue(steeredMessage.steered)
        assertSame(failedResult.messages.first(), steeredResult.messages.first())
        assertFalse(sentMessage.steered)
    }

    @Test
    fun `queued rows do not shadow visible duplicates and skipped rows still claim their ids`() {
        val queued = buildOptimisticMessage("user", "queued", createdAt = 1)
        val first = user("user", "first visible")
        val duplicate = user("user", "later duplicate")
        val skipped = truncatedAgent("skipped", """{"type":"output","data":{"isMeta":true}}""")
        val last = user("last")

        val result = ChatWindowNormalization().normalize(listOf(queued, skipped, first, duplicate, user("skipped"), last))

        assertEquals(5, result.visibleMessageCount)
        assertEquals(listOf("user", "last"), result.messages.map { it.id })
        assertEquals("first visible", (result.messages.first() as NormalizedMessage.User).text)
        assertEquals(mapOf("skipped" to setOf("skipped")), result.truncatedMessageIdsByBlockKey)
    }

    @Test
    fun `truncation index keeps all aliases in window order and removes resolved rows`() {
        val memo = ChatWindowNormalization()
        val call = codex("call", """{"type":"tool-call","callId":"shared"}""")
        val result = codex("result", """{"type":"tool-call-result","callId":"shared"}""")
        val text = codex("text", """{"type":"message","id":"text-stream","message":"preview"}""")
        val reasoning = codex("reasoning", """{"type":"reasoning","id":"reasoning-stream","message":"preview"}""")
        val blank = codex("blank", """{"type":"message","id":"  ","message":"preview"}""")
        val initial = memo.normalize(listOf(call, result, text, reasoning, blank))
        val initialIndex = initial.truncatedMessageIdsByBlockKey
        val expected = mapOf(
            "call" to setOf("call"), "call:0" to setOf("call"),
            "result" to setOf("result"), "result:0" to setOf("result"),
            "shared" to setOf("call", "result"),
            "text" to setOf("text"), "text:0" to setOf("text"), "text-stream" to setOf("text"),
            "reasoning" to setOf("reasoning"), "reasoning:0" to setOf("reasoning"),
            "reasoning-stream" to setOf("reasoning"),
            "blank" to setOf("blank"), "blank:0" to setOf("blank"),
        )
        assertEquals(expected, initialIndex)
        assertEquals(listOf("call", "result"), initialIndex.getValue("shared").toList())

        val reordered = memo.normalize(listOf(result, call, reasoning))
        assertEquals(listOf("result", "call"), reordered.truncatedMessageIdsByBlockKey.getValue("shared").toList())
        assertSame(initial.messages[1], reordered.messages[0])
        assertSame(initial.messages[0], reordered.messages[1])

        val full = call.copy(wire = call.wire.copy(truncatedContent = null))
        val afterFetch = memo.normalize(listOf(result, full))
        val updatedIndex = afterFetch.truncatedMessageIdsByBlockKey
        assertEquals(setOf("result"), updatedIndex["shared"])
        assertNull(updatedIndex["call:0"])
        assertNull(updatedIndex["reasoning-stream"])
        assertEquals(expected, initialIndex)
        assertEquals(listOf("call", "result"), initialIndex.getValue("shared").toList())
    }

    @Test
    fun `evicts rows that leave the window`() {
        val memo = ChatWindowNormalization()
        val row = user("one")
        val initial = memo.normalize(listOf(row))
        val empty = memo.normalize(emptyList())
        assertTrue(empty.messages.isEmpty())
        assertTrue(empty.truncatedMessageIdsByBlockKey.isEmpty())
        assertEquals(0, empty.visibleMessageCount)
        assertNotSame(initial.messages.single(), memo.normalize(listOf(row)).messages.single())
    }

    private fun user(id: String, text: String = id): WindowMessage =
        buildOptimisticMessage(id, text, createdAt = 1, status = MessageStatus.Sent).withInvokedAt(1)

    private fun codex(id: String, data: String): WindowMessage =
        truncatedAgent(id, """{"type":"codex","data":$data}""")

    private fun truncatedAgent(id: String, content: String): WindowMessage = WindowMessage(
        DecryptedMessage(
            id = id,
            createdAt = 1,
            content = Json.parseToJsonElement("""{"role":"agent","content":$content}"""),
            truncatedContent = TruncatedContentMeta(originalBytes = 4096, fields = listOf("content")),
        ),
    )
}
