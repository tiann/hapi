package app.hapi.companion.feature.chat.blocks

import androidx.compose.material3.Surface
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.ui.test.assertHeightIsEqualTo
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onAllNodesWithTag
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.unit.dp
import app.hapi.companion.ui.markdown.LocalMarkdownRenderCache
import app.hapi.companion.ui.markdown.MarkdownRenderCache
import app.hapi.companion.ui.theme.HapiTheme
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.TestCoroutineScheduler
import app.hapi.protocol.chat.AgentTextBlock
import kotlin.math.abs
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertSame
import kotlin.test.assertTrue
import org.junit.Rule
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/**
 * P7b: a message the agent is still writing is drawn as the blocks it has
 * finished plus the one live tail, so a growing message never re-parses (or
 * re-lays-out) its own history on every token.
 *
 * What the reader sees must not change: the same words, the same gap between two
 * blocks (the split takes the blank line with it — [streamingSeamGap] puts the
 * measured gap back), and one selectable surface over the whole message so a
 * selection still runs across a block boundary.
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "en-rUS-w412dp-h915dp-xxhdpi")
class StreamingProseBlocksTest {
    @get:Rule val compose = createComposeRule()

    private val twoBlocksAndATail = "First paragraph\n\nSecond paragraph\n\nStreaming tail"

    private fun mount(text: String, streaming: Boolean, cache: MarkdownRenderCache? = null) {
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false, oled = false) {
                Surface {
                    CompositionLocalProvider(
                        LocalStreamingBlocks provides if (streaming) setOf("a1") else emptySet(),
                        LocalMarkdownRenderCache provides cache,
                    ) {
                        AgentTextBlockView(AgentTextBlock(id = "a1", localId = null, createdAt = 0, invokedAt = null, text = text, meta = null))
                    }
                }
            }
        }
        compose.waitForIdle()
    }

    private fun tagCount(tag: String) = compose.onAllNodesWithTag(tag).fetchSemanticsNodes().size

    // ------------------------------------------------------------ the split --

    @Test
    fun `finished blocks and the live tail are drawn on their own`() {
        mount(twoBlocksAndATail, streaming = true)
        compose.onNodeWithText("First paragraph").assertExists()
        compose.onNodeWithText("Second paragraph").assertExists()
        compose.onNodeWithText("Streaming tail").assertExists()
        assertEquals(1, tagCount("agent-text-block-0"))
        assertEquals(1, tagCount("agent-text-block-1"))
        assertEquals(1, tagCount("agent-text-tail"))
        // Two seams, one between each pair of pieces.
        assertEquals(1, tagCount("agent-text-seam-1"))
        assertEquals(1, tagCount("agent-text-seam-2"))
        // And it is still ONE selectable surface, so a drag across the boundary
        // is one selection and not two.
        assertEquals(1, tagCount("agent-text-selectable"))
    }

    @Test
    fun `spacing follows the visible prepared tree without waiting on the parser`() {
        val dispatcher = TestCoroutineScheduler()
        val cache = MarkdownRenderCache(parseDispatcher = StandardTestDispatcher(dispatcher))
        mount("First paragraph\n\n- one\n- two", streaming = true, cache = cache)
        val seam = compose.onNodeWithTag("agent-text-seam-1")
        // Only readable source is currently drawn. A speculative synchronous seam parse would
        // already reserve the list gap even though the actual renderer is still showing Text.
        assertEquals(0L, cache.stats().parses)
        seam.assertHeightIsEqualTo(12.dp)
        compose.onNodeWithText("- one\n- two").assertExists()
        dispatcher.advanceUntilIdle()
        compose.waitForIdle()
        // The prepared list already owns 12dp of the 16dp combined gap.
        seam.assertHeightIsEqualTo(4.dp)
        assertEquals(2L, cache.stats().parses)
        assertEquals(1, tagCount("agent-text-selectable"))
    }

    @Test
    fun `a settled message is one piece, as it always was`() {
        mount(twoBlocksAndATail, streaming = false)
        compose.onNodeWithText("First paragraph").assertExists()
        compose.onNodeWithText("Streaming tail").assertExists()
        assertEquals(1, tagCount("agent-text-tail"))
        assertEquals(0, tagCount("agent-text-block-0"))
        assertEquals(0, tagCount("agent-text-seam-1"))
    }

    @Test
    fun `a live fence is never cut in half`() {
        // The tail holds an unclosed fence, so it is one piece — the block above
        // it is finished and the fence below it is not.
        mount("Intro\n\n```ts\nconst a = 1\n\nconst b = 2", streaming = true)
        assertEquals(1, tagCount("agent-text-block-0"))
        assertEquals(1, tagCount("agent-text-tail"))
        assertEquals(1, tagCount("agent-text-seam-1"))
    }

    @Test
    fun `a message with no finished block stays one piece`() {
        mount("Only the paragraph being written", streaming = true)
        assertEquals(1, tagCount("agent-text-tail"))
        assertEquals(0, tagCount("agent-text-block-0"))
    }

    @Test
    fun `a reference definition keeps the message whole`() {
        // `[ref]` resolves document-wide: splitting would parse the definition
        // and its use separately, and the link would stop resolving.
        mount("Uses [ref] here\n\n[ref]: https://example.org/a", streaming = true)
        assertEquals(0, tagCount("agent-text-block-0"))
        assertEquals(1, tagCount("agent-text-tail"))
    }

    @Test
    fun `append-only updates reuse settled chunks and rescan only the live tail`() {
        val cache = StreamingProseChunksCache()
        val first = cache.update("One\n\nTail", streaming = true)
        val second = cache.update("One\n\nTail grows", streaming = true)

        assertSame(first[0], second[0])
        assertEquals(listOf("One", "Tail grows"), second.map { it.text })
        assertTrue(second.last().isTail)

        val third = cache.update("One\n\nTail grows\n\nNext", streaming = true)
        assertSame(first[0], third[0])
        assertEquals(listOf("One", "Tail grows", "Next"), third.map { it.text })
        assertTrue(third.last().isTail)
    }

    @Test
    fun `live tail revisions share the whole completed list without mutating older plans`() {
        val cache = StreamingProseChunksCache()
        val prefix = (1..200).joinToString("\n\n") { "Paragraph $it" } + "\n\n"
        val initial = cache.update(prefix + "Tail", true)
        var newest = initial
        repeat(64) { revision ->
            newest = cache.update(prefix + "Tail" + ".".repeat(revision + 1), true)
            assertSame(initial.completed, newest.completed)
        }
        assertEquals(200, initial.completed.size)
        assertEquals("Tail", initial.tail?.text)
        assertEquals("Tail" + ".".repeat(64), newest.tail?.text)
        val promoted = cache.update(prefix + newest.tail?.text + "\n\nNew tail", true)
        assertEquals(201, promoted.completed.size)
        assertEquals(200, newest.completed.size)
        assertSame(initial[199], promoted[199])
        assertEquals("New tail", promoted.tail?.text)
    }

    @Test
    fun `append cache preserves fenced tail until its closer and next boundary`() {
        val cache = StreamingProseChunksCache()
        val open = cache.update("Intro\n\n```kotlin\nval x = 1", streaming = true)
        assertEquals(listOf("Intro", "```kotlin\nval x = 1"), open.map { it.text })
        assertTrue(open.last().isTail)

        val closed = cache.update("Intro\n\n```kotlin\nval x = 1\n```\n\nAfter", streaming = true)
        assertEquals(listOf("Intro", "```kotlin\nval x = 1\n```", "After"), closed.map { it.text })
        assertTrue(closed.last().isTail)
    }

    @Test
    fun `append cache falls back when a document-wide reference definition appears`() {
        val cache = StreamingProseChunksCache()
        val before = cache.update("Uses [ref] here\n\nTail", streaming = true)
        val after = cache.update("Uses [ref] here\n\nTail\n\n[ref]: https://example.org/a", streaming = true)

        assertEquals(2, before.size)
        assertEquals(1, after.size)
        assertTrue(after.single().isTail)
        assertEquals("Uses [ref] here\n\nTail\n\n[ref]: https://example.org/a", after.single().text)
    }

    @Test
    fun `append cache matches canonical splitter across boundary edge cases`() {
        val sources = listOf(
            "\t\n\n",
            "A\n\n\r\nB\n\nC",
            "Intro\n\n```kt\nvalue\n\nmore\n```\n\nAfter",
            "Uses [ref] here\n\nTail\n\n[ref]: https://example.org/a",
            "Uses [x]: inline\n\nTail",
            "Before\n\n$$\nx = 1\n\nmore\n$$\n\nAfter",
            "Before\n\n[unclosed\n\nTail]: https://example.org/a",
        )
        sources.forEach { source ->
            val cache = StreamingProseChunksCache()
            for (length in 0..source.length) {
                val prefix = source.substring(0, length)
                assertEquals(streamingProseChunks(prefix, streaming = true), cache.update(prefix, streaming = true), "prefix=$length")
            }
        }

        val mode = StreamingProseChunksCache()
        val settled = "One\n\nTail"
        mode.update(settled, streaming = false)
        assertEquals(streamingProseChunks(settled, streaming = true), mode.update(settled, streaming = true))
    }


    @Test
    fun `the seam gap is the gap the split took out`() {
        // Paragraph to paragraph: the unsplit render gives `max(12dp, 12dp)` (the
        // reading gap this client uses), the split gives nothing (each side drops
        // its own outer margin).
        assertDp(12.dp, streamingSeamGap("First paragraph", "Second paragraph"))
        // Paragraph to list: the break before a block of its own is 16dp, and the
        // split side already carries the paragraph's 12dp bottom margin.
        assertDp(4.dp, streamingSeamGap("First paragraph", "- one\n- two"))
        // A fence has no margins of its own; the paragraph after it keeps its 10dp.
        assertDp(12.dp, streamingSeamGap("```\ncode\n```", "After"))
        // A list followed by a paragraph: the list's bottom margin survives the
        // split as the block's own trailing padding.
        assertDp(0.dp, streamingSeamGap("- one\n- two", "After"))
        // Nothing to measure on an empty side.
        assertDp(0.dp, streamingSeamGap("", "After"))
    }

    private fun assertDp(expected: androidx.compose.ui.unit.Dp, actual: androidx.compose.ui.unit.Dp) {
        assertTrue(abs(expected.value - actual.value) < 0.05f, "expected $expected but was $actual")
    }
}
