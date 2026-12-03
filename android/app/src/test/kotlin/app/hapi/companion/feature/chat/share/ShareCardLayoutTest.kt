package app.hapi.companion.feature.chat.share

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue

class ShareCardLayoutTest {

    /** Deterministic metrics: every character is [charWidth] wide. */
    private class FakeMeasurer(private val charWidth: Float = 10f) : ShareTextMeasurer {
        override fun measureText(text: String, style: ShareCardTextStyle): Float =
            text.length * charWidth

        override fun lineHeight(style: ShareCardTextStyle): Float = when (style) {
            ShareCardTextStyle.TITLE -> 20f
            ShareCardTextStyle.META -> 12f
            ShareCardTextStyle.USER, ShareCardTextStyle.AGENT -> 14f
            ShareCardTextStyle.FOOTER -> 10f
        }
    }

    private fun segment(role: String, text: String) =
        ShareTurnSegment(role, ShareTurnSegmentKind.TEXT, text)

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

    // --------------------------------------- bounded work, cut-card geometry --

    /** Square characters, and a count of what the layout asks it to measure. */
    private class CountingMeasurer(private val charWidth: Float = 10f) : ShareTextMeasurer {
        var measurements = 0
        var measuredCharacters = 0L

        override fun measureText(text: String, style: ShareCardTextStyle): Float {
            measurements++
            measuredCharacters += text.length
            return text.length * charWidth
        }

        override fun lineHeight(style: ShareCardTextStyle): Float = when (style) {
            ShareCardTextStyle.TITLE -> 20f
            ShareCardTextStyle.META -> 12f
            ShareCardTextStyle.USER, ShareCardTextStyle.AGENT -> 14f
            ShareCardTextStyle.FOOTER -> 10f
        }
    }

    /**
     * The sizes the renderer paints with (see `ShareCardBitmap`), with
     * half-em characters: roughly what prose measures.
     */
    private class ProductionMeasurer : ShareTextMeasurer {
        private fun size(style: ShareCardTextStyle) = when (style) {
            ShareCardTextStyle.TITLE -> 46f
            ShareCardTextStyle.META -> 27f
            ShareCardTextStyle.USER, ShareCardTextStyle.AGENT -> 31f
            ShareCardTextStyle.FOOTER -> 24f
        }

        override fun measureText(text: String, style: ShareCardTextStyle): Float =
            text.length * size(style) / 2f

        override fun lineHeight(style: ShareCardTextStyle): Float = size(style) * 1.24f
    }

    @Test fun wrappingStopsOnceTheLineBudgetIsFilled() {
        val measurer = CountingMeasurer()
        val lines = ShareCardLayout.wrapText("abc def ghi jkl", 30f, ShareCardTextStyle.AGENT, measurer, maxLines = 2)
        // The lines beyond the budget ("ghi jkl") are never looked at: four
        // measurements, where the unlimited wrap needs seven.
        assertEquals(listOf("abc", "def"), lines)
        assertEquals(4, measurer.measurements)
        val unlimited = CountingMeasurer()
        ShareCardLayout.wrapText("abc def ghi jkl", 30f, ShareCardTextStyle.AGENT, unlimited)
        assertEquals(7, unlimited.measurements)
    }

    @Test fun blankLinesDoNotUseUpTheLineBudget() {
        val lines = ShareCardLayout.wrapText("ab\n\ncd", 50f, ShareCardTextStyle.AGENT, FakeMeasurer(), maxLines = 2)
        assertEquals(listOf("ab", "", "cd"), lines)
    }

    // The timeout is part of the check: the previous algorithm measured every
    // shorter prefix of the remainder for every line and does not finish this.
    @Test(timeout = 60_000) fun aHugeUnspacedSegmentCostsBoundedWork() {
        val measurer = CountingMeasurer()
        // 200,000 code points without a space: CJK prose or minified JSON.
        val text = "一二三四五六七八九十".repeat(20_000)
        val layout = ShareCardLayout.layoutShareCard(
            title = "t",
            metadataLabels = emptyList(),
            segments = listOf(segment("assistant", text)),
            measurer = measurer,
        )
        assertTrue(layout.truncated)
        assertTrue(layout.height <= ShareCardLayout.DEFAULT_MAX_HEIGHT_PX)
        // Only the lines that fit are wrapped, and each one costs a handful
        // of short measurements: not a pass over the rest of the segment.
        // (Measuring every shorter prefix, as before, cost about 200,000
        // measurements per line.)
        val bodyLines = layout.lines.count { it.style == ShareCardTextStyle.AGENT }
        assertTrue(bodyLines > 100, "the card should hold hundreds of lines: $bodyLines")
        assertTrue(measurer.measurements < 10 * bodyLines + 40, "measurements: ${measurer.measurements} for $bodyLines lines")
        assertTrue(measurer.measuredCharacters < 2_000_000, "characters measured: ${measurer.measuredCharacters}")
    }

    @Test fun theWrappedLinesAreTheOnesTheCardPlaces() {
        // The budget-limited wrap and an unlimited wrap agree on every line
        // the card has room for.
        val text = ("abcdefghij" + "一二三四五六七八九十").repeat(300)
        val full = ShareCardLayout.wrapText(text, 200f, ShareCardTextStyle.AGENT, FakeMeasurer())
        for (budget in listOf(1, 7, 40)) {
            val limited = ShareCardLayout.wrapText(text, 200f, ShareCardTextStyle.AGENT, FakeMeasurer(), maxLines = budget)
            assertEquals(full.take(budget), limited, "budget $budget")
        }
    }

    @Test fun longTokensNeverSplitASurrogatePair() {
        // Each emoji is two UTF-16 units; lines of five units would cut one.
        val lines = ShareCardLayout.wrapText("😀".repeat(12), 5f, ShareCardTextStyle.AGENT, FakeMeasurer(1f))
        assertTrue(lines.isNotEmpty())
        for (line in lines) {
            assertTrue(line.isNotEmpty() && line.length % 2 == 0, "line split inside a pair: $line")
            assertEquals("😀".repeat(line.length / 2), line)
        }
        assertEquals("😀".repeat(12), lines.joinToString(""))
    }

    @Test fun aCutCardKeepsItsMarkerAndFooterInsideTheCap() {
        val measurer = ProductionMeasurer()
        val metrics = ShareCardMetrics(width = 1080f)
        val turns = listOf(
            listOf(segment("assistant", "x".repeat(40))),
            listOf(segment("user", "x".repeat(400)), segment("assistant", "y".repeat(400))),
            listOf(segment("assistant", "y".repeat(90)), segment("user", "x".repeat(60)), segment("assistant", "z".repeat(300))),
            listOf(segment("assistant", "z".repeat(2_000))),
        )
        for (segments in turns) {
            // Sweep the cap from the smallest height that holds the header
            // and footer (335 with these metrics) up to a tall card.
            var cap = 340f
            while (cap <= 1_500f) {
                val layout = ShareCardLayout.layoutShareCard(
                    title = "A session title",
                    metadataLabels = listOf("Codex", "just now"),
                    segments = segments,
                    measurer = measurer,
                    metrics = metrics,
                    maxHeightPx = cap,
                )
                val marker = layout.lines.find { it.style == ShareCardTextStyle.AGENT && it.text == "…" }
                val footer = layout.lines.single { it.style == ShareCardTextStyle.FOOTER }
                val label = "cap $cap, ${segments.size} segment(s)"
                if (marker != null) assertTrue(layout.truncated, "$label: marker on an uncut card")
                val bodyLines = layout.lines.filter { (it.style == ShareCardTextStyle.USER || it.style == ShareCardTextStyle.AGENT) && it.text != "…" }
                if (layout.truncated && bodyLines.isNotEmpty()) {
                    // A cut card that shows part of the turn says so: the marker
                    // is only ever dropped when not one body line fits.
                    assertTrue(marker != null, "$label: ${bodyLines.size} body line(s) placed and content cut, but no marker")
                }
                assertTrue(layout.height <= cap + 0.01f, "$label: height ${layout.height}")
                for (line in layout.lines) {
                    assertTrue(line.top >= 0f && line.top + measurer.lineHeight(line.style) <= layout.height + 0.01f, "$label: $line runs past the card")
                }
                // The rule stays above the footer, cut card or not.
                assertTrue(layout.dividerTop < footer.top, "$label: the rule moved below the footer")
                if (marker != null) {
                    // Whatever was cut, the marker sits above the rule, with nothing under it.
                    assertTrue(marker.top + measurer.lineHeight(marker.style) <= layout.dividerTop + 0.01f, "$label: the marker runs into the rule")
                    for (bubble in layout.bubbles) {
                        assertTrue(bubble.bottom <= marker.top + 0.01f, "$label: a bubble runs into the marker")
                    }
                }
                cap += 7f
            }
        }
    }
}
