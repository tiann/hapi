package app.hapi.companion.ui.markdown

import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.material3.Surface
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.semantics.getOrNull
import androidx.compose.ui.test.SemanticsMatcher
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.text.AnnotatedString
import app.hapi.companion.ui.theme.HapiTheme
import org.junit.Rule
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

/**
 * P6y C — highlighting is budgeted, not all-or-nothing.
 *
 * Before this, a block of more than 400 lines rendered **entirely** plain: the
 * reader came back to a grey mass, and the only colour was for blocks short
 * enough to fit the cap. Now the head that fits is coloured — [MAX_HIGHLIGHT_LINES]
 * complete lines and [MAX_HIGHLIGHT_CHARS] characters, cut by
 * [highlightSliceEnd] — and the remainder is appended uncoloured in the same
 * [AnnotatedString], so the string keeps the block's full length (the wrap
 * branch slices it per line) and only the colour stops at the cut.
 *
 * Three things are pinned here: the cut itself (pure), the string the render
 * path builds from it (pure twin [highlightSlice], plus a composable drawing a
 * 420-line fence), the shared card's spans following the same cut, and the
 * cache's character budget — the memory bound that replaced "200 entries,
 * whatever they weigh".
 *
 * P6z kept all of that and moved one rule: a block with **no newline inside the
 * character budget** is cut on its first line instead of staying plain (see
 * [highlightSliceEnd] and `P6zCodeHighlightSingleLineTest`), so the two cases
 * below that used to expect 0 now expect the first line.
 */
class P6yCodeHighlightBudgetTest {

    private val ink = 0xFF111827.toInt()

    /** What [highlightSliceEnd] cuts against, said in lines. */
    private fun lines(code: String): Int = code.count { it == '\n' } + 1

    private val fits = "val answer = 42\n// a note\nfun name() = \"x\"\n"

    private val long = (1..420).joinToString("\n") { i -> if (i % 3 == 0) "// comment $i" else "val v$i = $i" }

    // -------------------------------------------------------- the slice end --

    @Test
    fun `a block inside the budget is coloured whole`() {
        assertEquals(fits.length, highlightSliceEnd(fits))
        // Exactly at the line cap is still whole: 400 lines, 399 newlines.
        val fourHundred = (1..MAX_HIGHLIGHT_LINES).joinToString("\n") { "l$it" }
        assertEquals(MAX_HIGHLIGHT_LINES, lines(fourHundred))
        assertTrue(fourHundred.length <= MAX_HIGHLIGHT_CHARS)
        assertEquals(fourHundred.length, highlightSliceEnd(fourHundred))
    }

    @Test
    fun `nothing can be coloured without code or without a budget`() {
        assertEquals(0, highlightSliceEnd(""))
        assertEquals(0, highlightSliceEnd(fits, maxLines = 0))
        assertEquals(0, highlightSliceEnd(fits, maxChars = 0))
        assertEquals(0, highlightSliceEnd(fits, maxLines = -1, maxChars = -1))
    }

    @Test
    fun `over the line cap the slice is the last whole line under it`() {
        assertEquals(420, lines(long), "the fixture is past the cap")
        val end = highlightSliceEnd(long)
        assertTrue(end in 1 until long.length, "a real cut: $end")
        // The cut is *at* a newline: the slice ends with a complete line and the
        // tail starts with the newline that separates it from the next.
        assertEquals('\n', long[end], "the cut is at a newline boundary")
        assertEquals(MAX_HIGHLIGHT_LINES, lines(long.substring(0, end)), "at most the line cap")
        assertEquals(MAX_HIGHLIGHT_LINES - 1, long.substring(0, end).count { it == '\n' })
        assertTrue(end <= MAX_HIGHLIGHT_CHARS)
        // Nothing is lost: the two halves are the block.
        assertEquals(long, long.substring(0, end) + long.substring(end))
    }

    @Test
    fun `over the character cap the slice is the last newline inside it`() {
        // 200 lines of 500 characters: the line cap is nowhere near, so the
        // character cap is what cuts.
        val wide = (1..200).joinToString("\n") { "x".repeat(497) + "%03d".format(it) }
        assertEquals(200, lines(wide))
        val end = highlightSliceEnd(wide)
        assertTrue(end in 1 until wide.length, "a real cut: $end")
        assertTrue(end <= MAX_HIGHLIGHT_CHARS, "bounded by the character budget: $end")
        assertEquals('\n', wide[end], "the cut is at a newline boundary")
        // It is the *last* boundary inside the budget: the next newline is past it.
        val expected = wide.indices.last { wide[it] == '\n' && it < MAX_HIGHLIGHT_CHARS }
        assertEquals(expected, end)
        assertTrue(wide.indexOf('\n', end + 1) >= MAX_HIGHLIGHT_CHARS, "no later boundary fits")
    }

    @Test
    fun `one enormous line is cut on that line, not left plain`() {
        // P6z changed this: with no newline inside the character budget the cut
        // falls on the first line itself (whole, up to the 256k hard cap), so a
        // single-line block is coloured instead of coming back grey.
        assertEquals(100_000, highlightSliceEnd("x".repeat(100_000)))
        assertEquals(100_000, highlightSliceEnd("x".repeat(100_000) + "\nshort"))
        assertEquals(MAX_HIGHLIGHT_SINGLE_LINE_CHARS, highlightSliceEnd("x".repeat(MAX_HIGHLIGHT_SINGLE_LINE_CHARS + 1)))
        // A boundary that *is* inside the budget is still taken first, however far in.
        assertEquals(100, highlightSliceEnd("x".repeat(100) + "\n" + "y".repeat(100_000)))
    }

    // -------------------------------------------------- the built string (pure) --

    @Test
    fun `a block past the cap keeps its head coloured and stays as long as the code`() {
        val annotated = highlightSlice(long, "kotlin", dark = false, textColorArgb = ink)
        val end = highlightSliceEnd(long)
        assertTrue(end > 0 && end < long.length)

        // Same length, same text: the plain remainder is in the same string, so
        // `WrappedCodeLine.start/end` still slice a real line out of it.
        assertEquals(long.length, annotated.length)
        assertEquals(long, annotated.text)

        val spans = annotated.spanStyles
        assertTrue(spans.isNotEmpty(), "the head of a 420-line block is coloured")
        assertTrue(spans.any { it.start < 200 }, "the colour starts at the head: ${spans.take(3)}")
        assertTrue(spans.all { it.end <= end }, "no span reaches past the cut")
        assertTrue(spans.none { it.start >= end }, "the tail is plain")
        // The coloured head is the code's own head, not a re-spaced copy.
        assertTrue(spans.any { annotated.text.substring(it.start, it.end).isNotBlank() })
    }

    @Test
    fun `a short block is coloured whole and an unknown language is plain`() {
        val whole = highlightSlice(fits, "kotlin", dark = false, textColorArgb = ink)
        assertEquals(fits, whole.text)
        assertTrue(whole.spanStyles.isNotEmpty())
        assertTrue(whole.spanStyles.all { it.end <= fits.length })

        val unknown = highlightSlice(fits, "mermaid", dark = false, textColorArgb = ink)
        assertEquals(fits, unknown.text)
        assertTrue(unknown.spanStyles.isEmpty(), "a language with no scanner stays plain")

        val none = highlightSlice("", "kotlin", dark = false, textColorArgb = ink)
        assertEquals(0, none.length)
        assertTrue(none.spanStyles.isEmpty())
    }

    // ------------------------------------------- the shared card follows the cut --

    @Test
    fun `the card's spans stop at the same cut the thread uses`() {
        val end = highlightSliceEnd(long)
        val card = CodeHighlights.spans(long, "kotlin", dark = false, textColorArgb = ink)
        assertTrue(card.isNotEmpty(), "the card colours the head too, it is not all-or-nothing")
        assertTrue(card.all { it.end <= end }, "spans only inside the slice")
        assertTrue(card.none { it.start >= end }, "the tail carries no span")
        // Inside the budget the card is unchanged: a short fence still has spans.
        assertTrue(CodeHighlights.spans(fits, "kotlin", false, ink).isNotEmpty())
        // And a single enormous line is no longer plain on either (P6z): the cut
        // is that line, and the card's spans sit inside it.
        val enormous = "const a = 1;".repeat(9_000)
        assertEquals(enormous.length, highlightSliceEnd(enormous))
        assertTrue(CodeHighlights.spans(enormous, "kotlin", false, ink).all { it.end <= highlightSliceEnd(enormous) })
    }

    // ------------------------------------------------------------- the cache --

    /** [chars] characters of source, distinct per [i] so every key is its own. */
    private fun block(i: Int, chars: Int): String = "b" + i.toString().padStart(7, '0') + "x".repeat(chars - 8)

    @Test
    fun `equal-length equal-hash source text cannot hit another entry`() {
        highlightCacheClear()
        try {
            val first = "val x = Aa"
            val second = "val x = BB"
            assertEquals(first.length, second.length)
            assertEquals(first.hashCode(), second.hashCode())
            highlightCachePut(first, "kotlin", false, ink)
            assertNull(highlightCacheGet(second, "kotlin", false, ink))
            highlightCachePut(second, "kotlin", false, ink)
            assertEquals(2 to first.length * 2, highlightCacheStats())
        } finally {
            highlightCacheClear()
        }
    }

    @Test
    fun `one block is one entry however often it is put`() {
        highlightCacheClear()
        val code = block(0, 1_000)
        repeat(5) { highlightCachePut(code, "kotlin", false, ink) }
        // A re-computed block replaces its entry: the character count is not five blocks'.
        assertEquals(1 to 1_000, highlightCacheStats())
        // An empty result is cached once, not once per attempt.
        repeat(3) { highlightCachePut(code, "kotlin", false, ink, emptyList()) }
        assertEquals(1 to 1_000, highlightCacheStats())
        assertNotNull(highlightCacheGet(code, "kotlin", false, ink))
    }

    @Test
    fun `the character budget evicts before the entry cap`() {
        highlightCacheClear()
        val chars = 100_000
        val perBudget = HIGHLIGHT_CACHE_MAX_CHARS / chars // 20 entries
        assertTrue(perBudget < HIGHLIGHT_CACHE_SIZE, "the character budget is the tighter of the two")

        for (i in 0 until perBudget + 5) highlightCachePut(block(i, chars), "kotlin", false, ink)
        val (entries, total) = highlightCacheStats()
        assertEquals(perBudget, entries, "entries are bounded by the characters they hold")
        assertEquals(HIGHLIGHT_CACHE_MAX_CHARS, total, "and the characters by the budget")
        // The least recently used went first: the five oldest.
        for (i in 0 until 5) assertNull(highlightCacheGet(block(i, chars), "kotlin", false, ink), "entry $i evicted")
        for (i in 5 until perBudget + 5) assertNotNull(highlightCacheGet(block(i, chars), "kotlin", false, ink), "entry $i kept")
    }

    @Test
    fun `the entry just read is the one that survives eviction`() {
        highlightCacheClear()
        val chars = 100_000
        val perBudget = HIGHLIGHT_CACHE_MAX_CHARS / chars
        for (i in 0 until perBudget) highlightCachePut(block(i, chars), "kotlin", false, ink)
        assertEquals(perBudget, highlightCacheStats().first)

        // Reading the oldest entry makes the second oldest the least recently used…
        assertNotNull(highlightCacheGet(block(0, chars), "kotlin", false, ink))
        highlightCachePut(block(perBudget, chars), "kotlin", false, ink)

        // …so that one goes, and the one just read stays.
        assertNull(highlightCacheGet(block(1, chars), "kotlin", false, ink))
        assertNotNull(highlightCacheGet(block(0, chars), "kotlin", false, ink))
        assertNotNull(highlightCacheGet(block(perBudget, chars), "kotlin", false, ink))
        assertTrue(highlightCacheStats().second <= HIGHLIGHT_CACHE_MAX_CHARS)
    }

    @Test
    fun `the entry cap still holds for many small blocks`() {
        highlightCacheClear()
        for (i in 0 until HIGHLIGHT_CACHE_SIZE + 20) highlightCachePut("small $i", "kotlin", false, ink)
        assertEquals(HIGHLIGHT_CACHE_SIZE, highlightCacheStats().first)
        assertNull(highlightCacheGet("small 0", "kotlin", false, ink))
        assertNotNull(highlightCacheGet("small ${HIGHLIGHT_CACHE_SIZE + 19}", "kotlin", false, ink))
        highlightCacheClear()
        assertEquals(0 to 0, highlightCacheStats())
    }
}

/**
 * The same budget, drawn: a 421-line Kotlin fence is coloured at its head and
 * plain after the cut in the composed [CodeBlock] — the string is the block's
 * whole text (so the wrap branch's line slices stay valid) and its spans stop
 * at [highlightSliceEnd].
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "w412dp-h1600dp-xxhdpi")
class P6yCodeBlockHighlightBudgetComposeTest {
    @get:Rule val compose = createComposeRule()

    private val code = (1..421).joinToString("\n") { "val v$it = $it" }

    /** The text of every node in the tree: the no-wrap branch draws the block as one. */
    private fun texts(): List<AnnotatedString> =
        compose.onAllNodes(SemanticsMatcher("any node") { true }, useUnmergedTree = true)
            .fetchSemanticsNodes()
            .mapNotNull { it.config.getOrNull(SemanticsProperties.Text) }
            .flatten()

    @Test
    fun `changing only the uncoloured suffix reuses prefix spans without painting stale text`() {
        highlightCacheClear()
        try {
            val original = "$code\n// previous suffix"
            val latest = "$code\n// current suffix"
            val source = androidx.compose.runtime.mutableStateOf(original)
            compose.setContent {
                HapiTheme(darkTheme = false, dynamicColor = false) {
                    CodeBlock(code = source.value, language = "kotlin", showActions = false)
                }
            }
            compose.waitUntil(5_000) { texts().any { it.text == original && it.spanStyles.isNotEmpty() } }
            val spans = texts().single { it.text == original }.spanStyles
            assertEquals(1 to highlightSliceEnd(original), highlightCacheStats())
            source.value = latest
            compose.waitForIdle()
            assertTrue(texts().none { it.text == original })
            assertEquals(spans, texts().single { it.text == latest }.spanStyles)
            assertEquals(1 to highlightSliceEnd(latest), highlightCacheStats())
        } finally {
            highlightCacheClear()
        }
    }

    @Test
    fun `a 421-line block is coloured at the head and plain after the cut`() {
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                Surface(Modifier.fillMaxSize()) {
                    Box(Modifier.fillMaxSize()) {
                        CodeBlock(code = code, language = "kotlin", showActions = false)
                    }
                }
            }
        }
        compose.waitForIdle()

        val whole = texts().firstOrNull { it.text.length == code.length }
        assertNotNull(whole, "the block draws its whole text: ${texts().map { it.text.length }}")
        assertEquals(code, whole.text, "the plain remainder is in the same string")

        // The colour is computed off the main thread (`produceState` +
        // `Dispatchers.Default`): wait for the frame it lands on.
        compose.waitUntil(10_000) { texts().any { it.spanStyles.isNotEmpty() } }
        val coloured = texts().first { it.text.length == code.length }
        val end = highlightSliceEnd(code)
        assertTrue(end in 1 until code.length, "the fixture is past the cap")
        assertTrue(coloured.spanStyles.any { it.start < 200 }, "the head is coloured, not the whole block grey")
        assertTrue(coloured.spanStyles.all { it.end <= end }, "the tail is plain")
        assertTrue(coloured.spanStyles.none { it.start >= end }, "no span after the cut")
    }
}
