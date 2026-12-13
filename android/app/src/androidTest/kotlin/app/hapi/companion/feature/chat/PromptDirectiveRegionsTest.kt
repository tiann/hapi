package app.hapi.companion.feature.chat

import app.hapi.companion.feature.chat.blocks.extractLeadingDirectives
import kotlin.random.Random
import org.junit.Assert.assertEquals
import org.junit.Test

class PromptDirectiveRegionsTest {
    @Test fun regionMatcherRetainsLegacyWhitespaceAndDirectiveBoundaries() {
        val random = Random(43)
        val tokens = listOf("", "/Alpha", "$" + "VAR_9", "/s-2", "/?", "abc", "中文", "\n", "\r\n", "\t", " ", "\u2003", "\u00a0", "\u2028", "\u212a", "🙂")
        repeat(3_000) {
            val text = buildString { repeat(random.nextInt(14)) { append(tokens.random(random)) } }
            assertEquals(legacy(text), extractLeadingDirectives(text))
        }
        val body = "第一行 Hello\r\n第二行 🙂\n第三行"
        val directive = "$" + "VAR_9"
        val text = ("/Alpha\r\n$directive\t").repeat(2_000) + body
        val (chips, remaining) = extractLeadingDirectives(text)
        assertEquals(List(4_000) { if (it % 2 == 0) "/Alpha" else directive }, chips)
        assertEquals(body, remaining)
    }

    private fun legacy(text: String): Pair<List<String>, String> {
        var rest = text.trimStart()
        val chips = mutableListOf<String>()
        while (rest.isNotEmpty()) {
            val match = pattern.find(rest) ?: break
            chips += match.groupValues[1]
            rest = rest.substring(match.value.length).trimStart()
        }
        return chips to rest
    }

    private val pattern = Regex("""^([$\/][a-z0-9][\w-]*)(?=\s|$)""", RegexOption.IGNORE_CASE)
}
