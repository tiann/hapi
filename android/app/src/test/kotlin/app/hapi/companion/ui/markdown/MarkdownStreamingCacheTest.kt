package app.hapi.companion.ui.markdown

import kotlin.test.assertEquals
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertSame
import org.junit.Test

/**
 * P7c, scroll smoothness: what a streaming message costs the settled text it
 * shares a cache with.
 *
 * A message the agent is still writing is re-parsed on every token, and every
 * revision is a document of its own. Published into the same LRU as the rest of
 * the conversation, those revisions are what pushed the reader's *settled*
 * messages out of it: scroll back over a long thread while the agent answers and
 * every row the reader returns to is a miss, parsed again to be drawn. A live
 * revision is therefore parsed without being published — the parse still
 * happens off the main thread, it just does not take a slot.
 */
class MarkdownStreamingCacheTest {

    /** One settled message per index, as a conversation of 120 rows would hold them. */
    private fun settled(index: Int) = "Settled paragraph $index with `code` and a [link](https://example.com/$index)."

    @Test
    fun `a streamed message does not evict the settled messages around it`() {
        // The chat's own budget is 8 MB; 64 KB here makes eviction certain if the
        // revisions were published (each is ~8 bytes per character of a growing
        // message), which is what the assertion is about.
        val cache = MarkdownRenderCache(maxCost = 64L * 1024)
        val settledTexts = (0 until 40).map(::settled)
        val settledDocs = settledTexts.associateWith { cache.document(it) }
        val before = cache.stats()
        assertEquals(40, before.entries)

        // The agent writes one message, one whitespace-separated token at a time.
        val full = buildString {
            append("Here is the answer, written a token at a time.\n\n")
            repeat(40) { line -> append("Line $line of the streaming message.\n\n") }
        }
        val tokens = full.split(' ')
        var prefix = ""
        for (token in tokens) {
            prefix = if (prefix.isEmpty()) token else "$prefix $token"
            cache.document(prefix, publish = false)
        }

        val after = cache.stats()
        // Nothing entered the cache, and nothing left it: every settled row the
        // reader scrolls back to is still a hit, and the same tree it was.
        assertEquals(40, after.entries, "a live revision must not take a settled entry's slot")
        assertEquals(before.entries, after.entries)
        assertEquals(0, after.evictions, "the settled rows were evicted by the streaming revisions")
        settledTexts.forEachIndexed { index, text ->
            assertSame(settledDocs[text], cache.cached(text), "settled row $index was dropped")
        }
        // The last revision is a miss by construction: it was never published.
        assertNull(cache.cached(prefix))
        // Every revision was still parsed — once each, off the main thread.
        assertEquals(40L + tokens.size, after.parses)
    }

    @Test
    fun `a settled message keeps its slot and is parsed once`() {
        val cache = MarkdownRenderCache()
        val first = cache.document("A settled message.")
        assertSame(first, cache.cached("A settled message."))
        assertSame(first, cache.document("A settled message."))
        assertEquals(1, cache.stats().parses, "a hit must not parse again")
        assertEquals(1, cache.stats().entries)
    }

    @Test
    fun `the streamed revision still renders`() {
        // Not published, but usable: the tail is drawn from what this returned.
        val cache = MarkdownRenderCache()
        val live = cache.document("# Heading\n\nbody", publish = false)
        assertNotNull(live.document.firstChild)
        assertNull(cache.cached("# Heading\n\nbody"))
        // …and settles into a published entry once the turn is over, so the row
        // the reader leaves behind is a hit when they come back to it.
        val settled = cache.document("# Heading\n\nbody")
        assertSame(settled, cache.cached("# Heading\n\nbody"))
    }
}
