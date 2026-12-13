package app.hapi.companion.feature.chat

import android.content.ClipboardManager
import android.content.Context
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.text.LinkAnnotation
import androidx.compose.ui.test.ExperimentalTestApi
import androidx.compose.ui.test.performFirstLinkClick
import app.hapi.companion.feature.chat.blocks.LocalSearchMatch
import app.hapi.companion.feature.chat.blocks.LocalSearchWordAnchor
import app.hapi.companion.feature.chat.blocks.UserTextBlockView
import androidx.compose.ui.semantics.SemanticsNode
import androidx.compose.ui.semantics.getOrNull
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.test.onRoot
import app.hapi.companion.ui.markdown.LocalMarkdownLinkHandler
import app.hapi.companion.ui.markdown.MarkdownLinkHandler
import app.hapi.protocol.markdown.HrefDecision
import androidx.compose.runtime.mutableStateOf
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.test.core.app.ApplicationProvider
import app.hapi.companion.ui.theme.HapiTheme
import app.hapi.data.store.ChatHistoryPagingState
import app.hapi.protocol.chat.BranchImport
import app.hapi.protocol.chat.UserTextBlock
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "en")
class UserTextBubbleTest {
    @get:Rule val compose = createComposeRule()

    @Test fun `copy follows the transcript translation toggle in either direction`() {
        val original = "日本語の指示"
        val sent = "The English instruction"
        mount(prompt(sent, meta = JsonObject(mapOf("translatedFrom" to JsonPrimitive(original)))))

        compose.onNodeWithText(original).assertExists()
        compose.onNodeWithText(sent).assertDoesNotExist()
        assertCopied(original)
        compose.onNodeWithTag("chat-user-translation-toggle").performClick()
        compose.onNodeWithText(sent).assertExists()
        compose.onNodeWithText(original).assertDoesNotExist()
        assertCopied(sent)
        compose.onNodeWithTag("chat-user-translation-toggle").performClick()
        assertCopied(original)
    }

    @Test fun `an empty original variant cannot erase the readable wire message`() {
        val body = "Readable first\nReadable second\nReadable third"
        mount(prompt(body, meta = JsonObject(mapOf("translatedFrom" to JsonPrimitive(" \n ")))))
        compose.onNodeWithText(body, useUnmergedTree = true).assertExists()
        compose.onNodeWithTag("chat-user-translation-toggle").assertDoesNotExist()
        assertCopied(body)
    }

    @Test fun `a partial translation echo keeps the original and offers no blank variant`() {
        val original = "第一行\n第二行\n第三行"
        mount(prompt(" ", meta = JsonObject(mapOf("translatedFrom" to JsonPrimitive(original)))))
        compose.onNodeWithText(original, useUnmergedTree = true).assertExists()
        compose.onNodeWithTag("chat-user-translation-toggle").assertDoesNotExist()
        assertCopied(original)
    }

    @Test fun `the branch reference starts folded and copying the prompt leaves it out`() {
        val reference = "Reference from the original conversation"
        val instruction = "Carry on from here"
        mount(prompt(reference + BranchImport.MARKER + instruction, localId = "branch-request"), branch = true)

        compose.onNodeWithText(instruction).assertExists()
        compose.onNodeWithText("Imported conversation reference").assertExists()
        compose.onNodeWithText(reference).assertDoesNotExist()
        assertCopied(instruction)
        compose.onNodeWithTag("chat-branch-reference-toggle").performClick()
        compose.onNodeWithTag("chat-branch-reference").assertExists()
        assertCopied(instruction)
        compose.onNodeWithTag("chat-branch-reference-toggle").performClick()
        compose.onNodeWithTag("chat-branch-reference").assertDoesNotExist()
    }

    @Test fun `a translation failure marks a task prompt without making it a failed send`() {
        mount(prompt("Untranslated prompt", localId = "hapi-task:one:1", meta = JsonObject(mapOf("translationFailed" to JsonPrimitive(true)))))

        compose.onNodeWithTag("chat-user-from-task").assertExists()
        compose.onNodeWithText("Not translated").assertExists()
        compose.onNodeWithContentDescription("Translation failed, so your original text was sent to the agent.").assertExists()
        compose.onNodeWithTag("user-send-line").assertDoesNotExist()
        assertCopied("Untranslated prompt")
    }

    @Test fun `only an ordinary prompt waiting on the wire shows translating`() {
        val sending = prompt("Please translate this", status = "sending")
        val waiting = mutableStateOf(inFlight(sending))
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                TranscriptFixture(thread(null, translate = true), waiting.value)
            }
        }

        compose.onNodeWithText("Translating…").assertExists()
        compose.runOnIdle { waiting.value = inFlight(prompt("/help", status = "sending")) }
        compose.onNodeWithText("Translating…").assertDoesNotExist()
    }

    @Test fun `a three-line prompt retains its exact wording before and after the same local message settles`() {
        val text = "第一行 Alpha\n第二行 Beta\n第三行 Gamma"
        val pending = prompt(text, localId = "three-lines", status = "sending")
        val delivered = UserTextBlock("three-lines-echo", "three-lines", 1, null, text, null, "sent", null, null)
        val settled = mutableStateOf(false)
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                TranscriptFixture(
                    thread(if (settled.value) delivered else null),
                    if (settled.value) null else inFlight(pending),
                )
            }
        }

        compose.onNodeWithTag("chat-user-prompt-plain", useUnmergedTree = true).assertExists()
        compose.onNodeWithText(text, useUnmergedTree = true).assertExists()
        compose.runOnIdle { settled.value = true }
        compose.onNodeWithText(text, useUnmergedTree = true).assertExists()
    }

    @Test fun `only plain input skips the formatting path`() {
        assertTrue(app.hapi.companion.feature.chat.blocks.isPlainPromptText("第一行\r\nSecond line\nثالث سطر"))
        for (rich in listOf("**bold**", "1. list", "a\n---", "第一段\r\n \r\n第二段", "docs/README.md", "www.example.test", "[x](y)", "&amp;", "`code`")) {
            assertFalse(app.hapi.companion.feature.chat.blocks.isPlainPromptText(rich), rich)
        }
    }

    @OptIn(ExperimentalTestApi::class)
    @Test fun `a prompt is markdown, and the wire is what gets copied`() {
        val wire = "Keep **bold** and `npm run` [web](https://example.test) " +
            "[Peer \\[title\\]](/sessions/full%2Fpeer-id) /sessions/other-id"
        val opened = mutableListOf<String>()
        var openedUrl: String? = null
        val handler = object : MarkdownLinkHandler {
            override fun onFilePath(path: String, line: Int?) = Unit
            override fun onUrl(url: String, decision: HrefDecision) { openedUrl = url }
            override fun onSessionReference(sessionId: String) { opened += sessionId }
            override fun onSpaRoute(target: String) = Unit
        }
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                CompositionLocalProvider(LocalMarkdownLinkHandler provides handler) {
                    TranscriptFixture(thread(prompt(wire)))
                }
            }
        }

        // P6z: the operator's own words render as markdown (web `user-bubble.tsx`
        // → `MarkdownRenderer preserveSingleLineBreaks`): the markers are gone
        // and their meaning is in the spans.
        val texts = annotatedTexts()
        val paragraph = texts.first { "Keep" in it.text }
        assertTrue(paragraph.text.contains("bold"), paragraph.text)
        assertFalse(paragraph.text.contains("**"), "the bold marker must not be drawn: " + paragraph.text)
        val bold = paragraph.text.indexOf("bold")
        assertTrue(
            paragraph.spanStyles.any {
                it.item.fontWeight == FontWeight.SemiBold && it.start <= bold && it.end >= bold + "bold".length
            },
            "bold text carries the semibold span",
        )
        val code = paragraph.text.indexOf("npm run")
        assertTrue(code >= 0, paragraph.text)
        assertTrue(
            paragraph.spanStyles.any {
                it.item.fontFamily == FontFamily.Monospace && it.start <= code && it.end >= code + "npm run".length
            },
            "an inline code run keeps the monospace face",
        )
        // The links are the walker's: the session citation, the web URL.
        val tags = paragraph.getLinkAnnotations(0, paragraph.text.length).map { (it.item as LinkAnnotation.Clickable).tag }
        assertTrue(tags.contains("hapi-session:full/peer-id"), tags.toString())
        assertTrue(tags.contains("url:https://example.test"), tags.toString())

        compose.onNodeWithText(paragraph.text).performFirstLinkClick {
            (it.item as? LinkAnnotation.Clickable)?.tag == "hapi-session:full/peer-id"
        }
        compose.runOnIdle { assertEquals(listOf("full/peer-id"), opened) }

        // Copy is the message on the wire, never the drawing: the same text the
        // operator sent, markers and all (web `getMessageCopyText`).
        assertCopied(wire)
    }

    @Test fun `a prompt's special words are still coloured, its links are not`() {
        // Web `LazyRainbowText`: the rainbow rides on the rendered markdown —
        // a special word in prose is coloured letter by letter, and one inside a
        // link is not (there it is a string child of an `<a>`, not of the `<p>`).
        mount(prompt("please step by step look at [step by step](https://x.test)"))

        val texts = annotatedTexts()
        val prose = texts.first { "please" in it.text }
        val at = prose.text.indexOf("step by step")
        assertTrue(at >= 0, prose.text)
        // One span per letter, over the prose occurrence…
        val letters = prose.spanStyles.filter { it.end - it.start == 1 }
        assertEquals(
            "step by step".length,
            letters.count { it.start >= at && it.end <= at + "step by step".length },
            "each letter of the special word is coloured",
        )
        // …and none over the linked one: a link keeps its own style.
        val linked = prose.text.lastIndexOf("step by step")
        assertTrue(linked > at, "the link's copy follows the prose one")
        assertTrue(
            letters.none { it.start >= linked && it.end <= linked + "step by step".length },
            "the linked words keep the link's own style",
        )
    }

    @Test fun `a prompt with only a markdown reference definition remains readable`() {
        val source = "[reference]: https://example.test"
        mount(prompt(source))
        compose.onNodeWithText(source).assertExists()
    }

    @Test fun `a prompt's single line breaks stay line breaks, blocks stay blocks`() {
        val wire = "first line\nsecond line\n\n- one\n- two\n\n```\ncode boat\n```"
        mount(prompt(wire))

        val texts = annotatedTexts().map { it.text }
        // Web `remarkBreaks`: a soft break is a break, not a space.
        assertTrue(texts.any { it.contains("first line\nsecond line") }, texts.toString())
        // A list is a list and a fence is a fence — not one paragraph of prose.
        assertTrue(texts.any { it.contains("one") })
        assertTrue(texts.any { it.contains("two") })
        assertTrue(texts.any { it.contains("code boat") })
    }

    @Test fun `search highlights plain words without switching renderer or moving the three lines`() {
        val text = "First line\nSecond line\nThird line"
        val query = mutableStateOf<SearchMatchTarget?>(null)
        var anchored: Float? = null
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                CompositionLocalProvider(
                    LocalSearchMatch provides query.value,
                    LocalSearchWordAnchor provides { y -> anchored = y },
                ) { UserTextBlockView(prompt(text)) }
            }
        }
        val plain = compose.onNodeWithTag("chat-user-prompt-plain", useUnmergedTree = true)
        val before = plain.fetchSemanticsNode().boundsInRoot
        compose.runOnIdle { query.value = SearchMatchTarget("Second") }
        assertEquals(before, plain.fetchSemanticsNode().boundsInRoot)
        compose.onNodeWithTag("chat-user-prompt-markdown").assertDoesNotExist()
        assertTrue(annotatedTexts().first { it.text == text }.spanStyles.any {
            it.item.background != androidx.compose.ui.graphics.Color.Unspecified
        })
        assertNotNull(anchored, "the search highlight has a viewport anchor")
    }

    @Test fun `a search hit in a rendered prompt reports where it landed`() {
        var anchored: Float? = null
        val text = "a first paragraph with nothing\n\nthe **needle** sits here"
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                CompositionLocalProvider(
                    LocalMarkdownLinkHandler provides noopHandler,
                    LocalSearchMatch provides SearchMatchTarget("needle"),
                    LocalSearchWordAnchor provides { y -> anchored = y },
                ) {
                    UserTextBlockView(prompt(text))
                }
            }
        }
        compose.waitForIdle()

        // The block that paints the word is the one that says where it is.
        assertNotNull(anchored, "the prompt reports the painted word's position")
        // And the word itself is painted with the match background.
        val painted = annotatedTexts().first { "needle" in it.text }
        assertTrue(
            painted.spanStyles.any { it.item.background != androidx.compose.ui.graphics.Color.Unspecified },
            "the match carries a background span",
        )
    }

    private val noopHandler = object : MarkdownLinkHandler {
        override fun onFilePath(path: String, line: Int?) = Unit
        override fun onUrl(url: String, decision: HrefDecision) = Unit
        override fun onSessionReference(sessionId: String) = Unit
        override fun onSpaRoute(target: String) = Unit
    }

    /** Every text the prompt drew, in tree order (the markdown walker makes one per block). */
    private fun annotatedTexts(): List<AnnotatedString> {
        val out = mutableListOf<AnnotatedString>()
        fun walk(node: SemanticsNode) {
            node.config.getOrNull(SemanticsProperties.Text)?.let { out += it }
            node.children.forEach(::walk)
        }
        walk(compose.onRoot().fetchSemanticsNode())
        return out
    }

    private fun assertCopied(expected: String) {
        compose.onNodeWithTag("chat-message-copy").performClick()
        compose.runOnIdle {
            val context = ApplicationProvider.getApplicationContext<Context>()
            val clipboard = context.getSystemService(ClipboardManager::class.java)
            assertEquals(expected, clipboard?.primaryClip?.getItemAt(0)?.text?.toString())
        }
    }

    private fun mount(block: UserTextBlock, branch: Boolean = false) {
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) { TranscriptFixture(thread(block, branch = branch)) }
        }
    }

    @Composable
    private fun TranscriptFixture(state: ChatUiState, waiting: ThreadWaitingRow? = null) {
        ChatTranscript(
            state = state,
            paging = ChatHistoryPagingState(),
            jumpToken = 0,
            jumpingLatest = false,
            onViewport = { _, _ -> },
            onLayout = { _, _ -> },
            onRetryHistory = {},
            onJumpToLatest = {},
            waitingRow = waiting,
        )
    }

    private fun thread(block: UserTextBlock?, translate: Boolean = false, branch: Boolean = false) = ChatUiState(
        sessionId = "words",
        header = ChatHeaderUi("Conversation", active = true, thinking = false, translateInput = translate, hasConversationBranch = branch),
        flavor = null, basePath = null, blocks = listOfNotNull(block), permissionOverrides = emptyMap(),
        hasMore = false, isLoadingOlder = false, isSyncingTail = false, isInitialLoading = false,
        loadFailed = false, warning = null, tailRevision = 0,
    )

    private fun prompt(
        text: String,
        localId: String = "local",
        status: String = "sent",
        meta: JsonObject? = null,
    ) = UserTextBlock("prompt", localId, 1, null, text, null, status, null, meta)

    private fun inFlight(block: UserTextBlock) = ThreadWaitingRow(
        row = QueuedRowUi(
            id = block.id, localId = block.localId, text = block.text, attachmentNames = emptyList(), scheduledAt = null,
            canAct = false, canSteer = false, sending = true,
        ),
        block = block,
        phase = SendPhase.Sending,
        arrived = false,
    )
}
