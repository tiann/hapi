package app.hapi.companion.feature.chat.blocks

import android.content.Context
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.test.SemanticsMatcher
import androidx.compose.ui.test.assert
import androidx.compose.ui.test.assertCountEquals
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.getUnclippedBoundsInRoot
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onAllNodesWithTag
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.height
import androidx.test.core.app.ApplicationProvider
import app.hapi.companion.feature.chat.ChatBlockCard
import app.hapi.companion.feature.chat.ChatMedia
import app.hapi.companion.feature.chat.LocalChatMedia
import app.hapi.companion.ui.markdown.LocalMarkdownLinkHandler
import app.hapi.companion.ui.markdown.MarkdownLinkHandler
import app.hapi.companion.ui.markdown.SessionImageRequest
import app.hapi.companion.ui.theme.HapiTheme
import app.hapi.protocol.chat.UserTextBlock
import app.hapi.protocol.markdown.HrefDecision
import coil.ImageLoader
import coil.fetch.Fetcher
import java.util.concurrent.CopyOnWriteArrayList
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "en-w412dp-h915dp-xxhdpi")
class SessionReceiptBlockViewTest {
    @get:Rule val compose = createComposeRule()

    private val opened = mutableListOf<String>()

    private fun show(text: String, sentFrom: String = "hapi-system", media: ChatMedia? = null) {
        val links = object : MarkdownLinkHandler {
            override fun onFilePath(path: String, line: Int?) { opened += "own:$path" }
            override fun onSessionReference(sessionId: String) { opened += "session:$sessionId" }
            override fun onUrl(url: String, decision: HrefDecision) = Unit
        }
        val block = UserTextBlock(
            id = "u", localId = null, createdAt = 0, invokedAt = 0, text = text, attachments = null, status = null,
            originalText = null, meta = buildJsonObject { put("sentFrom", sentFrom) },
        )
        compose.setContent {
            HapiTheme {
                CompositionLocalProvider(
                    LocalMarkdownLinkHandler provides links,
                    LocalChatMedia provides (media ?: LocalChatMedia.current),
                    LocalOpenSessionFile provides { sessionId, path, line -> opened += "$sessionId:$path:$line" },
                ) { ChatBlockCard(block, basePath = null) }
            }
        }
        compose.waitForIdle()
    }

    private fun receipt(vararg replies: String, covers: Int = 1): String =
        "[hapi receipt] Worker \"[Fix the parser](/sessions/peer-1)\" finished its turn." +
            (if (covers > 1) " This covers $covers messages you sent it." else "") +
            " Quoted below.\n\n" + replies.joinToString("\n\n") { ">>>>>\n$it\n>>>>>" }

    @Test
    fun `shows the reply under a link to the peer, without the wording for the agent`() {
        show(receipt("**Done**, tests pass.", covers = 3))
        compose.onNodeWithText("Done, tests pass.").assertIsDisplayed()
        compose.onNodeWithText("answers 3 messages", useUnmergedTree = true).assertIsDisplayed()
        compose.onNodeWithTag("session-receipt-open")
            .assert(SemanticsMatcher.expectValue(SemanticsProperties.StateDescription, "answers 3 messages"))
        compose.onAllNodesWithText("hapi receipt", substring = true).assertCountEquals(0)
        compose.onAllNodesWithTag("session-receipt-toggle").assertCountEquals(0)
        compose.onNodeWithTag("session-receipt-open").performClick()
        assertEquals(listOf("session:peer-1"), opened)
    }

    @Test
    fun `opens a file the reply names in the peer's workspace`() {
        show(receipt("`src/parser.ts:12`"))
        compose.onNodeWithText("src/parser.ts:12").performClick()
        assertEquals(listOf("peer-1:src/parser.ts:12"), opened)
    }

    @Test
    fun `loads an image at an absolute path in the peer's workspace`() {
        var peerRoot by mutableStateOf<String?>(null)
        val requested = CopyOnWriteArrayList<String>()
        val loader = ImageLoader.Builder(ApplicationProvider.getApplicationContext<Context>())
            .components {
                add(Fetcher.Factory<SessionImageRequest> { data, _, _ ->
                    requested += "${data.sessionId}:${data.path}"
                    null
                })
            }
            .build()
        show(
            receipt("![shot](/work/peer/shot.png)"),
            media = ChatMedia(
                imageLoader = null, generatedImageUrl = { null }, sessionFileImageLoader = loader, sessionId = "own",
                workspacePath = { "/work/own" }, peerWorkspacePath = { if (it == "peer-1") peerRoot else null },
            ),
        )
        assertEquals(emptyList<String>(), requested)
        // The session list can load after the chat.
        peerRoot = "/work/peer"
        // waitUntil alone does not run the main looper the image request is posted to.
        compose.waitForIdle()
        compose.waitUntil(5_000) { requested.isNotEmpty() }
        assertEquals("peer-1:/work/peer/shot.png", requested.first())
    }

    @Test
    fun `folds a long reply until asked`() {
        show(receipt((1..40).joinToString("\n\n") { "Paragraph $it" }))
        val folded = compose.onNodeWithTag("session-receipt").getUnclippedBoundsInRoot().height
        assertTrue("folded card is $folded high", folded < 300.dp)
        compose.onNodeWithText("Show more").performClick()
        assertTrue(compose.onNodeWithTag("session-receipt").getUnclippedBoundsInRoot().height > 800.dp)
        compose.onNodeWithText("Show less").assertExists()
    }

    @Test
    fun `keeps earlier replies behind a disclosure`() {
        show(receipt("First answer.", "Second answer.", covers = 2))
        compose.onNodeWithText("Second answer.").assertIsDisplayed()
        compose.onAllNodesWithText("First answer.").assertCountEquals(0)
        compose.onNodeWithTag("session-receipt-earlier").performClick()
        compose.onNodeWithText("First answer.").assertIsDisplayed()
    }

    @Test
    fun `leaves the same words from a person as a message`() {
        show(receipt("Done."), sentFrom = "webapp")
        compose.onAllNodesWithTag("session-receipt").assertCountEquals(0)
        compose.onNodeWithText("[hapi receipt]", substring = true).assertIsDisplayed()
    }
}
