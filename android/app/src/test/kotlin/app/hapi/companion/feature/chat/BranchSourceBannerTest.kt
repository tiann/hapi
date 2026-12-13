package app.hapi.companion.feature.chat

import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.material3.Surface
import androidx.compose.ui.Modifier
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import app.hapi.companion.ui.theme.HapiTheme
import app.hapi.protocol.wire.ConversationBranchMetadata
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue
import org.junit.Rule
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/**
 * The branch-source banner above the thread (web `SessionChat.tsx`'s
 * `conversationBranch` block): a session created by a portable branch says
 * where it came from, which row the branch was taken at and how much the
 * import carried; the source session is a link while the host can navigate
 * there, and a launch that has not settled says so underneath.
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "en-rUS-w412dp-h915dp-xxhdpi")
class BranchSourceBannerTest {
    @get:Rule
    val compose = createComposeRule()

    private val opened = mutableListOf<String>()

    private fun branch(
        sourceSessionId: String = "source-session-1",
        messageLocalId: String? = "branch-req-1",
        messageId: String? = "message-9",
        state: String = "started",
        messageCount: Long = 3,
    ) = ConversationBranchMetadata(
        sourceSessionId = sourceSessionId,
        messageLocalId = messageLocalId,
        messageId = messageId,
        boundary = "before",
        mode = "visible-text",
        requestFingerprint = "fingerprint",
        state = state,
        createdAt = 0,
        messageCount = messageCount,
        workspace = "current",
    )

    private fun mount(
        source: ConversationBranchMetadata,
        onOpenSource: ((String) -> Unit)? = { opened += it },
    ) = compose.setContent {
        HapiTheme {
            Surface(Modifier.fillMaxSize()) {
                BranchSourceBanner(source = source, onOpenSource = onOpenSource)
            }
        }
    }

    @Test
    fun `the banner says where the session came from, at which row and with how much`() {
        mount(branch())
        compose.onNodeWithTag("chat-branch-source-banner").assertIsDisplayed()
        compose.onNodeWithText("Branched from this conversation (visible text)").assertIsDisplayed()
        compose.onNodeWithText("Source session source-session-1").assertIsDisplayed()
        // The local id is the row the branch was taken at; the server id stands in.
        compose.onNodeWithText("Branch point branch-req-1").assertIsDisplayed()
        compose.onNodeWithText("3 reference entries carried over").assertIsDisplayed()
        compose.onNodeWithText(
            "Files are not rolled back. A worktree starts at current HEAD and does not copy uncommitted changes.",
        ).assertIsDisplayed()
        // A settled launch says nothing about uncertainty.
        compose.onNodeWithText(
            "Launch outcome is uncertain. Inspect this session and its queued instruction before creating another branch.",
        ).assertDoesNotExist()
    }

    @Test
    fun `a launch that has not settled says so under the banner`() {
        mount(branch(state = "uncertain"))
        compose.onNodeWithText(
            "Launch outcome is uncertain. Inspect this session and its queued instruction before creating another branch.",
        ).assertIsDisplayed()
    }

    @Test
    fun `the source session is a link that opens it`() {
        mount(branch())
        compose.onNodeWithTag("chat-branch-source-link").assertIsDisplayed().performClick()
        assertEquals(listOf("source-session-1"), opened)
    }

    @Test
    fun `without a source session the banner is words only`() {
        mount(branch(sourceSessionId = "", messageLocalId = null, messageId = null, messageCount = 0))
        // Nothing to link to: the label is not a button and clicking it goes nowhere.
        compose.onNodeWithTag("chat-branch-source-link").assertIsDisplayed().performClick()
        assertTrue(opened.isEmpty(), "no source session means no navigation")
        compose.onNodeWithTag("chat-branch-source-banner-session").assertDoesNotExist()
        compose.onNodeWithTag("chat-branch-source-banner-message").assertDoesNotExist()
        compose.onNodeWithTag("chat-branch-source-banner-count").assertDoesNotExist()
        compose.onNodeWithText(
            "Files are not rolled back. A worktree starts at current HEAD and does not copy uncommitted changes.",
        ).assertIsDisplayed()
    }

    @Test
    fun `a host without session navigation keeps the banner but does not link`() {
        mount(branch(), onOpenSource = null)
        compose.onNodeWithTag("chat-branch-source-link").assertIsDisplayed().performClick()
        assertTrue(opened.isEmpty())
    }

    @Test
    fun `the facts are only the fields the metadata actually has`() {
        assertEquals(
            listOf(BranchSourceFact.SESSION, BranchSourceFact.MESSAGE, BranchSourceFact.COUNT),
            branchSourceFacts(branch()),
        )
        assertEquals(
            listOf(BranchSourceFact.COUNT),
            branchSourceFacts(branch(sourceSessionId = " ", messageLocalId = null, messageId = null)),
        )
        assertEquals(
            listOf(BranchSourceFact.SESSION, BranchSourceFact.MESSAGE),
            branchSourceFacts(branch(messageLocalId = null, messageCount = 0)),
        )
        assertEquals(
            emptyList(),
            branchSourceFacts(branch(sourceSessionId = "", messageLocalId = null, messageId = null, messageCount = 0)),
        )
    }
}
