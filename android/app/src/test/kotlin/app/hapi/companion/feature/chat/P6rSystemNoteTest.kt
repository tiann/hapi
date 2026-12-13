package app.hapi.companion.feature.chat

import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import app.hapi.companion.feature.chat.blocks.UserTextBlockView
import app.hapi.companion.feature.chat.blocks.isSystemNote
import app.hapi.companion.ui.theme.HapiTheme
import app.hapi.protocol.chat.UserTextBlock
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue
import org.junit.Rule
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/**
 * P6r B — a notice the hub put in the conversation (`meta.sentFrom ===
 * "hapi-system"`, web `isSystemNoteMeta`) is not the operator's prompt: the
 * row is a centred line (web `UserMessage.tsx`'s `system-note` branch), and
 * nothing on it can be copied, forked, branched or shared.
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "en-w412dp-h915dp-xxhdpi")
class P6rSystemNoteTest {
    @get:Rule val compose = createComposeRule()

    private fun note(meta: kotlinx.serialization.json.JsonElement?, text: String = "Session woken to finish the queue") =
        UserTextBlock(
            id = "u1",
            localId = null,
            createdAt = 1_797_000_000_000,
            invokedAt = null,
            text = text,
            attachments = null,
            status = null,
            originalText = null,
            meta = meta,
        )

    @Test
    fun `a hub notice is told by the row that says where it came from`() {
        assertTrue(note(buildJsonObject { put("sentFrom", JsonPrimitive("hapi-system")) }).isSystemNote())
        assertFalse(note(buildJsonObject { put("sentFrom", JsonPrimitive("cli")) }).isSystemNote())
        assertFalse(note(null).isSystemNote())
        // Not a string, not the marker: an operator's prompt as ever.
        assertFalse(note(buildJsonObject { put("sentFrom", JsonPrimitive(7)) }).isSystemNote())
    }

    @Test
    fun `a notice draws as a centred line and not as a bubble`() {
        compose.setContent {
            HapiTheme(dynamicColor = false) {
                UserTextBlockView(note(buildJsonObject { put("sentFrom", JsonPrimitive("hapi-system")) }))
            }
        }
        compose.onNodeWithTag("chat-system-note").assertIsDisplayed()
        compose.onNodeWithText("Session woken to finish the queue").assertIsDisplayed()
        compose.onNodeWithTag("chat-user-bubble").assertDoesNotExist()
        compose.onNodeWithTag("chat-user-translation-toggle").assertDoesNotExist()
    }

    @Test
    fun `an operator prompt keeps its bubble`() {
        compose.setContent {
            HapiTheme(dynamicColor = false) {
                UserTextBlockView(note(buildJsonObject { put("sentFrom", JsonPrimitive("cli")) }, text = "fix the tests"))
            }
        }
        compose.onNodeWithTag("chat-user-bubble").assertIsDisplayed()
        compose.onNodeWithTag("chat-system-note").assertDoesNotExist()
    }

    @Test
    fun `no actions row is drawn under a notice whatever it carries`() {
        // A user row with every reason to have one — words, a shareable turn, a time.
        assertTrue(showsMessageActionsRow(true, false, shareable = true, hasHistory = true, hasText = true, hasTime = true, hasFooter = false))
        assertTrue(showsMessageActionsRow(true, false, shareable = false, hasHistory = false, hasText = true, hasTime = false, hasFooter = false))
        // A notice has none of it.
        assertEquals(
            false,
            showsMessageActionsRow(true, true, shareable = true, hasHistory = true, hasText = true, hasTime = true, hasFooter = false),
        )
        // An assistant message's line is its footer's, as before.
        assertTrue(showsMessageActionsRow(false, false, shareable = false, hasHistory = false, hasText = false, hasTime = false, hasFooter = true))
        assertFalse(showsMessageActionsRow(false, false, shareable = true, hasHistory = true, hasText = true, hasTime = true, hasFooter = false))
    }
}
