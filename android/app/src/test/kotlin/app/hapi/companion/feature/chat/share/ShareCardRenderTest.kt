package app.hapi.companion.feature.chat.share

import android.graphics.Bitmap
import android.graphics.Color
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/**
 * P6r — what actually lands on the picture: a code block's own fill, label
 * band and mono ink (B), a table's grid and header band (C), and rich runs
 * painted with their emphasis instead of their markdown source (A). Real
 * pixels through Robolectric's native graphics, so a regression in the drawing
 * layer cannot hide behind a passing layout test.
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35])
class ShareCardRenderTest {

    private val codeInk = Color.rgb(0x1F, 0x29, 0x37)
    private val codeFill = Color.rgb(0xF3, 0xF4, 0xF6)
    private val codeLabelFill = Color.rgb(0xE8, 0xEA, 0xED)
    private val tableHeaderFill = Color.rgb(0xF1, 0xF3, 0xF5)
    private val tableFill = Color.rgb(0xF9, 0xFA, 0xFB)
    private val inlineCodeFill = Color.rgb(0xEB, 0xED, 0xF0)
    private val ruleInk = Color.rgb(0xE5, 0xE7, 0xEB)
    private val padding = ShareCardMetrics(width = 1080f).padding

    private fun layoutOf(vararg segments: ShareTurnSegment, codeWrap: Boolean = true): ShareCard =
        ShareCardLayout.layoutShareCard(
            title = "Session",
            metadataLabels = emptyList(),
            segments = segments.toList(),
            measurer = ShareCardBitmap.createMeasurer(),
            codeWrap = codeWrap,
        )

    private fun proseg(body: String) = ShareTurnSegment("assistant", ShareTurnSegmentKind.TEXT, body)

    private fun rowColors(bitmap: Bitmap, y: Int, from: Int, to: Int): List<Int> =
        (from until to).map { x -> bitmap.getPixel(x, y) }

    @Test
    fun aFenceIsDrawnAsABackgroundedCodeBlockWithItsLabel() {
        val layout = layoutOf(proseg("```kotlin\nval answer = 42\n```"))
        val block = layout.codeBlocks.single()
        val card = ShareCardBitmap.renderBitmap(layout)

        // The label band is shaded a shade darker than the body fill.
        assertEquals(codeLabelFill, card.getPixel((block.left + 6).toInt(), (block.top + 6).toInt()))
        // The body sits on the code fill, left of the first glyph.
        assertEquals(codeFill, card.getPixel((block.left + 6).toInt(), (block.labelBottom + 6).toInt()))
        // And the monospace line is drawn in the code ink.
        val lineRow = (block.labelBottom + block.lineHeight * 0.6f).toInt()
        val row = rowColors(card, lineRow, (block.left + block.padding).toInt(), (block.right - 1).toInt())
        assertTrue(row.contains(codeInk), "the code glyphs are inked")
        // Nothing of the fence source survived into the card.
        assertTrue(layout.lines.none { it.text.contains("```") })
    }

    @Test
    fun aTableIsDrawnAsAGridWithAHeaderBand() {
        val layout = layoutOf(proseg("| step | state |\n| --- | --- |\n| build | ok |"))
        val table = layout.tables.single()
        val card = ShareCardBitmap.renderBitmap(layout)

        // Sampled inside the cell area, clear of the box's border and the grid.
        val sampleX = (table.left + table.columnWidths.first() - 8).toInt()
        assertEquals(tableHeaderFill, card.getPixel(sampleX, (table.top + 10).toInt()))
        assertEquals(
            tableFill,
            card.getPixel(sampleX, (table.top + table.headerHeight + 10).toInt()),
        )
        // The rule between the header and its rows crosses the box.
        val ruleY = (table.top + table.headerHeight).toInt()
        val rule = card.getPixel(((table.left + table.right) / 2f).toInt(), ruleY)
        assertTrue(rule != tableHeaderFill && rule != tableFill, "a grid line is drawn here")
        // The column separator between the two columns is drawn too.
        val secondColumnX = (table.left + table.columnWidths.first()).toInt()
        val separator = card.getPixel(secondColumnX, (table.top + table.headerHeight + 4).toInt())
        assertTrue(separator != tableFill, "the column separator is drawn")
    }

    @Test
    fun emphasisIsPaintedInsteadOfItsMarkdownSource() {
        val layout = layoutOf(proseg("**bold** and `code` and [link](https://x.dev)"))
        val line = layout.lines.first { it.style == ShareCardTextStyle.AGENT }
        val card = ShareCardBitmap.renderBitmap(layout)

        assertTrue(line.runs.any { it.inline.bold }, "bold survives as a run")
        assertTrue(line.runs.any { it.inline.code }, "inline code survives as a run")
        assertTrue(line.runs.any { it.inline.link }, "a link survives as a run")
        val drawn = line.runs.joinToString("") { it.text }
        assertTrue(!drawn.contains("**") && !drawn.contains("`") && !drawn.contains("]("), "no source markers: $drawn")
        // The inline code chip is a shaded block behind the glyphs.
        val chipRow = (line.top + heightOf(line) * 0.5f).toInt()
        val row = rowColors(card, chipRow, line.left.toInt(), (line.left + 700).toInt())
        assertTrue(row.contains(inlineCodeFill), "the inline-code chip is drawn")
    }

    /** Line box height of one card line under the renderer's own type scale. */
    private fun heightOf(line: ShareCardLine): Float = when (line.style) {
        ShareCardTextStyle.TITLE -> 46f
        ShareCardTextStyle.META -> 27f
        ShareCardTextStyle.FOOTER -> 24f
        ShareCardTextStyle.CODE, ShareCardTextStyle.TABLE, ShareCardTextStyle.TABLE_HEADER -> 26f
        ShareCardTextStyle.CODE_LABEL -> 17f
        ShareCardTextStyle.USER, ShareCardTextStyle.AGENT -> 31f
    } * 1.24f

    @Test
    fun aStruckWordIsDrawnThrough() {
        val layout = layoutOf(proseg("~~gone~~"))
        val card = ShareCardBitmap.renderBitmap(layout)
        val line = layout.lines.first { it.style == ShareCardTextStyle.AGENT }
        // The strike-through is a stroke across the glyphs: some row of the
        // line carries a horizontal run of ink wider than a single glyph.
        val rows = (line.top.toInt() until (line.top + heightOf(line)).toInt())
        val struck = rows.any { y ->
            rowColors(card, y, line.left.toInt(), (line.left + 120).toInt())
                .count { it != Color.WHITE } >= 20
        }
        assertTrue(struck, "the struck word has a line through it")
    }

    @Test
    fun anEmptyTurnStillPaintsTheFooterRule() {
        val layout = ShareCardLayout.layoutShareCard(
            title = "Empty",
            metadataLabels = emptyList(),
            segments = emptyList(),
            measurer = ShareCardBitmap.createMeasurer(),
        )
        val card = ShareCardBitmap.renderBitmap(layout)
        assertEquals(ruleInk, card.getPixel(card.width / 2, layout.dividerTop.toInt()))
        assertEquals(Color.WHITE, card.getPixel(padding.toInt(), layout.dividerTop.toInt() - 2))
    }
}
