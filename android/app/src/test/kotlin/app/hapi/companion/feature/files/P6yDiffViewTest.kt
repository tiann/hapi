package app.hapi.companion.feature.files

import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.width
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import app.hapi.companion.ui.components.DIFF_WIDTH_CANDIDATE_LIMIT
import app.hapi.companion.ui.components.DiffRow
import app.hapi.companion.ui.components.DiffTextSize
import app.hapi.companion.ui.components.DiffView
import app.hapi.companion.ui.components.buildDiffRows
import app.hapi.companion.ui.components.chooseDiffContentWidth
import app.hapi.companion.ui.components.diffBodyFontSize
import app.hapi.companion.ui.components.diffBodyLineHeight
import app.hapi.companion.ui.components.diffContentRange
import app.hapi.companion.ui.components.diffDisplayColumns
import app.hapi.companion.ui.components.diffGutterFontSize
import app.hapi.companion.ui.components.diffGutterTextStyle
import app.hapi.companion.ui.components.diffMarkerRange
import app.hapi.companion.ui.components.diffRowTextStyle
import app.hapi.companion.ui.components.widestDiffLines
import app.hapi.companion.ui.markdown.CodeWrapState
import app.hapi.companion.ui.markdown.LocalCodeWrap
import app.hapi.companion.ui.theme.HapiLightExtendedColors
import app.hapi.companion.ui.theme.HapiTheme
import app.hapi.companion.ui.theme.HapiTokensLight
import app.hapi.companion.ui.theme.HapiTypography
import app.hapi.protocol.git.DiffFile
import app.hapi.protocol.git.UnifiedDiffParser
import kotlin.math.abs
import kotlin.test.assertEquals
import kotlin.test.assertNotEquals
import kotlin.test.Test
import kotlin.test.assertTrue
import org.junit.Rule
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/**
 * P6y-B — the Android diff renderer at parity with web `DiffView.tsx`'s
 * `DiffInlineView`:
 *
 *  - one mono family (`HapiTypography.monoFamily`) for the wrapped and the
 *    scrolled row, instead of the platform `FontFamily.Monospace` in one branch
 *    and the app token in the other;
 *  - a context row reads in the body colour (`--app-fg`), and the `+`/`-`/space
 *    marker is a span of its own at `--app-hint`/90, independent of the row;
 *  - the web's two sizes — `text-xs` (12/16) and `text-sm leading-6` (14/24) —
 *    with the number columns sized apart from the code, as the web sizes them;
 *  - the horizontal scroller's width measured with `TextMeasurer` over the
 *    widest rows, so a CJK or emoji line's tail can be scrolled into view
 *    instead of sitting past a `chars × advance` estimate.
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "w412dp-h1600dp-xxhdpi")
class P6yDiffViewTest {

    @get:Rule val compose = createComposeRule()

    private val colors = HapiLightExtendedColors

    /** Web `--app-fg`: the body colour a context row reads in. */
    private val bodyText = HapiTokensLight.fg

    /** One hunk: a context line, a removed one and an added one. */
    private val sample = """
        --- a/src/app.ts
        +++ b/src/app.ts
        @@ -1,2 +1,2 @@
         keep
        -old
        +new
    """.trimIndent()

    /** Rows of [sample]: 0 the hunk header, 1 context, 2 removed, 3 added. */
    private fun rows(size: DiffTextSize = DiffTextSize.COMPACT): List<DiffRow> =
        buildDiffRows(UnifiedDiffParser.parse(sample).single(), colors, size, bodyText)

    private fun spanAt(row: DiffRow, range: IntRange): AnnotatedString.Range<SpanStyle> =
        row.body.spanStyles.single { span -> span.start == range.first && span.end == range.last + 1 }

    /** The marker's own span (web `DiffInlineView`'s `text-[var(--app-hint)]/90` prefix cell). */
    private fun markerSpan(row: DiffRow): AnnotatedString.Range<SpanStyle> =
        spanAt(row, diffMarkerRange(row.body.text))

    /** The code after the marker — the span that carries the row's text colour. */
    private fun contentSpan(row: DiffRow): AnnotatedString.Range<SpanStyle> =
        spanAt(row, diffContentRange(row.body.text))

    // ------------------------------------------- one family for both branches --

    @Test
    fun `wrapped and unwrapped rows draw the app's mono family, not the platform one`() {
        for (size in DiffTextSize.values()) {
            assertEquals(HapiTypography.monoFamily, diffRowTextStyle(size).fontFamily, "row family at $size")
            assertEquals(HapiTypography.monoFamily, diffGutterTextStyle(size).fontFamily, "gutter family at $size")
            assertNotEquals<FontFamily?>(
                FontFamily.Monospace,
                diffRowTextStyle(size).fontFamily,
                "the platform mono, which the wrapped branch used to draw: $size",
            )
        }
        // The number columns share the row's line box and differ only in size —
        // both branches draw a row from `diffRowTextStyle(size)` and its gutter
        // sibling, so the wrapped branch and the scroll branch cannot drift apart.
        val comfortable = diffRowTextStyle(DiffTextSize.COMFORTABLE)
        val gutter = diffGutterTextStyle(DiffTextSize.COMFORTABLE)
        assertEquals(comfortable.fontFamily, gutter.fontFamily)
        assertEquals(comfortable.lineHeight, gutter.lineHeight)
        assertNotEquals(comfortable.fontSize, gutter.fontSize, "the web sizes the columns apart from the code")
    }

    // ------------------------------------------------ the web's row colours --

    @Test
    fun `a context row reads in the body colour and its marker in the hint colour`() {
        val context = rows()[1]

        assertEquals(bodyText, contentSpan(context).item.color)
        // Not the inline-code colour the row used before: an unchanged line is
        // body text, not a code span (web `--app-fg`).
        assertNotEquals(colors.inlineCodeForeground, contentSpan(context).item.color)
        // Web `text-[var(--app-hint)]/90` on the marker alone.
        assertEquals(colors.hint.copy(alpha = 0.9f), markerSpan(context).item.color)
        // Web `text-[var(--app-hint)]/80` on the number columns.
        assertEquals(colors.hint.copy(alpha = 0.8f), context.gutter.spanStyles.single().item.color)
        // A context row keeps the canvas under it.
        assertEquals(Color.Transparent, context.background)
        // …and its marker is the space the splitter writes, not a +/-.
        assertEquals(" ", context.body.text.substring(diffMarkerRange(context.body.text).first, diffMarkerRange(context.body.text).last + 1))
    }

    @Test
    fun `added and removed rows keep their tints and the same marker grey`() {
        val sampleRows = rows()
        val context = sampleRows[1]
        val removed = sampleRows[2]
        val added = sampleRows[3]

        assertEquals(colors.diffAddBackground, added.background)
        assertEquals(colors.diffAddText, contentSpan(added).item.color)
        assertEquals(colors.diffRemoveBackground, removed.background)
        assertEquals(colors.diffRemoveText, contentSpan(removed).item.color)

        // The marker is its own span at hint/90 on every row — the same grey on
        // a tinted row as on a plain one, which the row colour cannot reach.
        val marker = markerSpan(context).item
        assertEquals(marker, markerSpan(added).item)
        assertEquals(marker, markerSpan(removed).item)
        assertNotEquals(colors.diffAddText, markerSpan(added).item.color)
        assertNotEquals(colors.diffRemoveText, markerSpan(removed).item.color)

        // Marker cell (`"  +"`) then the code, which is what makes the split a
        // span boundary rather than a second `Text` in the scroll branch.
        val markerAt = diffMarkerRange(added.body.text)
        val contentAt = diffContentRange(added.body.text)
        assertEquals("  ", added.body.text.substring(0, markerAt.first))
        assertEquals("+", added.body.text.substring(markerAt.first, markerAt.last + 1))
        assertEquals(" new", added.body.text.substring(contentAt.first, contentAt.last + 1))
        assertEquals("-", removed.body.text.substring(markerAt.first, markerAt.last + 1))

        // A hunk header keeps its hint row and carries no marker span at all.
        assertEquals(colors.diffHunkBackground, sampleRows[0].background)
        assertEquals(colors.hint, sampleRows[0].body.spanStyles.single().item.color)
    }

    // ---------------------------------------------------------- the two sizes --

    @Test
    fun `the size variants are 12 and 14 on their web line boxes`() {
        assertEquals(12.sp, diffBodyFontSize(DiffTextSize.COMPACT))
        assertEquals(16.sp, diffBodyLineHeight(DiffTextSize.COMPACT))
        assertEquals(14.sp, diffBodyFontSize(DiffTextSize.COMFORTABLE))
        assertEquals(24.sp, diffBodyLineHeight(DiffTextSize.COMFORTABLE))

        assertEquals(12.sp, diffRowTextStyle(DiffTextSize.COMPACT).fontSize)
        assertEquals(16.sp, diffRowTextStyle(DiffTextSize.COMPACT).lineHeight)
        assertEquals(14.sp, diffRowTextStyle(DiffTextSize.COMFORTABLE).fontSize)
        assertEquals(24.sp, diffRowTextStyle(DiffTextSize.COMFORTABLE).lineHeight)

        // Web sizes the number columns apart from the code they sit beside:
        // `text-[10px]` when compact, `text-xs leading-6` when comfortable.
        assertEquals(10.sp, diffGutterFontSize(DiffTextSize.COMPACT))
        assertEquals(12.sp, diffGutterFontSize(DiffTextSize.COMFORTABLE))

        // The rows carry the size, in the single-`Text` branch too (a span).
        assertEquals(10.sp, rows(DiffTextSize.COMPACT)[1].gutter.spanStyles.single().item.fontSize)
        assertEquals(12.sp, rows(DiffTextSize.COMFORTABLE)[1].gutter.spanStyles.single().item.fontSize)
    }

    // ------------------------------------------------------------- the width --

    @Test
    fun `display columns count CJK and emoji as two and Latin as one`() {
        assertEquals(0, diffDisplayColumns(""))
        assertEquals(4, diffDisplayColumns("abcd"))
        assertEquals(8, diffDisplayColumns("这".repeat(4)), "four CJK characters, two columns each")
        assertEquals(2, diffDisplayColumns("😀"))
        assertEquals(6, diffDisplayColumns("😀".repeat(3)))
        assertEquals(2, diffDisplayColumns("Ａ"), "fullwidth Latin")
        assertEquals(2, diffDisplayColumns("한"), "Hangul syllable")
        assertEquals(3, diffDisplayColumns("a中"), "one Latin column plus two")
    }

    @Test
    fun `the chosen content width is the measured row, not the character count`() {
        // Ten CJK characters are twenty columns. A mono advance times the
        // *character count* — the estimate this replaced — is half of what the
        // row's glyphs take, which is how the tail of such a line sat past the
        // scroller's reach.
        val line = "测".repeat(10)
        val advance = 7.2f
        val measured = advance * diffDisplayColumns(line)
        val charCount = advance * line.length
        assertTrue(measured > charCount, "two columns a glyph: $measured vs $charCount")

        val content = chooseDiffContentWidth(availableDp = 100.dp, measuredMaxDp = measured.dp)
        assertTrue(content >= measured.dp, "the scroller reaches the whole measured row: $content")
        assertEquals(measured + 28f, content.value, 0.01f, "the row's horizontal padding is added: $content")
        assertTrue(
            content > chooseDiffContentWidth(availableDp = 100.dp, measuredMaxDp = charCount.dp),
            "wider than the row count-columns were guessed at",
        )

        // A diff narrower than the viewport keeps the viewport's width, so the
        // row backgrounds still reach both edges.
        assertEquals(300.dp, chooseDiffContentWidth(availableDp = 300.dp, measuredMaxDp = 10.dp))
        // The padding a caller knows about is the padding used.
        assertEquals(140.dp, chooseDiffContentWidth(availableDp = 100.dp, measuredMaxDp = 120.dp, horizontalPadding = 20.dp))
    }

    @Test
    fun `at most eight of the widest lines are measured`() {
        val lines = (1..40).map { "x".repeat(it) }

        val candidates = widestDiffLines(lines)
        assertEquals(DIFF_WIDTH_CANDIDATE_LIMIT, candidates.size)
        assertEquals(8, candidates.size, "the documented bound")
        assertTrue(candidates.contains("x".repeat(40)), "the widest line is measured: ${candidates.map { it.length }}")
        assertTrue(candidates.all { it.length > 32 }, "…and only the widest hand is: ${candidates.map { it.length }}")

        // A diff no wider than the bound is measured whole.
        assertEquals(listOf("a", "中"), widestDiffLines(listOf("a", "中")))
        assertEquals(emptyList<String>(), widestDiffLines(lines, limit = 0))
        // CJK counts double for the choice too, so a shorter CJK row can be the
        // candidate over a longer Latin one.
        val cjk = "中".repeat(10)
        val latin = "x".repeat(15)
        assertTrue(widestDiffLines(listOf(latin, cjk), limit = 1).single() == cjk, "20 columns beat 15")
    }

    // -------------------------------------------- the size, as it is drawn --

    /** One added line under `--- / +++ / @@` headers — a diff `DiffView` draws whole. */
    private fun diffOf(path: String, body: String): DiffFile = UnifiedDiffParser.parse(
        buildString {
            append("--- a/").append(path).append('\n')
            append("+++ b/").append(path).append('\n')
            append("@@ -1,1 +1,1 @@\n")
            append('+').append(body).append('\n')
        },
    ).single()

    private fun rowHeight(text: String): Float =
        compose.onNodeWithText(text, substring = true, useUnmergedTree = true)
            .fetchSemanticsNode().boundsInRoot.height

    /**
     * The size reaches the drawn row, in both branches: a comfortable row's line
     * box is the web's 24px against the compact one's 16px, and the scrolled
     * branch draws that same box (it used to be the 14/20 style of its own).
     */
    @Test
    fun `a comfortable row draws a 24 line box and the scrolled branch draws it too`() {
        val compactWrapped = diffOf("compact.kt", "val compactWrappedRow = 1")
        val comfortableWrapped = diffOf("comfortable.kt", "val comfortableWrappedRow = 2")
        val comfortableScrolled = diffOf("scrolled.kt", "val comfortableScrolledRow = 3")

        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false, oled = false) {
                Surface(Modifier.fillMaxSize(), color = MaterialTheme.colorScheme.background) {
                    Column(Modifier.width(320.dp)) {
                        CompositionLocalProvider(
                            LocalCodeWrap provides CodeWrapState(wrap = true, onToggle = {}),
                        ) {
                            DiffView(file = compactWrapped, compact = false, size = DiffTextSize.COMPACT)
                            DiffView(file = comfortableWrapped, compact = false, size = DiffTextSize.COMFORTABLE)
                        }
                        CompositionLocalProvider(
                            LocalCodeWrap provides CodeWrapState(wrap = false, onToggle = {}),
                        ) {
                            DiffView(file = comfortableScrolled, compact = false, size = DiffTextSize.COMFORTABLE)
                        }
                    }
                }
            }
        }
        compose.waitForIdle()

        val compact = rowHeight("compactWrappedRow")
        val comfortable = rowHeight("comfortableWrappedRow")
        val scrolled = rowHeight("comfortableScrolledRow")

        // The drawn row follows the declared size: 14sp against 12sp is a sixth
        // taller. The ratio is taken from the sizes rather than from the line
        // boxes because this environment's font decides how much of a box is
        // used — the declared 16/24 boxes are pinned by the style test above.
        assertTrue(comfortable > compact * 1.14f, "a comfortable row is taller: $comfortable vs $compact")
        // The wrapped and the scrolled branch draw the same size for a size —
        // this is the parity that used to be broken, and it holds to the pixel.
        assertTrue(abs(comfortable - scrolled) < 0.5f, "one size, both branches: $comfortable vs $scrolled")
    }
}
