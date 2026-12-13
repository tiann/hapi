package app.hapi.companion.feature.chat

import app.hapi.protocol.markdown.MarkdownTransforms
import kotlin.random.Random
import org.junit.Assert.assertEquals
import org.junit.Test

/** Android's regex implementation must also keep region anchors at the actual line boundaries. */
class StreamingFenceRegionAndroidTest {
    @Test fun lineRangesMatchLegacyFenceGrammarOnAndroid() {
        val random = Random(58)
        val starts = listOf("", "   ", "    ", "\t", "```", "~~~", "  ````", "    ~~~", "✨")
        val rest = listOf("", "\r", "\u0085", "\u2028", "\u2029", "\u2028\r", " ", "\t", "mer`maid", "kotlin", "~~~")
        repeat(1_000) {
            val text = List(random.nextInt(1, 24)) { starts.random(random) + rest.random(random) }.joinToString("\n")
            assertEquals(legacy(text, stripCrLf = false), MarkdownTransforms.hasUnclosedTrailingFence(text))
            assertEquals(legacy(text, stripCrLf = true), MarkdownTransforms.splitStreamingMarkdownBlocks(text).hasUnclosedFence)
        }
    }

    private fun legacy(text: String, stripCrLf: Boolean): Boolean {
        var active: Char? = null
        var width = 0
        val lines = text.split('\n')
        for ((index, raw) in lines.withIndex()) {
            val line = if (stripCrLf && index < lines.lastIndex) raw.removeSuffix("\r") else raw
            val match = legacyFence.find(line) ?: continue
            val marker = match.groupValues[1]
            val info = match.groupValues[2]
            if (active == null) {
                if (marker[0] == '`' && '`' in info) continue
                active = marker[0]
                width = marker.length
            } else if (marker[0] == active && marker.length >= width && info.isBlank()) {
                active = null
                width = 0
            }
        }
        return active != null
    }

    private val legacyFence = Regex("""^ {0,3}(`{3,}|~{3,})(.*)$""")
}
