package app.hapi.companion.feature.chat.blocks

import androidx.compose.runtime.CompositionLocalProvider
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
import app.hapi.companion.feature.chat.ChatBlockCard
import app.hapi.companion.ui.markdown.LocalMarkdownLinkHandler
import app.hapi.companion.ui.markdown.MarkdownLinkHandler
import app.hapi.companion.ui.theme.HapiTheme
import app.hapi.protocol.chat.UserTextBlock
import app.hapi.protocol.markdown.HrefDecision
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

    private fun show(text: String, sentFrom: String = "hapi-system") {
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
