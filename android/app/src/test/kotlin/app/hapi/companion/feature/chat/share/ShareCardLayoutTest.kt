package app.hapi.companion.feature.chat.share

import kotlin.math.abs
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue

class ShareCardLayoutTest {

    /** Deterministic metrics: every character is [charWidth] wide, bold is wider. */
    private class FakeMeasurer(private val charWidth: Float = 10f) : ShareTextMeasurer {
        override fun measureText(text: String, style: ShareCardTextStyle): Float =
            text.length * charWidthFor(style)

        override fun measureRun(text: String, style: ShareCardTextStyle, inline: ShareInlineStyle): Float =
            text.length * charWidthFor(style) * if (inline.bold) 1.2f else 1f

        override fun lineHeight(style: ShareCardTextStyle): Float = when (style) {
            ShareCardTextStyle.TITLE -> 20f
            ShareCardTextStyle.META -> 12f
            ShareCardTextStyle.USER, ShareCardTextStyle.AGENT -> 14f
            ShareCardTextStyle.FOOTER -> 10f
            ShareCardTextStyle.CODE -> 16f
            ShareCardTextStyle.CODE_LABEL -> 10f
            ShareCardTextStyle.TABLE, ShareCardTextStyle.TABLE_HEADER -> 14f
        }

        private fun charWidthFor(style: ShareCardTextStyle): Float = when (style) {
            ShareCardTextStyle.CODE, ShareCardTextStyle.CODE_LABEL -> charWidth * 0.6f
            ShareCardTextStyle.TABLE, ShareCardTextStyle.TABLE_HEADER -> charWidth * 0.8f
            else -> charWidth
        }
    }

    private fun segment(role: String, text: String) =
        ShareTurnSegment(role, ShareTurnSegmentKind.TEXT, text)

    private fun code(role: String, text: String) =
        ShareTurnSegment(role, ShareTurnSegmentKind.CODE, text)

    /** A picture segment whose bytes key is `generated:<id>`. */
    private fun picture(label: String, id: String = "img-1") =
        ShareTurnSegment(
            role = "assistant",
            kind = ShareTurnSegmentKind.IMAGE,
            text = label,
            media = ShareMediaRef.Generated(id, label, "image/png"),
        )

    // -------------------------------------------------------------- wrap --

    @Test fun wordsFillLinesGreedily() {
        val lines = ShareCardLayout.wrapText("aaa bb cc", 50f, ShareCardTextStyle.AGENT, FakeMeasurer())
        assertEquals(listOf("aaa", "bb cc"), lines)
    }

    @Test fun oversizedWordsSplitByCharacter() {
        val lines = ShareCardLayout.wrapText("abcdefghijkl", 50f, ShareCardTextStyle.AGENT, FakeMeasurer())
        assertEquals(listOf("abcde", "fghij", "kl"), lines)
    }

    @Test fun oversizedWordAfterAFittingWordStartsAFreshLine() {
        val lines = ShareCardLayout.wrapText("ab cdefghij", 50f, ShareCardTextStyle.AGENT, FakeMeasurer())
        assertEquals(listOf("ab", "cdefg", "hij"), lines)
    }

    @Test fun paragraphBreaksSurviveWrapping() {
        val lines = ShareCardLayout.wrapText("first\n\nsecond", 500f, ShareCardTextStyle.AGENT, FakeMeasurer())
        assertEquals(listOf("first", "", "second"), lines)
    }

    @Test fun unspacedScriptsWrapByCharacter() {
        val text = "一二三四五"
        val lines = ShareCardLayout.wrapText(text, 20f, ShareCardTextStyle.AGENT, FakeMeasurer())
        assertEquals(listOf("一二", "三四", "五"), lines)
    }

    // --------------------------------------------------------- rich runs --

    @Test fun richRunsWrapAsOneLineAndKeepTheirStyles() {
        val runs = listOf(
            ShareInlineRun("plain "),
            ShareInlineRun("bold", ShareInlineStyle(bold = true)),
            ShareInlineRun(" and "),
            ShareInlineRun("code", ShareInlineStyle(code = true)),
        )
        val lines = ShareCardLayout.wrapRuns(runs, 400f, ShareCardTextStyle.AGENT, FakeMeasurer())

        assertEquals(1, lines.size)
        // Every run survived, in order, styles intact (A).
        assertEquals(listOf("plain ", "bold", " and ", "code"), lines.single().map { it.text })
        assertTrue(lines.single()[1].inline.bold)
        assertTrue(lines.single()[3].inline.code)
    }

    @Test fun richRunsBreakBetweenWordsWithoutLosingThem() {
        val runs = listOf(ShareInlineRun("aaaa bbbb cccc"))
        val lines = ShareCardLayout.wrapRuns(runs, 50f, ShareCardTextStyle.AGENT, FakeMeasurer())
        assertEquals(listOf("aaaa", "bbbb", "cccc"), lines.map { line -> line.joinToString("") { it.text } })
    }

    @Test fun aCodeChipCountsItsPaddingInTheWrap() {
        val metrics = ShareCardMetrics(width = 200f, padding = 0f)
        val measurer = FakeMeasurer()
        val run = ShareInlineRun("abcd", ShareInlineStyle(code = true))
        assertEquals(40f + 2 * metrics.inlineCodePadding, ShareCardLayout.runWidth(run, ShareCardTextStyle.AGENT, measurer, metrics))
    }

    // ----------------------------------------------------- code blocks (B) --

    @Test fun aFenceIsPlacedAsACodeBlockWithItsLabel() {
        val layout = ShareCardLayout.layoutShareCard(
            title = "t",
            metadataLabels = emptyList(),
            segments = listOf(segment("assistant", "```kotlin\nval a = 1\nval b = 2\n```")),
            measurer = FakeMeasurer(),
        )
        val block = layout.codeBlocks.single()
        assertEquals("KOTLIN", block.language)
        assertEquals(listOf("val a = 1", "val b = 2"), block.lines)
        val metrics = ShareCardMetrics(width = 1080f)
        val measurer = FakeMeasurer()
        // The label band, then two mono lines, inside one box (B).
        val labelHeight = measurer.lineHeight(ShareCardTextStyle.CODE_LABEL) + metrics.codeLabelGap
        assertEquals(block.top + metrics.codePadding + labelHeight, block.labelBottom, 0.5f)
        assertEquals(
            block.labelBottom + 2 * measurer.lineHeight(ShareCardTextStyle.CODE) + metrics.codePadding,
            block.bottom,
            0.5f,
        )
        assertEquals(block.top + 2 * 24f + labelHeight + 2 * 16f, block.bottom, 0.5f)
        // The fence's own source never becomes a text line.
        assertTrue(layout.lines.none { it.text.contains("```") })
        assertEquals(true, layout.hasCode)
        assertEquals("val a = 1\nval b = 2", layout.codeText)
    }

    @Test fun longCodeLinesBreakByCharacterInsideTheBox() {
        val long = "x".repeat(300)
        val metrics = ShareCardMetrics(width = 1080f)
        val layout = ShareCardLayout.layoutShareCard(
            title = "t",
            metadataLabels = emptyList(),
            segments = listOf(code("assistant", long)),
            measurer = FakeMeasurer(),
            metrics = metrics,
        )
        val block = layout.codeBlocks.single()
        assertTrue(block.lines.size > 1, "a 300-char line wraps")
        val innerWidth = metrics.contentWidth - 2 * metrics.codePadding
        val widest = block.lines.maxOf { FakeMeasurer().measureText(it, ShareCardTextStyle.CODE) }
        assertTrue(widest <= innerWidth + 0.5f, "every code line stays inside the box")
        // Nothing was dropped: the whole line is on the card.
        assertEquals(long, block.lines.joinToString(""))
    }

    @Test fun indentationIsPreservedInACodeBlock() {
        val layout = ShareCardLayout.layoutShareCard(
            title = "t",
            metadataLabels = emptyList(),
            segments = listOf(code("assistant", "def f():\n    return 1")),
            measurer = FakeMeasurer(),
        )
        assertEquals(listOf("def f():", "    return 1"), layout.codeBlocks.single().lines)
    }

    @Test fun anUnwrappedCodeBlockClipsItsLongLines() {
        val layout = ShareCardLayout.layoutShareCard(
            title = "t",
            metadataLabels = emptyList(),
            segments = listOf(code("assistant", "y".repeat(300))),
            measurer = FakeMeasurer(),
            codeWrap = false,
        )
        val block = layout.codeBlocks.single()
        assertEquals(1, block.lines.size, "wrap off keeps one line per source line")
        assertTrue(block.lines.single().endsWith("…"), "the clipped line is closed by an ellipsis")
    }

    @Test fun aCodeBlockTooTallForTheCardIsClippedAndTheFooterSurvives() {
        val body = (1..200).joinToString("\n") { "line $it" }
        val layout = ShareCardLayout.layoutShareCard(
            title = "t",
            metadataLabels = emptyList(),
            segments = listOf(code("assistant", body)),
            measurer = FakeMeasurer(),
            maxHeightPx = 600f,
        )
        assertTrue(layout.truncated)
        assertTrue(layout.height <= 600f)
        val block = layout.codeBlocks.single()
        assertTrue(block.lines.size < 200, "the block was cut, not the whole budget")
        assertTrue(block.bottom <= layout.dividerTop, "the closing rule still follows the block")
        assertTrue(layout.lines.any { it.style == ShareCardTextStyle.FOOTER })
    }

    // ---------------------------------------------------------- tables (C) --

    @Test fun aTableIsPlacedWithAHeaderAndOneRowHeight() {
        val metrics = ShareCardMetrics(width = 1080f)
        val layout = ShareCardLayout.layoutShareCard(
            title = "t",
            metadataLabels = emptyList(),
            segments = listOf(segment("assistant", "| a | b |\n| --- | --- |\n| 1 | 2 |\n| 3 | 4 |")),
            measurer = FakeMeasurer(),
            metrics = metrics,
        )
        val table = layout.tables.single()
        assertEquals(listOf("a", "b"), table.header)
        assertEquals(listOf(listOf("1", "2"), listOf("3", "4")), table.rows)
        assertEquals(2, table.columnWidths.size)
        assertTrue(table.headerHeight > 0f && table.rowHeight > 0f)
        // Grid geometry adds up: header + two rows is the box.
        assertTrue(abs((table.top + table.headerHeight + 2 * table.rowHeight) - table.bottom) < 0.5f)
        assertTrue(abs(table.headerHeight - (14f + 2 * metrics.tableCellPaddingY)) < 0.5f)
        assertTrue(table.right <= metrics.width - metrics.padding + 0.5f)
    }

    @Test fun aWideTableClipsItsCellsInsteadOfOverflowing() {
        val metrics = ShareCardMetrics(width = 480f)
        val wide = (1..6).joinToString(" | ") { "column-$it-with-a-long-name" }
        val divider = (1..6).joinToString(" | ") { "---" }
        val layout = ShareCardLayout.layoutShareCard(
            title = "t",
            metadataLabels = emptyList(),
            segments = listOf(segment("assistant", "| $wide |\n| $divider |")),
            measurer = FakeMeasurer(),
            metrics = metrics,
        )
        val table = layout.tables.single()
        assertEquals(6, table.columnWidths.size, "every column is still on the card")
        assertTrue(
            table.columnWidths.sum() <= metrics.contentWidth + 0.5f,
            "the columns were scaled into the content width",
        )
        assertTrue(table.header.all { it.endsWith("…") }, "clipped cells say so: ${table.header}")
    }

    // -------------------------------------------------------- pictures (D) --

    @Test fun aPictureIsPlacedAtItsAspectRatioInsideTheBudgets() {
        val metrics = ShareCardMetrics(width = 1080f)
        val layout = ShareCardLayout.layoutShareCard(
            title = "t",
            metadataLabels = emptyList(),
            segments = listOf(picture("shot.png")),
            measurer = FakeMeasurer(),
            metrics = metrics,
            imageSizes = mapOf("generated:img-1" to ShareImageSize(4000, 1000)),
        )
        val image = layout.images.single()
        val width = image.right - image.left
        val height = image.bottom - image.top
        assertTrue(height <= metrics.imageMaxHeight + 0.5f, "the picture respects the height budget")
        assertTrue(abs(width / height - 4f) < 0.02f, "the source aspect ratio survives (4:1)")
        assertTrue(image.left >= metrics.padding - 0.5f && image.right <= metrics.width - metrics.padding + 0.5f)
    }

    @Test fun aTallPictureIsCappedByHeightAndCentred() {
        val metrics = ShareCardMetrics(width = 1080f)
        val layout = ShareCardLayout.layoutShareCard(
            title = "t",
            metadataLabels = emptyList(),
            segments = listOf(picture("tall.png")),
            measurer = FakeMeasurer(),
            metrics = metrics,
            imageSizes = mapOf("generated:img-1" to ShareImageSize(500, 4000)),
        )
        val image = layout.images.single()
        assertTrue(abs((image.bottom - image.top) - metrics.imageMaxHeight) < 0.5f)
        // Narrower than the content width, so it is centred.
        val leftGap = image.left - metrics.padding
        val rightGap = metrics.width - metrics.padding - image.right
        assertTrue(abs(leftGap - rightGap) < 0.5f, "the capped picture is centred")
    }

    @Test fun aPictureWithoutBytesFallsBackToItsFileName() {
        val layout = ShareCardLayout.layoutShareCard(
            title = "t",
            metadataLabels = emptyList(),
            segments = listOf(picture("shot.png")),
            measurer = FakeMeasurer(),
            // No imageSizes: the picture could not be read (D's degradation).
        )
        assertTrue(layout.images.isEmpty())
        assertTrue(layout.lines.any { it.text.contains("shot.png") }, "the file name stands in")
    }

    @Test fun aTapFindsThePictureItLandedOn() {
        val metrics = ShareCardMetrics(width = 1080f)
        val layout = ShareCardLayout.layoutShareCard(
            title = "t",
            metadataLabels = emptyList(),
            segments = listOf(picture("shot.png")),
            measurer = FakeMeasurer(),
            metrics = metrics,
            imageSizes = mapOf("generated:img-1" to ShareImageSize(1000, 500)),
        )
        val image = layout.images.single()
        // The preview draws the card fitted into its box: 1:2 here.
        val boxWidth = layout.width / 2f
        val boxHeight = layout.height / 2f
        assertEquals(
            image,
            layout.imageAt(boxWidth, boxHeight, ((image.left + image.right) / 2f) / 2f, ((image.top + image.bottom) / 2f) / 2f),
        )
        assertEquals(null, layout.imageAt(boxWidth, boxHeight, 1f, 1f), "a tap on the margin hits nothing")
    }

    // ------------------------------------------------------------ layout --

    @Test fun headerBodyAndFooterLandInsideTheCard() {
        val measurer = FakeMeasurer()
        val metrics = ShareCardMetrics(width = 1080f)
        val layout = ShareCardLayout.layoutShareCard(
            title = "Session title",
            metadataLabels = listOf("Codex", "MacBook"),
            segments = listOf(segment("user", "the question"), segment("assistant", "the answer")),
            measurer = measurer,
            metrics = metrics,
        )

        val contentRight = layout.width - metrics.padding
        val titleLines = layout.lines.filter { it.style == ShareCardTextStyle.TITLE }
        val captionLines = layout.lines.filter { it.style == ShareCardTextStyle.META }
        val userLines = layout.lines.filter { it.style == ShareCardTextStyle.USER }
        val agentLines = layout.lines.filter { it.style == ShareCardTextStyle.AGENT }
        val footerLines = layout.lines.filter { it.style == ShareCardTextStyle.FOOTER }

        // Header at the top-left, in order.
        assertTrue(titleLines.first().left == metrics.padding && titleLines.first().top == metrics.padding)
        assertTrue(captionLines.first().top > titleLines.last().top)

        // One bubble per user segment, right-aligned, containing its lines.
        assertEquals(1, layout.bubbles.size)
        val bubble = layout.bubbles.single()
        assertEquals(contentRight, bubble.right)
        assertTrue(userLines.all { it.left >= bubble.left && it.left + measurer.measureText(it.text, it.style) <= bubble.right })
        assertTrue(userLines.all { it.top >= bubble.top && it.top + measurer.lineHeight(it.style) <= bubble.bottom })

        // Assistant text opens at the left margin under the bubble.
        assertTrue(agentLines.all { it.left == metrics.padding })
        assertTrue(agentLines.first().top >= bubble.bottom)

        // Footer right-aligned above the bottom edge, rule above the text.
        val footer = footerLines.single()
        assertEquals(contentRight, footer.left + measurer.measureText(footer.text, ShareCardTextStyle.FOOTER))
        assertTrue(layout.dividerTop < footer.top)
        assertTrue(footer.top + measurer.lineHeight(ShareCardTextStyle.FOOTER) <= layout.height)
        assertEquals(false, layout.truncated)
    }

    @Test fun everyLineStaysWithinTheContentWidth() {
        val measurer = FakeMeasurer()
        val layout = ShareCardLayout.layoutShareCard(
            title = "t",
            metadataLabels = listOf("a"),
            segments = listOf(
                segment("user", "x".repeat(400)),
                segment("assistant", "y".repeat(400)),
            ),
            measurer = measurer,
        )
        val contentRight = layout.width - ShareCardMetrics(width = 1080f).padding
        assertTrue(layout.lines.all { it.left + measurer.measureText(it.text, it.style) <= contentRight + 0.5f })
    }

    @Test fun longTurnsCutOffInsteadOfGrowingUnbounded() {
        val measurer = FakeMeasurer()
        val segments = (0 until 200).map { segment("assistant", "line number $it") }
        val layout = ShareCardLayout.layoutShareCard(
            title = "t",
            metadataLabels = emptyList(),
            segments = segments,
            measurer = measurer,
            maxHeightPx = 600f,
        )
        assertTrue(layout.truncated)
        assertTrue(layout.height <= 600f + 100f)
        assertTrue(layout.lines.any { it.style == ShareCardTextStyle.AGENT && it.text == "…" })
        // Far from all two hundred segments made it onto the card.
        assertTrue(layout.lines.count { it.style == ShareCardTextStyle.AGENT && it.text != "…" } < 200)
    }

    @Test fun singleOversizeSegmentIsClippedInsteadOfCroppingTheFooter() {
        val measurer = FakeMeasurer()
        val layout = ShareCardLayout.layoutShareCard(
            title = "t",
            metadataLabels = emptyList(),
            segments = listOf(segment("assistant", "z".repeat(2_000))),
            measurer = measurer,
            maxHeightPx = 300f,
        )
        assertTrue(layout.truncated)
        assertTrue(layout.height <= 300f)
        // The oversize segment was clipped to the lines that fit...
        val bodyLines = layout.lines.filter { it.style == ShareCardTextStyle.AGENT && it.text != "…" }
        assertTrue(bodyLines.isNotEmpty())
        // ...closed by an ellipsis run...
        assertTrue(layout.lines.any { it.style == ShareCardTextStyle.AGENT && it.text == "…" })
        // ...with the footer still inside the capped height.
        val footer = layout.lines.single { it.style == ShareCardTextStyle.FOOTER }
        assertTrue(footer.top + measurer.lineHeight(ShareCardTextStyle.FOOTER) <= layout.height)
        assertTrue(layout.dividerTop < footer.top)
    }

    @Test fun emptyTurnsStillProduceAHeaderAndFooter() {
        val layout = ShareCardLayout.layoutShareCard(
            title = "Empty session",
            metadataLabels = emptyList(),
            segments = emptyList(),
            measurer = FakeMeasurer(),
        )
        assertTrue(layout.lines.any { it.style == ShareCardTextStyle.TITLE })
        assertTrue(layout.lines.any { it.style == ShareCardTextStyle.FOOTER })
        assertTrue(layout.bubbles.isEmpty())
        assertEquals(false, layout.truncated)
    }
}
