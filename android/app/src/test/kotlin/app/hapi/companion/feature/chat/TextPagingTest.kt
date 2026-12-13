package app.hapi.companion.feature.chat

import org.junit.Assert.*
import org.junit.Test

class TextPagingTest {
    @Test fun ordinaryMultiscreenMessagesStayComplete() {
        for (source in listOf("x".repeat(8_000), ("line\n".repeat(119) + "end"))) {
            assertEquals(source, messagePreview(source).text)
        }
        assertEquals(2_000, messagePreview("x".repeat(8_001)).end)
        val lines = "x\n".repeat(120) + "end"
        assertTrue(messagePreview(lines).end < lines.length)
    }

    @Test fun pagesPreserveGraphemesAndExactWhitespace() {
        val atoms = listOf("👨‍👩‍👧‍👦", "👩🏽‍💻", "e\u0301", "🇨🇳", "\r\n", "中", " ", "\t")
        val source = atoms.joinToString("").repeat(40)
        var position = 0
        val parts = mutableListOf<String>()
        while (position < source.length) {
            val page = readTextPage(source, position, TextBudget(1, 2))
            assertTrue(page.end > position)
            assertTrue(page.text in atoms)
            parts += page.text
            position = page.end
        }
        assertEquals(source, parts.joinToString(""))
    }

    @Test fun combinedPreviewMatchesIndependentBudgetsAtUnicodeAndLineBoundaries() {
        val random = kotlin.random.Random(19)
        val words = listOf("👨‍👩‍👧‍👦", "e\u0301", "🇨🇳", "中", "x", " ", "\r\n", "\r", "\n", "\u0085", "\u2028", "\u2029")
        val samples = buildList {
            add("")
            add("👨‍👩‍👧‍👦".repeat(2_001)) // >8k UTF-16 units but well inside the inline grapheme budget
            add("👩🏽‍💻".repeat(8_001))
            add("x".repeat(2_000) + "\r\n".repeat(120))
            add("\n".repeat(23) + "e\u0301".repeat(8_001))
            repeat(35) {
                add(buildString { repeat(random.nextInt(50, 12_000)) { append(words.random(random)) } })
            }
        }
        for (sample in samples) {
            val inline = readTextPage(sample, budget = InlineMessageBudget)
            val expected = if (inline.end == sample.length) inline else readTextPage(sample, budget = MessagePreviewBudget)
            assertEquals("UTF-16 size=${sample.length}", expected, messagePreview(sample))
        }
    }

    @Test fun giantSingleLinesAndNewlinesHaveBoundedLayoutInput() {
        val giant = "x".repeat(1_000_000)
        assertEquals(2_000, messagePreview(giant).text.length)
        assertEquals(4_000, readTextPage(giant).text.length)
        assertTrue(readTextPage("\n".repeat(1_000_000)).text.length <= 80)
        assertEquals(TextPage("", 0), readTextPage(""))
    }
}
