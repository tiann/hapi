package app.hapi.companion.feature.chat

import app.hapi.companion.feature.chat.blocks.previewToolCall
import app.hapi.protocol.chat.AgentReasoningBlock
import app.hapi.protocol.chat.AgentTextBlock
import app.hapi.protocol.chat.AggregatedAssistantMeta
import app.hapi.protocol.chat.CliOutputBlock
import app.hapi.protocol.chat.CodexReview
import app.hapi.protocol.chat.CodexReviewFinding
import app.hapi.protocol.chat.NotifySummaryParser
import app.hapi.protocol.chat.UserTextBlock
import app.hapi.protocol.chat.VisibleChatBlock
import java.time.LocalDateTime
import java.time.ZoneId
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertSame
import kotlin.test.assertTrue

class ResponseFootersTest {
    private fun user(id: String, at: Long = 0) = UserTextBlock(id, null, at, null, "hi", null, null, null, null)
    private fun text(id: String, body: String, at: Long = 0, model: String? = null) =
        AgentTextBlock(id = id, localId = null, createdAt = at, invokedAt = null, model = model, text = body, meta = null)
    private fun reasoning(id: String, at: Long = 0) =
        AgentReasoningBlock(id = id, localId = null, createdAt = at, invokedAt = null, text = "thinking", meta = null)
    private fun cli(id: String, source: String, body: String, at: Long = 0) =
        CliOutputBlock(id = id, localId = null, createdAt = at, invokedAt = null, text = body, source = source, meta = null)

    private fun footers(vararg blocks: VisibleChatBlock) = buildResponseFooters(blocks.toList(), emptyMap())

    @Test fun `one footer per response, under its last block`() {
        val result = footers(
            user("u1"), reasoning("r1"), text("a1", "first"), previewToolCall("t1", "Bash"), text("a2", "second"),
            user("u2"), text("a3", "third"),
        )
        assertEquals(setOf("a2", "a3"), result.keys)
    }

    @Test fun `user-source CLI output is a boundary, assistant CLI output joins the response`() {
        val result = footers(text("a1", "x"), cli("c1", "user", "$ ls"), cli("c2", "assistant", "out"))
        assertEquals(setOf("a1", "c2"), result.keys)
        assertEquals("out", result.getValue("c2").copyText)
    }

    @Test fun `copy joins trimmed prose with a blank line and skips reasoning and tools`() {
        val result = footers(reasoning("r1"), text("a1", "  first \n"), previewToolCall("t1", "Bash"), text("a2", "second"))
        assertEquals("first\n\nsecond", result.getValue("a2").copyText)
    }

    @Test fun `tool-only responses have no copy text`() {
        val result = footers(user("u1"), previewToolCall("t1", "Bash"))
        assertNull(result.getValue("t1").copyText)
    }

    @Test fun `details come from the first block with usage labels`() {
        val withModel = text("a2", "second", model = "claude-opus")
        val result = footers(text("a1", "first"), withModel)
        assertSame(withModel, result.getValue("a2").detailsBlock)
        assertNull(footers(text("a1", "first")).getValue("a1").detailsBlock)
    }

    @Test fun `timestamp is the response's latest activity`() {
        val result = footers(text("a1", "x", at = 300), reasoning("r1", at = 100), text("a2", "y", at = 200))
        assertEquals(300, result.getValue("a2").timestamp)
    }

    @Test fun `codex review copy matches the web formatter`() {
        val review = CodexReview(
            findings = listOf(
                CodexReviewFinding("Null deref", "Guard it.", 1.0, null, "src/a.ts", 12.0, 14.0),
                CodexReviewFinding("Typo", "Fix spelling.", null, null, "README.md", 3.0, 3.0),
            ),
            overallCorrectness = "patch is incorrect",
            overallExplanation = "One crash.",
            overallConfidenceScore = null,
        )
        assertEquals(
            "Codex review\nOverall: patch is incorrect\n\nOne crash.\n\nFindings:\n" +
                "- [P1] Null deref (src/a.ts:12-14)\n  Guard it.\n- Typo (README.md:3)\n  Fix spelling.",
            formatCodexReviewText(review),
        )
    }

    @Test fun `timestamp skeleton follows the web day and year rules`() {
        val zone = ZoneId.of("Asia/Shanghai")
        fun at(text: String) = LocalDateTime.parse(text).atZone(zone).toInstant().toEpochMilli()
        val now = at("2026-11-13T09:00:00")
        assertEquals(MessageTimestampSkeleton.TIME, messageTimestampSkeleton(at("2026-11-13T00:05:00"), now, zone))
        assertEquals(MessageTimestampSkeleton.MONTH_DAY, messageTimestampSkeleton(at("2026-11-12T23:59:00"), now, zone))
        assertEquals(MessageTimestampSkeleton.FULL, messageTimestampSkeleton(at("2025-12-31T23:59:00"), now, zone))
    }

    @Test fun `30 and 80 row windows only strip the changed tail text`() {
        for (size in listOf(30, 80)) {
            val stripped = mutableListOf<String>()
            val memo = ResponseFooterMemo(stripSummaryFooter = { body ->
                stripped += body
                NotifySummaryParser.stripNotifySummaryFooter(body)
            })
            // Rebuild every protocol block as the reducer does, including the live run's prefix.
            fun window(revision: Int) = buildList {
                repeat(size - 3) { index ->
                    add(if (index % 2 == 0) text("a$index", "History $index — $withSummary") else user("u$index"))
                }
                add(user("live-user"))
                add(text("prefix", "Completed paragraph of the live response"))
                add(text("tail", "Live revision $revision"))
            }
            val first = memo.build(window(0), emptyMap(), false)
            assertEquals((size - 2) / 2 + 2, stripped.size)
            repeat(20) { revision ->
                stripped.clear()
                val next = memo.build(window(revision + 1), emptyMap(), false)
                assertEquals(listOf("Live revision ${revision + 1}"), stripped)
                for ((id, footer) in first) {
                    if (id != "tail") assertSame(footer, next.getValue(id))
                }
                assertEquals(
                    "Completed paragraph of the live response\n\nLive revision ${revision + 1}",
                    next.getValue("tail").copyText,
                )
            }
        }
    }

    @Test fun `run copy follows prepend trim boundary removal and summary setting`() {
        val memo = ResponseFooterMemo()
        val older = text("older", "older")
        val earlier = text("earlier", "earlier")
        val tail = text("tail", withSummary)
        val boundary = user("boundary")
        fun copy(blocks: List<VisibleChatBlock>, showSummary: Boolean = false) =
            memo.build(blocks, emptyMap(), showSummary).getValue("tail").copyText

        assertEquals("Implemented the fix.", copy(listOf(tail)))
        assertEquals("earlier\n\nImplemented the fix.", copy(listOf(older, boundary, earlier, tail)))
        assertEquals("older\n\nearlier\n\nImplemented the fix.", copy(listOf(older, earlier, tail)))
        assertEquals("earlier\n\n$withSummary", copy(listOf(earlier, tail), showSummary = true))
        assertEquals("Implemented the fix.", copy(listOf(tail)))
    }

    @Test fun `matching copy inputs still use current details and mutable times`() {
        val memo = ResponseFooterMemo()
        val agent = text("agent", "unchanged", at = 10)
        val tool = previewToolCall("tool", "Bash").also {
            it.createdAt = 20
            it.tool = it.tool.copy(completedAt = 50.0)
        }
        val aggregates = mapOf("agent" to AggregatedAssistantMeta(model = "model", turnCount = 1))
        val first = memo.build(listOf(agent, tool), aggregates, false).getValue("tool")
        assertSame(agent, first.detailsBlock)
        assertEquals(50L, first.timestamp)

        val replacement = text("agent", "unchanged", at = 100)
        tool.tool = tool.tool.copy(completedAt = 70.0)
        val next = memo.build(listOf(replacement, tool), aggregates, false).getValue("tool")
        assertSame(first.copyText, next.copyText)
        assertSame(replacement, next.detailsBlock)
        assertEquals(100L, next.timestamp)

        replacement.createdAt = 15
        replacement.text = "changed in place"
        val mutated = memo.build(listOf(replacement, tool), emptyMap(), false).getValue("tool")
        assertEquals("changed in place", mutated.copyText)
        assertEquals(70L, mutated.timestamp)
        assertNull(mutated.detailsBlock)
    }

    // ------------------------------------------------- lazy copy text --

    @Test fun `live revisions never join and the first read joins once`() {
        val joins = mutableListOf<List<String>>()
        val memo = ResponseFooterMemo(joinCopyText = { texts ->
            joins += texts
            texts.joinToString("\n\n").ifEmpty { null }
        })
        // Rebuild the window the reducer does, live tail included, one revision
        // after another — the footer map is rebuilt every time.
        fun window(revision: Int) = listOf(
            user("u1"),
            text("prefix", "Completed paragraph of the live response"),
            text("tail", "Live revision $revision"),
        )
        var latest = memo.build(window(0), emptyMap(), false)
        assertTrue(latest.getValue("tail").hasCopyText)
        repeat(20) { revision ->
            latest = memo.build(window(revision + 1), emptyMap(), false)
            assertTrue(latest.getValue("tail").hasCopyText)
        }
        // Twenty-one windows and never a join: the whole reply is not
        // pre-built into copy text for a revision nobody copies.
        assertEquals(0, joins.size)
        val tail = latest.getValue("tail")
        assertEquals("Completed paragraph of the live response\n\nLive revision 20", tail.copyText)
        assertEquals(listOf("Completed paragraph of the live response", "Live revision 20"), joins.single())
        // The joined text is cached: reading it again does not re-join.
        assertEquals("Completed paragraph of the live response\n\nLive revision 20", tail.copyText)
        assertEquals(1, joins.size)
    }

    @Test fun `hasCopyText answers from the parts without joining them`() {
        val joins = mutableListOf<List<String>>()
        val memo = ResponseFooterMemo(joinCopyText = { texts ->
            joins += texts
            texts.joinToString("\n\n").ifEmpty { null }
        })
        val toolOnly = memo.build(listOf(user("u1"), previewToolCall("t1", "Bash")), emptyMap(), false)
            .getValue("t1")
        assertFalse(toolOnly.hasCopyText)
        assertNull(toolOnly.copyText)
        val prose = memo.build(
            listOf(user("u2"), reasoning("r1"), text("a1", "first"), previewToolCall("t2", "Bash"), text("a2", "second")),
            emptyMap(),
            false,
        ).getValue("a2")
        assertTrue(prose.hasCopyText)
        assertEquals(0, joins.size)
    }

    @Test fun `a large export streams the clicked parts without joining or reading a later revision`() {
        var joins = 0
        val memo = ResponseFooterMemo(joinCopyText = { parts ->
            joins++
            parts.joinToString("\n\n").ifEmpty { null }
        })
        val prefix = "原文👩🏽‍💻\r\n".repeat(75_000).trim()
        fun footer(tail: String) = memo.build(
            listOf(user("u"), text("a", prefix), previewToolCall("tool", "Read"), text("b", tail)),
            emptyMap(), false,
        ).getValue("b")
        val clicked = footer("clicked beta")
        assertTrue(clicked.requiresExport)
        val latest = footer("live gamma")
        val path = java.io.File.createTempFile("hapi-test", ".txt")
        try {
            app.hapi.companion.ui.components.writeUtf8TextExport(path, clicked.copyChunks())
            assertEquals("$prefix\n\nclicked beta", path.readText())
            assertEquals(0, joins)
            assertEquals("$prefix\n\nlive gamma", latest.copyText)
            assertEquals(1, joins)
        } finally {
            path.delete()
        }
    }

    @Test fun `an oversized reply reports the export path without joining`() {
        val joins = mutableListOf<List<String>>()
        val memo = ResponseFooterMemo(joinCopyText = { texts ->
            joins += texts
            texts.joinToString("\n\n").ifEmpty { null }
        })
        val big = "x".repeat(40_000)
        // Two 40,000-char parts plus the blank-line separator: 80,002 UTF-16
        // units, over the copy button's 64 KiB clipboard bound.
        val oversized = memo.build(listOf(user("u1"), text("a1", big), text("a2", big)), emptyMap(), false)
            .getValue("a2")
        assertTrue(oversized.requiresExport)
        assertTrue(oversized.hasCopyText)
        val small = memo.build(listOf(user("u2"), text("b1", "short")), emptyMap(), false).getValue("b1")
        assertFalse(small.requiresExport)
        assertEquals(0, joins.size)
    }

    @Test fun `a rebuilt footer with equal parts shares one joined instance`() {
        val memo = ResponseFooterMemo()
        val first = memo.build(listOf(user("u1"), text("a1", "same")), emptyMap(), false).getValue("a1")
        // The reducer rebuilds the block; the memo reuses the part, and a new
        // activity time rebuilds the footer around the SAME copy source.
        val rebuilt = memo.build(listOf(user("u1"), text("a1", "same", at = 5)), emptyMap(), false).getValue("a1")
        assertEquals("same", first.copyText)
        assertEquals("same", rebuilt.copyText)
        assertSame(first.copyText, rebuilt.copyText)
    }

    @Test fun `an eagerly given copy text stays as given through copy`() {
        val block = text("a1", "given")
        val footer = ResponseFooter("given", block, 42)
        assertTrue(footer.hasCopyText)
        assertEquals("given", footer.copyText)
        assertSame(block, footer.detailsBlock)
        assertEquals(42L, footer.timestamp)
        val withoutCopy = footer.copy(copyText = null, detailsBlock = null)
        assertFalse(withoutCopy.hasCopyText)
        assertNull(withoutCopy.copyText)
        assertNull(withoutCopy.detailsBlock)
        assertEquals(42L, withoutCopy.timestamp)
    }

    // ------------------------------------------------------- session summary --

    private val withSummary =
        "Implemented the fix.\n\nAGENT_NOTIFY_SUMMARY {\"status\":\"done\",\"summary\":\"All checks passed\"}"

    @Test fun `copy strips the summary trailer while the chat hides it`() {
        // The default setting: the chat does not show the summary, so the copy
        // does not carry it either (web `stripNotifySummary: !showSummary`).
        assertEquals("Implemented the fix.", footers(text("a1", withSummary)).getValue("a1").copyText)
        assertEquals(
            "Implemented the fix.",
            buildResponseFooters(listOf(text("a1", withSummary)), emptyMap(), showSessionSummaryInChat = false)
                .getValue("a1").copyText,
        )
    }

    @Test fun `copy keeps the reply verbatim while the chat shows the summary`() {
        assertEquals(
            withSummary,
            buildResponseFooters(listOf(text("a1", withSummary)), emptyMap(), showSessionSummaryInChat = true)
                .getValue("a1").copyText,
        )
    }

    @Test fun `a summary-only reply copies nothing while it is stripped`() {
        val summaryOnly = "AGENT_NOTIFY_SUMMARY {\"status\":\"done\",\"summary\":\"All checks passed\"}"
        assertNull(buildResponseFooters(listOf(text("a1", summaryOnly)), emptyMap()).getValue("a1").copyText)
        assertEquals(
            summaryOnly,
            buildResponseFooters(listOf(text("a1", summaryOnly)), emptyMap(), showSessionSummaryInChat = true)
                .getValue("a1").copyText,
        )
    }
}
