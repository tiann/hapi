package app.hapi.protocol.chat

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertSame

class NotifySummaryParserTest {

    @Test
    fun `splitNotifySummary extracts trailing summary and cleans visible prose`() {
        val text = "All checks passed.\n\nAGENT_NOTIFY_SUMMARY {\"status\":\"done\",\"summary\":\"Built feature\",\"action\":\"Review PR\"}"
        val split = NotifySummaryParser.splitNotifySummary(text)
        assertNotNull(split)
        assertEquals("All checks passed.", split.visibleText)
        assertEquals("done", split.summary.status)
        assertEquals("Built feature", split.summary.summary)
        assertEquals("Review PR", split.summary.action)
    }

    @Test
    fun `stripNotifySummaryFooter handles glued line, truncated near miss, and preserves prose quotes`() {
        assertEquals(
            "Done.",
            NotifySummaryParser.stripNotifySummaryFooter("Done.AGENT_NOTIFY_SUMMARY {\"summary\":\"ok\"}"),
        )
        assertEquals(
            "Done.",
            NotifySummaryParser.stripNotifySummaryFooter("Done.\nAGENT_NOTIFY_SUMMARY {\"status\":\"done\""),
        )
        val quoted = "Example: AGENT_NOTIFY_SUMMARY {\"summary\":\"docs\"}"
        assertEquals(quoted, NotifySummaryParser.stripNotifySummaryFooter(quoted))
        assertNull(NotifySummaryParser.splitNotifySummary(quoted))
    }

    @Test
    fun `displayProse strips valid footers with or without exposing metadata`() {
        val footer = "AGENT_NOTIFY_SUMMARY {\"version\":2,\"agent\":\"runner\",\"project\":7,\"status\":\"done\",\"action\":\"Review\",\"summary\":\"contains AGENT_NOTIFY_SUMMARY {}\"}"
        val summary = NotifySummary(
            version = 2,
            agent = "runner",
            status = "done",
            action = "Review",
            summary = "contains AGENT_NOTIFY_SUMMARY {}",
        )
        val cases = listOf(
            footer to "",
            "First.  \r\nSecond.\u2003\r\n\u00a0$footer\u2003\r\n\u2028\u00a0\r\n" to "First.  \r\nSecond.",
            "First.\r\nDone.$footer\u00a0" to "First.\r\nDone.",
            "AGENT_NOTIFY_SUMMARY {\"broken\":} prose.$footer" to "AGENT_NOTIFY_SUMMARY {\"broken\":} prose.",
        )
        for ((text, visible) in cases) {
            assertEquals(NotifySummaryProse(visible, summary), NotifySummaryParser.displayProse(text, true), text)
            assertEquals(NotifySummaryProse(visible, null), NotifySummaryParser.displayProse(text, false), text)
            assertEquals(NotifySummaryDisplay(visible, summary), NotifySummaryParser.splitNotifySummary(text), text)
            assertEquals(summary, NotifySummaryParser.extractNotifySummary(text), text)
            assertEquals(visible, NotifySummaryParser.stripNotifySummaryFooter(text), text)
        }
    }

    @Test
    fun `displayProse strips standalone near misses without changing legacy extraction`() {
        val nearMisses = listOf("{\"status\":\"done\"", "{\"status\":}", "not-json", "[1,2]")
        for (payload in nearMisses) {
            val text = "Done.\u2003\r\n\t AGENT_NOTIFY_SUMMARY $payload\u00a0\r\n\u2003"
            for (includeSummary in listOf(false, true)) {
                assertEquals(NotifySummaryProse("Done.", null), NotifySummaryParser.displayProse(text, includeSummary), text)
            }
            assertNull(NotifySummaryParser.extractNotifySummary(text), text)
            assertNull(NotifySummaryParser.splitNotifySummary(text), text)
            assertEquals("Done.", NotifySummaryParser.stripNotifySummaryFooter(text), text)
        }
    }

    @Test
    fun `displayProse returns the original string for ordinary prose and preserved mentions`() {
        val footer = "AGENT_NOTIFY_SUMMARY {\"summary\":\"ok\"}"
        val cases = listOf(
            "",
            "\r\n\u2003\u00a0",
            "Streamed line  \r\n".repeat(2048) + "partial token\u2003\r\n",
            "$footer\r\nMore prose.\r\n\u2003",
            "Done.\nAGENT_NOTIFY_SUMMARY {\"summary\":\n\"ok\"}",
            "Example: $footer",
            "`$footer`",
            "$footer following prose",
            "AGENT_NOTIFY_SUMMARY {\"summary\":\"escaped\\\" }\",\"extra\":{}} trailing }",
            "Done.AGENT_NOTIFY_SUMMARY {\"summary\":",
            "Done.\r\n AGENT_NOTIFY_SUMMARY \u00a0\r\n",
        )
        for (text in cases) {
            for (includeSummary in listOf(false, true)) {
                val display = NotifySummaryParser.displayProse(text, includeSummary)
                assertSame(text, display.visibleText)
                assertNull(display.summary)
            }
            assertSame(text, NotifySummaryParser.stripNotifySummaryFooter(text))
            assertNull(NotifySummaryParser.extractNotifySummary(text))
            assertNull(NotifySummaryParser.splitNotifySummary(text))
        }
        assertNull(NotifySummaryParser.extractNotifySummary(null))
        assertNull(NotifySummaryParser.splitNotifySummary(null))
    }
}
