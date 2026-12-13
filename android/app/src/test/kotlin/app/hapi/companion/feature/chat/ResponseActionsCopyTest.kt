package app.hapi.companion.feature.chat

import android.content.ClipboardManager
import android.content.Context
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.performClick
import androidx.test.core.app.ApplicationProvider
import app.hapi.companion.feature.chat.blocks.previewToolCall
import app.hapi.companion.ui.theme.HapiTheme
import app.hapi.protocol.chat.AgentTextBlock
import app.hapi.protocol.chat.UserTextBlock
import kotlin.test.assertEquals
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/**
 * The response footer's copy through the production action row: the row gates
 * on the footer's parts alone, and the run's reply is joined only by the
 * click that copies it — never while a live revision recomposes the row.
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "en")
class ResponseActionsCopyTest {
    @get:Rule val compose = createComposeRule()

    private fun user(id: String) = UserTextBlock(id, null, 0, null, "hi", null, null, null, null)
    private fun text(id: String, body: String) =
        AgentTextBlock(id = id, localId = null, createdAt = 0, invokedAt = null, model = null, text = body, meta = null)

    private fun clipboardText(): String? =
        ApplicationProvider.getApplicationContext<Context>()
            .getSystemService(ClipboardManager::class.java)
            ?.primaryClip
            ?.getItemAt(0)
            ?.text
            ?.toString()

    @Test fun `composing the row never joins, the click joins once and copies`() {
        val joins = mutableListOf<List<String>>()
        val memo = ResponseFooterMemo(joinCopyText = { texts ->
            joins += texts
            texts.joinToString("\n\n").ifEmpty { null }
        })
        val footer = memo.build(
            listOf(user("u1"), text("a1", "first paragraph"), text("a2", "second paragraph")),
            emptyMap(),
            false,
        ).getValue("a2")
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                ResponseActions(footer, onShowDetails = {})
            }
        }
        compose.waitForIdle()
        // The row composed from the footer's parts; the reply was never joined.
        assertEquals(0, joins.size)
        compose.onNodeWithContentDescription("Copy full content").assertExists()
        compose.onNodeWithTag("chat-message-copy").performClick()
        // The click joins the run's reply and the copy lands on the clipboard.
        compose.waitUntil(5_000) { clipboardText() == "first paragraph\n\nsecond paragraph" }
        compose.runOnIdle {
            assertEquals(1, joins.size)
            assertEquals("first paragraph\n\nsecond paragraph", clipboardText())
        }
    }

    @Test fun `a later live revision copies its own text`() {
        val joins = mutableListOf<List<String>>()
        val memo = ResponseFooterMemo(joinCopyText = { texts ->
            joins += texts
            texts.joinToString("\n\n").ifEmpty { null }
        })
        fun footerOf(revision: Int) =
            memo.build(listOf(user("u1"), text("tail", "revision $revision")), emptyMap(), false).getValue("tail")
        var footer by mutableStateOf(footerOf(1))
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                ResponseActions(footer, onShowDetails = {})
            }
        }
        compose.waitForIdle()
        assertEquals(0, joins.size)
        val firstClick = checkNotNull(compose.onNodeWithTag("chat-message-copy")
            .fetchSemanticsNode().config[SemanticsActions.OnClick].action)
        compose.runOnIdle {
            firstClick()
            // An SSE update can land on the same main-thread turn as a tap. Do
            // not defer the copy to a composition that might already have a new key.
            footer = footerOf(2)
            assertEquals("revision 1", clipboardText())
        }
        // The new footer does not join until it is tapped.
        compose.waitForIdle()
        assertEquals(1, joins.size)
        compose.onNodeWithTag("chat-message-copy").performClick()
        compose.waitUntil(5_000) { clipboardText() == "revision 2" }
        compose.runOnIdle {
            assertEquals(2, joins.size)
            assertEquals("revision 2", clipboardText())
        }
    }

    @Test fun `an oversized run anticipates the export button without joining`() {
        val joins = mutableListOf<List<String>>()
        val memo = ResponseFooterMemo(joinCopyText = { texts ->
            joins += texts
            texts.joinToString("\n\n").ifEmpty { null }
        })
        val big = "x".repeat(70_000)
        val footer = memo.build(listOf(user("u1"), text("a1", big)), emptyMap(), false).getValue("a1")
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                ResponseActions(footer, onShowDetails = {})
            }
        }
        compose.waitForIdle()
        // The oversized reply is never joined to say so: the button shows the
        // export entry from the exact joined length alone.
        assertEquals(0, joins.size)
        compose.onNodeWithContentDescription("Export full text").assertExists()
        compose.onNodeWithContentDescription("Copy full content").assertDoesNotExist()
    }

    @Test fun `a run without copy parts keeps its row without a copy button`() {
        val memo = ResponseFooterMemo()
        val footer = memo.build(listOf(user("u1"), previewToolCall("t1", "Bash")), emptyMap(), false).getValue("t1")
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                ResponseActions(footer, onShowDetails = {})
            }
        }
        compose.waitForIdle()
        compose.onNodeWithTag("chat-message-copy").assertDoesNotExist()
        // The tool-only response keeps the rest of its row, the time included.
        compose.onNodeWithTag("chat-message-time").assertExists()
    }
}
