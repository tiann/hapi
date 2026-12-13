package app.hapi.companion.feature.chat

import androidx.compose.ui.text.LinkAnnotation
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontStyle
import androidx.compose.ui.text.font.FontWeight
import app.hapi.companion.ui.markdown.MarkdownLinkHandler
import app.hapi.companion.ui.markdown.MarkdownRenderCache
import app.hapi.companion.ui.markdown.prepareDocument
import app.hapi.protocol.markdown.HrefDecision
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertIs
import kotlin.test.assertNotSame
import kotlin.test.assertSame
import kotlin.test.assertTrue
import kotlinx.coroutines.runBlocking

class TranscriptRichPlanTest {
    @Test fun `canonical parse produces paragraphs and nested UTF-16 runs while keeping raw copy`() {
        val source = "开头 ***🙂字*** &amp; `x += 1`\n软换  \n硬换\n\n第二段 [*链接*](https://example.test)!"
        val prepared = prepareDocument(source)
        val row = projectTranscriptRichPlan(source, prepared, preserveSoftBreaks = true)
            .toTranscriptRow("row", 7, TranscriptRowKind.User)
        val first = "开头 🙂字 & x += 1\n软换\n硬换"
        val second = "第二段 链接!"
        assertEquals("$first\n\n$second", row.text)
        assertEquals("row", row.id)
        assertEquals(7L, row.revision)
        assertEquals(TranscriptRowKind.User, row.kind)
        assertSame(source, row.copyText)
        assertEquals(
            listOf(TranscriptParagraph(0, first.length), TranscriptParagraph(first.length + 2, row.text.length)),
            row.paragraphs,
        )
        val combined = row.inline.filter { it.start == 3 }
        assertEquals(setOf(TranscriptStyle.Strong, TranscriptStyle.Emphasis), combined.map { it.style }.toSet())
        assertTrue(combined.all { it.endExclusive == 6 }, "the emoji occupies two UTF-16 code units")
        val codeStart = row.text.indexOf("x += 1")
        assertTrue(TranscriptRun(codeStart, codeStart + 6, TranscriptStyle.Code) in row.inline)
        val linkStart = row.text.indexOf("链接")
        assertTrue(TranscriptRun(linkStart, linkStart + 2, TranscriptStyle.Emphasis) in row.inline)
        assertEquals(
            listOf(TranscriptLink(linkStart, linkStart + 2, TranscriptLinkTarget.Url("https://example.test", HrefDecision.Allowed))),
            row.links,
        )
        // Soft breaks are a projection option, not a mutation of the shared AST or source.
        val collapsed = assertIs<TranscriptRichPlan.Rich>(projectTranscriptRichPlan(source, prepared))
        assertEquals(row.text.replace("1\n软", "1 软"), collapsed.text)
        assertEquals(row.inline, collapsed.inline)
        assertEquals(row.links, collapsed.links)
    }

    @Test fun `reference definitions are metadata and canonical CJK emphasis is preserved`() {
        val source = "**“示例”**的[引用][doc]\n\n[doc]: https://example.test \"title\""
        val plan = assertIs<TranscriptRichPlan.Rich>(project(source))
        assertEquals("“示例”的引用", plan.text)
        assertEquals(listOf(TranscriptRun(0, 4, TranscriptStyle.Strong)), plan.inline)
        assertEquals("引用", plan.text.substring(plan.links.single().start, plan.links.single().endExclusive))
        assertEquals(TranscriptLinkTarget.Url("https://example.test", HrefDecision.Allowed), plan.links.single().target)
        assertSame(source, plan.toTranscriptRow("row", 0).copyText)
    }

    @Test fun `links use product classifications and keep blocked destinations inert`() {
        val source = "[web](https://example.test) [custom](vscode://file/src) [blocked](javascript:noop) " +
            "[missing](#anchor) [page](/settings/chat) [session](/sessions/full%2Fpeer-id) [file](src/main.kt)"
        val row = project(source).toTranscriptRow("links", 0)
        assertEquals("web custom blocked missing page session file", row.text)
        assertEquals(
            listOf(
                "web" to TranscriptLinkTarget.Url("https://example.test", HrefDecision.Allowed),
                "custom" to TranscriptLinkTarget.Url("vscode://file/src", HrefDecision.ConfirmFirst("vscode")),
                "page" to TranscriptLinkTarget.Navigate("settings/chat"),
                "session" to TranscriptLinkTarget.Session("full/peer-id"),
                "file" to TranscriptLinkTarget.File("src/main.kt", null),
            ),
            row.links.map { row.text.substring(it.start, it.endExclusive) to it.target },
        )
    }

    @Test fun `prose citations and code paths reuse existing link detection`() {
        val source = "See src/main.kt:17 and /sessions/peer-id, or `docs/rfc.md` via vscode://file/src."
        val row = project(source).toTranscriptRow("links", 0)
        assertEquals(source.replace("`", ""), row.text)
        assertEquals(
            listOf(
                "src/main.kt:17" to TranscriptLinkTarget.File("src/main.kt", 17),
                "/sessions/peer-id" to TranscriptLinkTarget.Session("peer-id"),
                "docs/rfc.md" to TranscriptLinkTarget.File("docs/rfc.md", null),
                "vscode://file/src" to TranscriptLinkTarget.Url("vscode://file/src", HrefDecision.ConfirmFirst("vscode")),
            ),
            row.links.map { row.text.substring(it.start, it.endExclusive) to it.target },
        )
        val code = row.inline.single()
        assertEquals(TranscriptStyle.Code, code.style)
        assertEquals("docs/rfc.md", row.text.substring(code.start, code.endExclusive))
    }

    @Test fun `Compose maps styled ranges and delegates links only to a supplied callback`() {
        val row = project("***[🙂](vscode://file/src)*** `x`").toTranscriptRow("links", 0)
        assertEquals("🙂 x", row.toComposeText().text)
        assertTrue(row.toComposeText().getLinkAnnotations(0, row.text.length).isEmpty())
        val events = mutableListOf<Any>()
        val handler = object : MarkdownLinkHandler {
            override fun onFilePath(path: String, line: Int?) { events += path to line }
            override fun onSessionReference(sessionId: String) { events += sessionId }
            override fun onSpaRoute(target: String) { events += target }
            override fun onUrl(url: String, decision: HrefDecision) { events += url to decision }
        }
        val annotated = row.toComposeText { it.dispatchTo(handler) }
        assertTrue(annotated.spanStyles.any { it.start == 0 && it.end == 2 && it.item.fontWeight == FontWeight.Bold })
        assertTrue(annotated.spanStyles.any { it.start == 0 && it.end == 2 && it.item.fontStyle == FontStyle.Italic })
        assertTrue(annotated.spanStyles.any { it.start == 3 && it.end == 4 && it.item.fontFamily == FontFamily.Monospace })
        val annotation = annotated.getLinkAnnotations(0, row.text.length).single()
        assertEquals(0 to 2, annotation.start to annotation.end)
        assertTrue(events.isEmpty())
        val link = assertIs<LinkAnnotation.Clickable>(annotation.item)
        checkNotNull(link.linkInteractionListener).onClick(link)
        assertEquals(listOf<Any>("vscode://file/src" to HrefDecision.ConfirmFirst("vscode")), events)
    }

    @Test fun `unsupported structures drop the whole projection and keep the full raw source`() {
        listOf(
            "# Heading", "> block quote", "- list item", "```kotlin\nhello()\n```", "---",
            "| a | b |\n| --- | --- |\n| 1 | 2 |", "<div>html</div>",
        ).forEach { block -> assertRawFallback("**Before**\n\n$block\n\nAfter", TranscriptRichFallbackReason.UnsupportedBlock) }
        listOf("![alt](image.png)", "~~deleted~~", "<em>html</em>", "\\(x^2\\)").forEach { inline ->
            assertRawFallback("**Before** $inline after", TranscriptRichFallbackReason.UnsupportedInline)
        }
        assertRawFallback("[ref]: https://example.test\n", TranscriptRichFallbackReason.NoVisibleText)
        assertRawFallback(" \n\n", TranscriptRichFallbackReason.NoVisibleText)
    }

    @Test fun `plans fitting parser but not projection budgets fall back without partial styling`() {
        assertRawFallback("*a* ".repeat(1_450), TranscriptRichFallbackReason.ProjectionBudget)
        assertRawFallback("**Before** [link](https://example.test/${"a".repeat(1_024)})", TranscriptRichFallbackReason.ProjectionBudget)
    }

    @Test fun `queued preparation reuses one parser result across soft break preferences`() = runBlocking {
        val caller = Thread.currentThread()
        val cache = MarkdownRenderCache(parseDocument = {
            assertNotSame(caller, Thread.currentThread())
            prepareDocument(it)
        })
        val source = "**First**\nsecond"
        assertEquals("First second", assertIs<TranscriptRichPlan.Rich>(cache.transcriptRichPlan(source)).text)
        assertEquals(
            "First\nsecond",
            assertIs<TranscriptRichPlan.Rich>(cache.transcriptRichPlan(source, preserveSoftBreaks = true)).text,
        )
        assertEquals(1L, cache.stats().parses)
    }

    @Test fun `queued misses and projection size limits preserve raw text without a parse`() = runBlocking {
        val cache = MarkdownRenderCache(maxParseChars = 8, parseDocument = { error("unexpected parse") })
        val underProjectionLimit = "**Nine characters or more**"
        val unavailable = assertIs<TranscriptRichPlan.Fallback>(cache.transcriptRichPlan(underProjectionLimit))
        assertEquals(TranscriptRichFallbackReason.DocumentUnavailable, unavailable.reason)
        assertEquals(underProjectionLimit, unavailable.toTranscriptRow("text", 0).text)
        val oversized = "x".repeat(20_000)
        val budget = assertIs<TranscriptRichPlan.Fallback>(cache.transcriptRichPlan(oversized))
        assertEquals(TranscriptRichFallbackReason.ProjectionBudget, budget.reason)
        assertSame(oversized, budget.toTranscriptRow("text", 0).copyText)
        assertEquals(0L, cache.stats().parses)
    }

    @Test fun `presentation equivalence includes links and raw copy`() {
        val row = project("[label](https://example.test)").toTranscriptRow("row", 0)
        val differentLink = project("[label](https://example.org)").toTranscriptRow("row", 1)
        val sameRenderDifferentCopy = project("[label](https://example.test \"title\")").toTranscriptRow("row", 1)
        assertEquals(row.text, differentLink.text)
        assertEquals(row.links, sameRenderDifferentCopy.links)
        assertFalse(row.samePresentation(differentLink))
        assertFalse(row.samePresentation(sameRenderDifferentCopy))
        assertFailsWith<IllegalArgumentException> { row.copy(links = listOf(row.links.single().copy(endExclusive = 6))) }
        assertFailsWith<IllegalArgumentException> { row.copy(paragraphs = listOf(TranscriptParagraph(-1, 4))) }
    }

    private fun project(source: String): TranscriptRichPlan = projectTranscriptRichPlan(source, prepareDocument(source))

    private fun assertRawFallback(source: String, reason: TranscriptRichFallbackReason) {
        val plan = assertIs<TranscriptRichPlan.Fallback>(project(source), source)
        assertEquals(reason, plan.reason, source)
        val row = plan.toTranscriptRow("fallback", 0)
        assertSame(source, row.text)
        assertSame(source, row.copyText)
        assertTrue(row.inline.isEmpty() && row.paragraphs.isEmpty() && row.links.isEmpty())
    }
}
