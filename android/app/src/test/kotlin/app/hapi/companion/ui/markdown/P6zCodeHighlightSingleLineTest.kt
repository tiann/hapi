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
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNotNull
import kotlin.test.assertTrue
import org.junit.Rule
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/**
 * P6z C — a block of one enormous line is coloured, not grey.
 *
 * P6y cut the coloured slice at a **line boundary** and, when no boundary fell
 * inside the character budget, coloured nothing at all: a minified bundle pasted
 * as one 100k-character line came back as a grey wall. Now the cut falls on that
 * first line — the whole of it up to [MAX_HIGHLIGHT_SINGLE_LINE_CHARS], and the
 * cap when even that is too long — so the head of the block is coloured and the
 * colour stops at a bounded place. The card ([CodeHighlights.spans]) reads the
 * same function, so it cannot disagree with the thread.
 */
class P6zCodeHighlightSingleLineTest {

    private val ink = 0xFF111827.toInt()

    @Test
    fun `a single line past the character budget is coloured whole, not plain`() {
        val line = "const a=1;" .repeat(10_000) // 100k characters, no newline
        assertEquals(100_000, line.length)
        assertTrue(line.length > MAX_HIGHLIGHT_CHARS, "the fixture is past the 64k character budget")
        assertEquals(line.length, highlightSliceEnd(line), "the whole line is coloured")
    }

    @Test
    fun `a single line past the hard cap is coloured up to it`() {
        val huge = "x".repeat(MAX_HIGHLIGHT_SINGLE_LINE_CHARS + 40_000)
        assertEquals(MAX_HIGHLIGHT_SINGLE_LINE_CHARS, highlightSliceEnd(huge), "bounded by the 256k hard cap")
        // Exactly at the cap is the whole line.
        val atCap = "y".repeat(MAX_HIGHLIGHT_SINGLE_LINE_CHARS)
        assertEquals(atCap.length, highlightSliceEnd(atCap))
    }

    @Test
    fun `a huge first line followed by short ones is split on that first line`() {
        val long = "z".repeat(100_000) + "\nshort\nlines\n"
        val end = highlightSliceEnd(long)
        assertEquals(100_000, end, "the cut is the end of the first line")
        assertEquals('\n', long[end], "and the colour stops where the first line does")
        // A first line over the hard cap stops at the cap instead, inside that line.
        val overCap = "w".repeat(MAX_HIGHLIGHT_SINGLE_LINE_CHARS + 10) + "\nshort\n"
        assertEquals(MAX_HIGHLIGHT_SINGLE_LINE_CHARS, highlightSliceEnd(overCap))
        assertEquals(MAX_HIGHLIGHT_SINGLE_LINE_CHARS, highlightSliceEnd(overCap, maxLines = 1, maxChars = 10))
    }

    @Test
    fun `a boundary inside the budget is still taken before any mid-line cut`() {
        // The old rule keeps priority: a short first line and a huge rest cut on
        // the first line's newline, which is inside the budget.
        val code = "x".repeat(100) + "\n" + "y".repeat(100_000)
        assertEquals(100, highlightSliceEnd(code))
    }

    @Test
    fun `nothing can be coloured without code or without a budget`() {
        assertEquals(0, highlightSliceEnd(""))
        assertEquals(0, highlightSliceEnd("x".repeat(100_000), maxLines = 0))
        assertEquals(0, highlightSliceEnd("x".repeat(100_000), maxChars = 0))
    }

    @Test
    fun `the built string keeps its length and colours the enormous line`() {
        val line = "val answer = 42; " .repeat(4_000) // 68k characters, one line
        assertTrue(line.length > MAX_HIGHLIGHT_CHARS)
        val slice = highlightSlice(line, "kotlin", dark = false, textColorArgb = ink)
        // Nothing is dropped and nothing is appended: the coloured string is the
        // block's own text, of its own length (the wrap branch slices it per line).
        assertEquals(line.length, slice.length)
        assertEquals(line, slice.text)
        assertTrue(slice.spanStyles.isNotEmpty(), "the head of the line carries colour")
        assertTrue(slice.spanStyles.all { it.end <= highlightSliceEnd(line) })
    }

    @Test
    fun `the card and the block cut in the same place`() {
        // Both read highlightSliceEnd: the card's spans stop at `end` and the
        // block keeps the whole text — on an enormous single line too.
        val line = "const a = 1;".repeat(9_000) // 117k characters
        val end = highlightSliceEnd(line)
        assertEquals(line.length, end)
        val card = CodeHighlights.spans(line, "kotlin", dark = false, textColorArgb = ink)
        assertTrue(card.all { it.end <= end })
        val slice = highlightSlice(line, "kotlin", dark = false, textColorArgb = ink)
        assertEquals(line.length, slice.length)
        assertEquals(line, slice.text)
        assertTrue(card.isEmpty() == slice.spanStyles.isEmpty(), "the two agree on whether anything is coloured")
    }
}

/**
 * The same rule, drawn: a fenced block of one ~100k-character line renders its
 * whole text and gets spans on it — not the grey wall P6y produced.
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "w412dp-h1600dp-xxhdpi")
class P6zCodeBlockSingleLineComposeTest {
    @get:Rule val compose = createComposeRule()

    private val code = "const value = compute(1); " .repeat(2_800) // 72.8k characters, no newline

    private fun texts(): List<AnnotatedString> =
        compose.onAllNodes(SemanticsMatcher("any node") { true }, useUnmergedTree = true)
            .fetchSemanticsNodes()
            .mapNotNull { it.config.getOrNull(SemanticsProperties.Text) }
            .flatten()

    @Test
    fun `a seventy kilobyte single line is coloured at its head`() {
        assertTrue(code.length > MAX_HIGHLIGHT_CHARS)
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

        compose.waitUntil(10_000) { texts().any { it.spanStyles.isNotEmpty() } }
        val coloured = texts().first { it.text.length == code.length }
        assertEquals(code, coloured.text)
        assertTrue(coloured.spanStyles.any { it.start < 200 }, "the head is coloured: ${coloured.spanStyles.take(3)}")
        assertTrue(coloured.spanStyles.all { it.end <= highlightSliceEnd(code) })
    }
}