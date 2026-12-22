package app.hapi.protocol.window

import app.hapi.protocol.wire.DecryptedMessage
import app.hapi.protocol.wire.HapiJson
import app.hapi.protocol.wire.LiveTextKind
import app.hapi.protocol.wire.SyncEvent
import app.hapi.protocol.wire.SyncEvents
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertIs

/** Client rules of the "Live text" section in `docs/api/client-contract/sse.md`. */
class LiveTextTest {
    private fun delta(offset: Int, text: String, id: String = "s1") =
        SyncEvent.MessageDelta(sessionId = "s", streamId = id, kind = LiveTextKind.Text, offset = offset, text = text)

    private fun LiveText.applyAll(vararg deltas: SyncEvent.MessageDelta) = deltas.fold(this) { live, delta -> live.apply(delta) }

    private val LiveText.texts get() = streams.map { it.text }

    @Test
    fun `offsets count UTF-16 units and known text is skipped`() {
        val live = LiveText().applyAll(delta(0, "a😀"), delta(3, "b"), delta(1, "😀bc"), delta(1, "😀"))
        assertEquals(listOf("a😀bc"), live.texts)
        assertEquals(listOf("new"), live.apply(delta(0, "new")).texts)
    }

    @Test
    fun `a gap drops the stream until the next full copy`() {
        val live = LiveText().applyAll(delta(0, "abc"), delta(5, "f"), delta(3, "d"))
        assertEquals(emptyList(), live.texts)
        assertEquals(listOf("abcdef"), live.apply(delta(0, "abcdef")).texts)
    }

    @Test
    fun `a reconnect keeps only streams that the hub sends again`() {
        val stale = LiveText().applyAll(delta(0, "gone"), delta(0, "open", "s2")).markStale()
        assertEquals(2, stale.streams.size)
        val open = stale.apply(delta(0, "open again", "s2")).removeStale()
        assertEquals(listOf("open again"), open.texts)
        // A long text comes back in several parts and never gets shorter.
        val partial = open.markStale().apply(delta(0, "open", "s2"))
        assertEquals(listOf("open again"), partial.texts)
        assertEquals(listOf("open again, more"), partial.apply(delta(4, " again, more", "s2")).texts)
    }

    @Test
    fun `stored messages name the streams they replace`() {
        val live = LiveText().applyAll(delta(0, "x", "claude"), delta(0, "x", "codex"), delta(0, "x", "open"))
        val messages = listOf(
            """{"type":"output","data":{"type":"assistant","liveStreamIds":["claude"]}}""",
            """{"type":"codex","data":{"type":"message","id":"codex","message":"x"}}""",
            """{"type":"codex","data":{"type":"tool-call","id":"open"}}""",
        ).mapIndexed { index, content ->
            DecryptedMessage(
                id = "m$index", seq = index.toLong(), createdAt = index.toLong(),
                content = HapiJson.parseToJsonElement("""{"role":"agent","content":$content}"""),
            ).asWindowMessage()
        }
        assertEquals(mapOf("claude" to "m0", "codex" to "m1"), live.replacements(messages))
    }

    @Test
    fun `events decode and an unknown kind is ignored`() {
        fun parse(kind: String) = SyncEvents.parse(
            """{"type":"message-delta","sessionId":"s","streamId":"s1","kind":"$kind","offset":0,"text":"hi"}""",
        )
        assertEquals(delta(0, "hi"), parse("text"))
        assertIs<SyncEvent.Unknown>(parse("plan"))
        assertEquals(
            SyncEvent.MessageDeltaEnd(sessionId = "s", streamId = "s1"),
            SyncEvents.parse("""{"type":"message-delta-end","sessionId":"s","streamId":"s1"}"""),
        )
    }
}
