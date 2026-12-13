package app.hapi.companion.feature.chat

import kotlin.random.Random
import kotlin.test.Test
import kotlin.test.assertEquals

class TranscriptSearchMatchesTest {
    @Test fun `first offset matches exhaustive search for case overlap and trimming`() {
        val random = Random(49)
        val parts = listOf("a", "AA", "α", "Σ", "ς", "İ", "i", "中", "🙂", "\r\n", "\u2003", " ")
        repeat(4_000) {
            val text = buildString { repeat(random.nextInt(20)) { append(parts.random(random)) } }
            val word = buildString { repeat(random.nextInt(5)) { append(parts.random(random)) } }
            assertEquals(searchMatchRanges(text, word).firstOrNull()?.first ?: -1, firstSearchMatchOffset(text, word))
        }
        assertEquals(-1, firstSearchMatchOffset(null, "word"))
        assertEquals(-1, firstSearchMatchOffset("word", null))
        assertEquals(-1, firstSearchMatchOffset("word", "\u2003  "))
        assertEquals(1, firstSearchMatchOffset("_" + "a".repeat(1_000_000), "AA"))
    }

    @Test fun `range cursor matches independent overlap checks even when ranges are shuffled`() {
        val random = Random(633)
        val text = "a".repeat(100)
        repeat(1_000) {
            val width = random.nextInt(1, 8)
            val skipped = List(random.nextInt(20)) {
                val start = random.nextInt(-10, 105)
                start until start + random.nextInt(0, 22)
            }
            val expected = (0..text.length - width).map { it until it + width }.filter { match ->
                skipped.none { it.first < match.last + 1 && match.first < it.last + 1 }
            }
            assertEquals(expected, searchMatchRanges(text, "a".repeat(width), skipped))
        }
    }

    @Test fun `dense hits read the ordered exclusions no more than two times`() {
        val text = "a".repeat(25_000)
        val source = List(2_500) { (it * 10)..(it * 10 + 1) }
        var reads = 0
        val tracked = object : AbstractList<IntRange>() {
            override val size get() = source.size
            override fun get(index: Int): IntRange = source[index].also { reads++ }
        }
        assertEquals(20_000, searchMatchRanges(text, "a", tracked).size)
        assertEquals(5_000, reads)
    }

    @Test fun `visible ranges keep overlaps and ignore ordinary span boundaries`() {
        assertEquals(listOf(0..1, 1..2, 2..3, 3..4), searchMatchRanges("aaaaa", "aa"))
        assertEquals(listOf(0..1, 3..4), searchMatchRanges("aaaaa", "aa", listOf(2..2)))
        assertEquals(emptyList(), searchMatchRanges("aaaaa", "aa", listOf(0..4)))
        assertEquals(listOf(0..0, 2..2, 3..3), searchMatchRanges("Σ σς", "σ"))
    }
}
