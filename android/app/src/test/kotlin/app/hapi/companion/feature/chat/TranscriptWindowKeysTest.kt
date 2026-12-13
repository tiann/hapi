package app.hapi.companion.feature.chat

import app.hapi.protocol.chat.AgentTextBlock
import app.hapi.protocol.chat.UserTextBlock
import app.hapi.protocol.chat.VisibleChatBlock
import kotlin.random.Random
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNotSame
import kotlin.test.assertSame

class TranscriptWindowKeysTest {
    @Test fun `content revisions and pending acknowledgement reuse one ordered index`() {
        val memo = TranscriptWindowKeyMemo()
        fun rows(revision: Int) = List<VisibleChatBlock>(80) { i ->
            if (i == 38) user(if (revision == 0) "pending" else "server", "stable-local")
            else agent("message-$i", "Revision $revision")
        }
        val first = memo.index(rows(0))
        assertEquals("user-local:stable-local", first[38])
        repeat(32) { assertSame(first, memo.index(rows(it + 1))) }
    }

    @Test fun `same count replacement and reorder invalidate ordered keys while old snapshots stay valid`() {
        val memo = TranscriptWindowKeyMemo()
        val a = agent("a")
        val b = user("server", " ") // Blank local identities still use the raw, stable ID.
        val initial = memo.index(listOf(a, b))
        val swapped = memo.index(listOf(b, a))
        assertNotSame(initial, swapped)
        assertEquals(initial.members, swapped.members)
        assertEquals("server", swapped[0])
        val replaced = memo.index(listOf(b, agent("c")))
        assertEquals(setOf("server", "c"), replaced.members)
        assertEquals("a", initial[0])
        assertEquals("a", swapped[1])
        val shortened = memo.index(listOf(b))
        assertEquals(setOf("server"), shortened.members)
        assertEquals(null, shortened.getOrNull(1))
        assertEquals(emptySet(), memo.index(emptyList()).members)
    }

    @Test fun `bounded-window trimming and appending always match direct projection`() {
        val random = Random(17)
        val memo = TranscriptWindowKeyMemo()
        val universe = List(70) { if (it % 3 == 0) user("id-$it", "local-$it") else agent("id-$it") }
        repeat(300) {
            val rows = universe.shuffled(random).take(random.nextInt(71))
            val expected = rows.map { it.transcriptKey }
            val index = memo.index(rows)
            assertEquals(expected, rows.indices.map { index[it] })
            assertEquals(expected.toSet(), index.members)
            assertSame(index, memo.index(rows))
        }
    }

    private fun agent(id: String, text: String = id) = AgentTextBlock(id, null, 0, null, text = text, meta = null)
    private fun user(id: String, localId: String?) = UserTextBlock(id, localId, 0, null, id, null, null, null, null)
}
