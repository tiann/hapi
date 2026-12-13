package app.hapi.companion.feature.chat

import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertTrue

class TranscriptRowTest {
    @Test fun `UTF-16 plan preserves actual text and newline`() {
        val source = "🙂\ncode"
        val row = TranscriptRow(
            "key", 1, source,
            inline = listOf(TranscriptRun(0, 2, TranscriptStyle.Strong), TranscriptRun(3, 7, TranscriptStyle.Code)),
        )
        val plan = row.toComposeText()
        assertEquals(source, plan.text)
        assertEquals(listOf(0 to 2, 3 to 7), plan.spanStyles.map { it.start to it.end })
        assertEquals(FontWeight.Bold, plan.spanStyles.first().item.fontWeight)
        assertEquals(FontFamily.Monospace, plan.spanStyles.last().item.fontFamily)
        assertTrue(row.samePresentation(row.copy(revision = 2)))
        assertFalse(row.samePresentation(row.copy(revision = 2, inline = emptyList())))
    }

    @Test fun `a range for different text is rejected before either host binds it`() {
        val row = TranscriptRow("key", 1, "hello", inline = listOf(TranscriptRun(1, 5, TranscriptStyle.Emphasis)))
        assertFailsWith<IllegalArgumentException> { row.copy(text = "hi") }
    }
}
