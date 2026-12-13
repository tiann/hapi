package app.hapi.companion.feature.chat.blocks

import android.content.ClipboardManager
import android.content.Context
import androidx.compose.material3.Surface
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onAllNodesWithTag
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.test.core.app.ApplicationProvider
import app.hapi.companion.feature.chat.ChatInteractions
import app.hapi.companion.feature.chat.LocalChatInteractions
import app.hapi.companion.feature.chat.MessagePageBudget
import app.hapi.companion.feature.chat.SearchMatchTarget
import app.hapi.companion.feature.chat.readTextPage
import app.hapi.companion.ui.theme.HapiTheme
import app.hapi.protocol.chat.AgentTextBlock
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue
import org.junit.Rule
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/**
 * A settled agent document past every page budget of the reading kind no
 * longer lays out as one giant text on the main thread (the markdown pass's
 * whole-source plain-text stand-in, and the one-pass measure of every block
 * at once): it pages a part at a time, the original whole under the pager.
 *
 * The part on screen is the text as it was written — plain, selectable, never
 * re-parsed — so a code fence, a reference definition or a list the page cut
 * passes through stays its raw source on both sides, and the grapheme-safe
 * cut never tears an emoji family apart.
 *
 * What must not change: a document inside the budgets renders as it always
 * has, live text never folds (the transcript's tail follows the words as they
 * arrive), the notify-summary footer stays out of the parts, the part on
 * screen stays one selectable surface, and a search jump still lands on its
 * word — the fold opens on the part that carries it.
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "en-rUS-w412dp-h915dp-xxhdpi")
class AgentProsePagesTest {
    @get:Rule val compose = createComposeRule()

    /** A document of `count` numbered lines, 72 characters each. */
    private fun document(count: Int, needleLine: Int? = null): String =
        (0 until count).joinToString("\n") { index ->
            if (index == needleLine) "line %03d has the needle word here".format(index)
            else "line %03d ".format(index) + "a".repeat(63)
        }

    /** 300 lines ≈ 21,899 characters: past the tool page budget on characters. */
    private val longDocument = document(300)

    private fun mount(
        text: String,
        streaming: Boolean = false,
        search: SearchMatchTarget? = null,
        ensured: MutableList<String>? = null,
        showSummary: Boolean = false,
    ) {
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false, oled = false) {
                Surface {
                    CompositionLocalProvider(
                        LocalStreamingBlocks provides if (streaming) setOf("a1") else emptySet(),
                        LocalSearchMatch provides search,
                        LocalChatInteractions provides ChatInteractions(
                            flavor = "claude",
                            permissionOverrides = emptyMap(),
                            resolvePermission = { _, _ -> },
                            retryFailedMessage = {},
                            ensureFullMessage = { id -> ensured?.add(id) },
                            showSessionSummaryInChat = showSummary,
                        ),
                    ) {
                        AgentTextBlockView(
                            AgentTextBlock(id = "a1", localId = null, createdAt = 0, invokedAt = null, text = text, meta = null),
                        )
                    }
                }
            }
        }
        compose.waitForIdle()
    }

    private fun tagCount(tag: String) = compose.onAllNodesWithTag(tag).fetchSemanticsNodes().size

    private fun textExists(text: String) =
        compose.onAllNodesWithText(text, substring = true).fetchSemanticsNodes().isNotEmpty()

    /** The pages [readTextPage] cuts a source into, as their texts. */
    private fun partsOf(source: String): List<String> {
        val parts = mutableListOf<String>()
        var start = 0
        while (start < source.length) {
            val page = readTextPage(source, start)
            assertTrue(page.end > start, "a page must advance")
            parts += page.text
            start = page.end
        }
        return parts
    }

    // ------------------------------------------------------- the fold itself --

    @Test
    fun `a document within the page budgets renders as it always has`() {
        mount(document(100))
        assertEquals(0, tagCount("agent-text-paged"))
        assertEquals(1, tagCount("agent-text-tail"))
        assertEquals(1, tagCount("agent-text-selectable"))
    }

    @Test
    fun `a settled document past the tool page budget pages instead of one giant text`() {
        mount(longDocument)
        assertEquals(1, tagCount("agent-text-paged"))
        // No single whole-message text: the first part is the preview.
        assertEquals(0, tagCount("agent-text-tail"))
        assertEquals(1, tagCount("agent-text-selectable"))
        compose.onNodeWithText("line 000", substring = true).assertIsDisplayed()
        compose.onNodeWithTag("agent-prose-next").assertIsDisplayed()
        compose.onNodeWithText("Part 1").assertExists()
        // The whole original stays under the pager, behind a labeled button.
        compose.onNodeWithText("Copy full content").assertExists()
    }

    @Test
    fun `live text never folds`() {
        // The transcript's tail follows the words as they arrive; paging the
        // live tail would hide the tokens it is still writing.
        mount(longDocument, streaming = true)
        assertEquals(0, tagCount("agent-text-paged"))
        assertEquals(1, tagCount("agent-text-tail"))
        compose.onNodeWithText("line 000", substring = true).assertExists()
    }

    // ------------------------------------------------ the admission scan itself --

    @Test
    fun `the admission scan counts the separators the page cut counts`() {
        // Within both budgets: as it always has.
        assertTrue(fitsAgentProseInline(document(100)))
        assertTrue(fitsAgentProseInline(""))
        // The character cap is the UTF-16 length: one two-unit character over
        // the budget is past it, at the budget is not.
        assertTrue(fitsAgentProseInline("a".repeat(19_998) + "😀"))
        assertTrue(!fitsAgentProseInline("a".repeat(19_999) + "😀"))
        // The line cap, on the separator set the page cut itself uses.
        assertTrue(fitsAgentProseInline((0 until 400).joinToString("\n") { "l%03d".format(it) }))
        assertTrue(!fitsAgentProseInline((0 until 401).joinToString("\n") { "l%03d".format(it) }))
        // CRLF is one break, as the grapheme pass reads it.
        val crlf = (0 until 400).joinToString("\r\n") { "l%03d".format(it) }
        assertTrue(fitsAgentProseInline(crlf))
        assertTrue(!fitsAgentProseInline((0 until 401).joinToString("\r\n") { "l%03d".format(it) }))
        // NEL, LS and PS are breaks; a vertical tab is not (nor is it for the
        // page cut).
        assertTrue(!fitsAgentProseInline("a" + "\u2028".repeat(400) + "b"))
        assertTrue(!fitsAgentProseInline("a" + "\u0085".repeat(400) + "b"))
        assertTrue(!fitsAgentProseInline("a" + "\u2029".repeat(400) + "b"))
        assertTrue(fitsAgentProseInline("a" + "\u000B".repeat(500) + "b"))
        // A document over the line budget folds even with short lines.
        assertTrue(!fitsAgentProseInline((0 until 450).joinToString("\n") { "l%03d".format(it) }))
    }

    // --------------------------------------------------- the parts and budget --

    @Test
    fun `the parts walk the original end to end`() {
        val parts = partsOf(longDocument)
        // Nothing is cut: the parts concatenate back into the document.
        assertEquals(longDocument, parts.joinToString(""))
        assertTrue(parts.size > 1)
        // And every part is a page, never the document.
        parts.forEach { part ->
            assertTrue(part.length <= MessagePageBudget.characters)
            assertTrue(part.count { it == '\n' } <= MessagePageBudget.lines)
        }
    }

    @Test
    fun `the page cut never tears an emoji family or a CRLF apart`() {
        // One grapheme of eight UTF-16 units, repeated: a part boundary can
        // only fall between whole families.
        val family = "👨‍👩‍👧"
        val emojiDoc = family.repeat(21_000)
        assertTrue(!fitsAgentProseInline(emojiDoc))
        val parts = partsOf(emojiDoc)
        assertEquals(emojiDoc, parts.joinToString(""))
        parts.forEach { part -> assertEquals(0, part.length % family.length) }
        // CRLF is one grapheme to the cut: no part ends inside it.
        val crlfDoc = document(200).replace("\n", "\r\n")
        val crlfParts = partsOf(crlfDoc)
        assertEquals(crlfDoc, crlfParts.joinToString(""))
        crlfParts.forEach { part -> assertTrue(!part.endsWith('\r')) }
    }

    @Test
    fun `deep search stops at a page checkpoint when its request is cancelled`() {
        val huge = "x".repeat(1_000_000)
        var visited = 0
        kotlin.test.assertFailsWith<kotlinx.coroutines.CancellationException> {
            agentProsePageStartsThrough(huge, huge.lastIndex) {
                visited++
                if (visited == 3) throw kotlinx.coroutines.CancellationException("query changed")
            }
        }
        assertEquals(3, visited)
        assertEquals(listOf(0), agentProsePageStartsThrough(huge, -1) { error("no hit has no work") })
    }

    @Test
    fun `page starts carry the hit through the page that has it`() {
        val ends = mutableListOf<Int>()
        var start = 0
        while (start < longDocument.length) {
            val page = readTextPage(longDocument, start)
            ends += page.end
            start = page.end
        }
        val e1 = ends[0]
        val e2 = ends[1]
        // On the first page — and only there — the fold stays at part one.
        assertEquals(listOf(0), agentProsePageStartsThrough(longDocument, 0))
        assertEquals(listOf(0), agentProsePageStartsThrough(longDocument, e1 - 1))
        // A boundary belongs to the page after it.
        assertEquals(listOf(0, e1), agentProsePageStartsThrough(longDocument, e1))
        assertEquals(listOf(0, e1), agentProsePageStartsThrough(longDocument, e2 - 1))
        assertEquals(listOf(0, e1, e2), agentProsePageStartsThrough(longDocument, e2))
        // The last word of the document opens the last page; so does a hit
        // past the end, and a negative hit is the first page.
        val last = agentProsePageStartsThrough(longDocument, longDocument.length - 1)
        assertEquals(last, agentProsePageStartsThrough(longDocument, longDocument.length + 50))
        assertEquals(listOf(0), agentProsePageStartsThrough(longDocument, -1))
        assertEquals(listOf(0), agentProsePageStartsThrough("", 10))
        // The hit lands on the page the walk ends on, and the walk terminates
        // on one enormous line as well.
        for (hit in listOf(0, e1, e2, e1 + 5, longDocument.length - 1)) {
            val seeded = agentProsePageStartsThrough(longDocument, hit)
            assertTrue(hit < readTextPage(longDocument, seeded.last()).end)
            assertTrue(seeded.last() <= hit)
        }
        val oneLine = "x".repeat(MessagePageBudget.characters * 3 + 17)
        assertEquals(
            agentProsePageStartsThrough(oneLine, oneLine.length - 1).size,
            agentProsePageStartsThrough(oneLine, oneLine.length + 9).size,
        )
    }

    // ------------------------------------------------------- the search jump --

    @Test
    fun `a search jump opens the part its word is on`() {
        val doc = document(300, needleLine = 200)
        mount(doc, search = SearchMatchTarget("needle", doc.indexOf("needle")))
        // The walk runs off the main thread; the fold re-pages onto the part
        // that carries the word, and the first page gives way to it.
        compose.waitUntil(10_000) { textExists("line 200") }
        assertTrue(!textExists("line 000"))
        compose.onNodeWithText("Part 1").assertDoesNotExist()
        compose.onNodeWithText("needle", substring = true).assertIsDisplayed()
    }

    @Test
    fun `a word the first part already carries keeps the fold on the first part`() {
        val doc = document(300, needleLine = 10)
        mount(doc, search = SearchMatchTarget("needle", doc.indexOf("needle")))
        compose.waitForIdle()
        compose.onNodeWithText("line 000", substring = true).assertExists()
        compose.onNodeWithText("Part 1").assertExists()
        compose.onNodeWithText("needle", substring = true).assertIsDisplayed()
    }

    @Test
    fun `a word the document does not carry changes nothing`() {
        mount(longDocument, search = SearchMatchTarget("absentword"))
        compose.waitForIdle()
        compose.onNodeWithText("line 000", substring = true).assertExists()
        compose.onNodeWithText("Part 1").assertExists()
    }

    // ------------------------------------------------- the original underneath --

    @Test
    fun `a fence the page cut passes through stays its raw source on both sides`() {
        // A part cut mid-document is not a document: the fence's markers stay
        // text on every part, never re-rendered as a code block (which is
        // what would swallow them — and could misread the cut remainder).
        val fenceDoc = "Intro before the fence.\n\n```ts\n" +
            (0 until 300).joinToString("\n") { "const fenceLine%03d = ".format(it) + "b".repeat(48) } +
            "\n```\n\nOutro after the fence."
        mount(fenceDoc)
        compose.onNodeWithText("```ts", substring = true).assertIsDisplayed()
        compose.onNodeWithText("const fenceLine000", substring = true).assertIsDisplayed()
        val pages = partsOf(fenceDoc).size
        repeat(pages - 1) { compose.onNodeWithTag("agent-prose-next").performClick() }
        compose.onNodeWithText("Outro after the fence", substring = true).assertIsDisplayed()
        compose.onNodeWithTag("agent-prose-next").assertIsNotEnabled()
    }

    @Test
    fun `copy takes the whole folded document, not the part`() {
        mount(longDocument)
        compose.onNodeWithText("Copy full content").performClick()
        compose.onNodeWithText("Copied").assertExists()
        val clip = ApplicationProvider.getApplicationContext<Context>()
            .getSystemService(ClipboardManager::class.java).primaryClip
        assertEquals(longDocument, clip?.getItemAt(0)?.text?.toString())
    }

    @Test
    fun `reading the fold asks for the rest of a truncated row`() {
        val ensured = mutableListOf<String>()
        mount(longDocument, ensured = ensured)
        assertEquals(listOf("a1"), ensured)
    }

    @Test
    fun `a document inside the budgets asks for nothing`() {
        // A short document is not reading a document: no ask, as before.
        val none = mutableListOf<String>()
        mount(document(100), ensured = none)
        assertTrue(none.isEmpty())
    }

    @Test
    fun `the fold re-pages over the original when a truncated row grows`() {
        val truncated = longDocument
        val full = truncated + "\n" + "line 300 the final marker of the original"
        val pages = partsOf(full).size
        var text by mutableStateOf(truncated)
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false, oled = false) {
                Surface {
                    AgentTextBlockView(
                        AgentTextBlock(id = "a1", localId = null, createdAt = 0, invokedAt = null, text = text, meta = null),
                    )
                }
            }
        }
        compose.waitForIdle()
        compose.onNodeWithText("line 000", substring = true).assertExists()
        compose.runOnIdle { text = full }
        // The reader's part survives the growth, and the parts now reach the
        // original's own end.
        repeat(pages - 1) { compose.onNodeWithTag("agent-prose-next").performClick() }
        compose.onNodeWithText("the final marker", substring = true).assertIsDisplayed()
        compose.onNodeWithTag("agent-prose-next").assertIsNotEnabled()
    }

    // ------------------------------------------------------ the notify summary --

    @Test
    fun `the notify summary stays out of the parts and under the fold`() {
        val withSummary = longDocument +
            "\n\nAGENT_NOTIFY_SUMMARY {\"status\":\"done\",\"summary\":\"All checks passed\",\"action\":\"Merge PR\"}"
        mount(withSummary, showSummary = true)
        assertEquals(1, tagCount("agent-text-paged"))
        // The footer composes under the part on screen, and a part of this
        // document is taller than the window: the pin is presence, not
        // viewport placement.
        compose.onNodeWithTag("notify-summary-footer").assertExists()
        compose.onNodeWithText("All checks passed").assertExists()
        assertTrue(!textExists("AGENT_NOTIFY_SUMMARY"))
    }

    @Test
    fun `a hidden summary does not make a short document fold`() {
        val short = "Implemented the fix.\n\n" +
            "AGENT_NOTIFY_SUMMARY {\"status\":\"done\",\"summary\":\"All checks passed\",\"action\":\"Merge PR\"}"
        mount(short, showSummary = false)
        assertEquals(0, tagCount("agent-text-paged"))
        assertEquals(1, tagCount("agent-text-tail"))
        compose.onNodeWithTag("notify-summary-footer").assertDoesNotExist()
        assertTrue(!textExists("AGENT_NOTIFY_SUMMARY"))
    }
}
