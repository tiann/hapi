package app.hapi.companion.feature.chat.composer

import android.content.ClipboardManager
import android.content.Context
import androidx.compose.material3.Surface
import androidx.compose.runtime.mutableStateOf
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.test.assertTextContains
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performSemanticsAction
import androidx.test.core.app.ApplicationProvider
import app.hapi.companion.feature.chat.ComposerUiState
import app.hapi.companion.ui.theme.HapiTheme
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test

/** Exercise the composer wiring, not just the pure segment helpers. */
class AtomicMentionInputTest {
    @get:Rule val compose = createComposeRule()

    @Test fun pickedSessionDisplaysChipAndCopyCutPasteSendKeepItsFullId() {
        val id = "12345678-full-session-id"
        val wireLink = "[Peer](/sessions/$id)"
        val input = mutableStateOf(ComposerInputValue(ComposerSegments.fromSerialized("see @pe tail", ComposerSelection(7))))
        val sent = mutableListOf<String>()
        val suggestion = MentionSuggestion.SessionMention(id, "Peer", "session:$id", "@Peer", "Session · 12345678")
        compose.setContent {
            HapiTheme {
                Surface {
                    val value = input.value
                    ChatComposer(
                        state = ComposerUiState(value.text, isSending = false, canSteer = false,
                            caretPosition = value.selectionEnd, input = value),
                        onTextChange = { input.value = it },
                        onSend = { sent += input.value.text }, onSendSteer = {}, onAbort = {},
                        mentionSuggestions = if (value.mirror.contains("@pe")) listOf(suggestion) else emptyList(),
                        onMentionSelected = { row ->
                            val current = input.value
                            current.copy(edit = ComposerSegments.applySuggestion(current.edit, ComposerSegments.session(row.let { (it as MentionSuggestion.SessionMention).id }, "Peer")),
                                generation = current.generation + 1).also { input.value = it }
                        },
                    )
                }
            }
        }
        compose.onNodeWithText("@Peer").performClick()
        val field = compose.onNodeWithTag("chat-composer-input")
        field.assertTextContains("see @Peer tail")
        compose.runOnIdle {
            assertEquals("see $wireLink tail", input.value.text)
            assertEquals("see \uFFFC tail", input.value.mirror)
        }
        field.performClick()
        field.performSemanticsAction(SemanticsActions.SetSelection) { set -> assertTrue(set(5, 4, true)) }
        field.performSemanticsAction(SemanticsActions.CopyText) { copy -> assertTrue(copy()) }
        compose.runOnIdle {
            val clipboard = ApplicationProvider.getApplicationContext<Context>().getSystemService(ClipboardManager::class.java)
            assertEquals(wireLink, clipboard.primaryClip!!.getItemAt(0).text.toString())
        }
        field.performSemanticsAction(SemanticsActions.CutText) { cut -> assertTrue(cut()) }
        field.assertTextContains("see  tail")
        field.performSemanticsAction(SemanticsActions.PasteText) { paste -> assertTrue(paste()) }
        field.assertTextContains("see @Peer tail")
        compose.onNodeWithContentDescription("Send").performClick()
        compose.runOnIdle { assertEquals(listOf("see $wireLink tail"), sent) }
    }
}
