package app.hapi.companion.feature.chat.blocks

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

/**
 * A prompt's special words (web `LazyRainbowText`): which words, where they sit
 * in the text and what colour the wave gives each letter. The list is the web's
 * `RAINBOW_WORDS` verbatim — the same words, in the same order, because the scan
 * is one alternation and the first word that matches at a position wins.
 */
class PromptRainbowTest {

    @Test
    fun `the word list is the web's, in its order`() {
        assertEquals(
            listOf(
                "ultrathink",
                "fuck",
                "step by step",
                "ELI5",
                "lgtm",
                "impl it",
                "pls fix",
                "stop changing",
                "用中文",
                "我说了",
                "别又",
                "为什么又",
                "根本不",
                "还是报错",
                "大哥",
                "求你",
                "就改这里",
                "弱智",
            ),
            PromptRainbowWords,
        )
    }

    @Test
    fun `a prompt without one of them costs the lower-case scan and nothing else`() {
        assertFalse(promptHasRainbowWord("please fix the inset on the header"))
        assertTrue(promptHasRainbowWord("UltraThink about this"))
        assertTrue(promptHasRainbowWord("step by step, please"))
        assertTrue(promptHasRainbowWord("用中文回答"))
    }

    @Test
    fun `the scan is case-insensitive and finds every occurrence in order`() {
        val text = "pls fix ULTRATHINK, then step by step"
        val ranges = promptRainbowRanges(text)
        assertEquals(listOf(0..6, 8..17, 25..36), ranges)
        assertEquals("pls fix", text.substring(ranges[0]))
        assertEquals("ULTRATHINK", text.substring(ranges[1]))
        assertEquals("step by step", text.substring(ranges[2]))
        // `pls` on its own is not a special word: the list has `pls fix`.
        assertEquals(listOf(4..13, 21..32), promptRainbowRanges("pls ULTRATHINK, then step by step"))
        assertTrue(promptRainbowRanges("nothing special here").isEmpty())
    }

    @Test
    fun `a phrase is matched whole, and the Chinese words as they are written`() {
        // "step by step" keeps its three words rather than stopping at "step".
        assertEquals(listOf(0..9, 11..22), promptRainbowRanges("ultrathink step by step"))
        assertEquals(listOf(0..1, 3..4, 5..6), promptRainbowRanges("大哥 求你别又"))
    }

    @Test
    fun `the wave starts red and comes back to red`() {
        assertEquals(0xFFFF5555, promptRainbowColorAt(0f))
        assertEquals(0xFFFF5555, promptRainbowColorAt(1f))
        // Where the next cycle begins again, and below zero.
        assertEquals(0xFFFF5555, promptRainbowColorAt(2f))
        assertEquals(0xFFFF5555, promptRainbowColorAt(-1f))
        // A quarter of a leg into the cycle is red turning towards orange: green
        // climbs between the stops' two values, red stays where both stops have it.
        val quarter = promptRainbowColorAt(0.25f / 7f)
        assertEquals(0xFF, ((quarter shr 16) and 0xFF).toInt())
        val green = (quarter shr 8) and 0xFF
        assertTrue(green > 0x55 && green < 0xAA, "green between the red and orange stops: $green")
    }

    @Test
    fun `every letter of a word gets its own colour, and no other character one`() {
        val text = "ok ultrathink now"
        val spans = promptRainbowSpans(text)
        assertEquals(10, spans.size, "one span per letter of `ultrathink`")
        assertEquals(3, spans.first().start)
        assertEquals(12, spans.last().end - 1)
        for (span in spans) assertEquals(1, span.end - span.start)
        // The letters differ from each other: this is a wave, not one flat colour.
        assertTrue(spans.map { it.color }.distinct().size > 1)
    }

    @Test
    fun `a phrase keeps the space inside its wave`() {
        val spans = promptRainbowSpans("do it step by step")
        assertEquals(12, spans.size, "`step by step` is twelve characters, space included")
        assertEquals(6, spans.first().start)
        assertEquals(17, spans.last().end - 1)
    }

    @Test
    fun `a prompt with nothing to colour comes back unchanged`() {
        val plain = androidx.compose.ui.text.AnnotatedString("nothing to see here")
        assertEquals(plain, withRainbowWords(plain))
    }
}
