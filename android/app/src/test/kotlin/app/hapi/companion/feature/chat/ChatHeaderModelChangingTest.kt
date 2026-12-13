package app.hapi.companion.feature.chat

import androidx.compose.material3.Surface
import androidx.compose.runtime.mutableStateOf
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.test.SemanticsMatcher
import androidx.compose.ui.test.assert
import androidx.compose.ui.test.assertCountEquals
import androidx.compose.ui.test.assertTextContains
import androidx.compose.ui.test.hasTestTag
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import app.hapi.companion.ui.theme.HapiTheme
import kotlin.test.Test
import org.junit.Rule
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/**
 * P6p A, the words themselves — web `ModelChangingStatus`
 * (`SessionHeader.tsx:176-184`): beside the model name, a turning dot and
 * "Changing…" while a config change is on its way, and nothing once it has
 * been answered.
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "en-rUS-w412dp-h915dp-xxhdpi")
class ChatHeaderModelChangingTest {
    @get:Rule val compose = createComposeRule()

    private fun header(pending: Boolean, kind: HeaderSecondary.Kind = HeaderSecondary.Kind.MODEL) = ChatHeaderUi(
        title = "Make-up session",
        secondary = HeaderSecondary(kind, "Opus"),
        active = true,
        thinking = true,
        modelChangePending = pending,
    )

    @Test
    fun `a change on its way is said beside the model and goes with the answer`() {
        val pending = mutableStateOf(true)
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false, oled = false) {
                Surface {
                    ChatTitle(header = header(pending.value), reconnecting = false, retry = {})
                }
            }
        }
        compose.waitForIdle()

        // The status is there, with the web's words, and the web's `title` as
        // the pair's description — a phone has no hover for the tooltip.
        compose.onNodeWithTag("chat-header-model-changing").assertExists()
        compose.onNodeWithText("Changing…").assertExists()
        compose.onNodeWithTag("chat-header-model-changing").assert(
            SemanticsMatcher.expectValue(
                SemanticsProperties.ContentDescription,
                listOf("The model will change when the current task finishes."),
            ),
        )
        // The model name it belongs to is still the one the header picked.
        compose.onNodeWithTag("chat-header-secondary").assertTextContains("Opus", substring = true)

        // Answered: the words go.
        compose.runOnIdle { pending.value = false }
        compose.waitForIdle()
        compose.onAllNodes(hasTestTag("chat-header-model-changing")).assertCountEquals(0)
        compose.onNodeWithText("Changing…").assertDoesNotExist()
    }

    @Test
    fun `a header whose item is not the model says nothing of a change`() {
        // Web `SessionHeader.tsx:559`: on a phone only the one item the header
        // picked is drawn, so a change shows where the model line does.
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false, oled = false) {
                Surface {
                    ChatTitle(
                        header = header(pending = true, kind = HeaderSecondary.Kind.PROJECT),
                        reconnecting = false,
                        retry = {},
                    )
                }
            }
        }
        compose.waitForIdle()
        compose.onNodeWithTag("chat-header-model-changing").assertDoesNotExist()
    }
}
