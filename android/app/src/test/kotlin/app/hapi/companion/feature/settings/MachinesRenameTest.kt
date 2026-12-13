package app.hapi.companion.feature.settings

import androidx.activity.ComponentActivity
import androidx.compose.foundation.focusable
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.size
import androidx.compose.material3.Surface
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.input.key.Key
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.test.ExperimentalTestApi
import androidx.compose.ui.test.assertCountEquals
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.compose.ui.test.onAllNodesWithTag
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performImeAction
import androidx.compose.ui.test.performKeyInput
import androidx.compose.ui.test.performTextReplacement
import androidx.compose.ui.test.pressKey
import androidx.compose.ui.unit.dp
import app.hapi.companion.ui.theme.HapiTheme
import app.hapi.protocol.wire.Machine
import app.hapi.protocol.wire.MachineMetadata
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlinx.coroutines.CompletableDeferred
import org.junit.Rule
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/**
 * P6v C, on the row as it is drawn: the machines page's inline rename closes
 * three ways, and only two of them save.
 *
 * The web's row saves on `onBlur` as well as on Enter, so tapping away commits
 * the name. Android has two more ways *out* of the editor — the back key and
 * Escape — and both close it, which itself clears the field's focus. That last
 * blur is what this pins down: it must not turn Escape into a save of the name
 * the operator asked to give up, and a save that landed must not be sent twice.
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "en-w412dp-h915dp-xxhdpi")
@OptIn(ExperimentalTestApi::class)
class MachinesRenameTest {
    @get:Rule val compose = createAndroidComposeRule<ComponentActivity>()

    private val machine = Machine(
        id = "3f2a9c1e-7b4d-4c1a-9e2f-5d6a7b8c9d0e",
        namespace = "default",
        seq = 1,
        createdAt = 0,
        updatedAt = 0,
        active = true,
        activeAt = 0,
        metadata = MachineMetadata(
            host = "studio-mac.local",
            platform = "darwin",
            happyCliVersion = "0.36.7",
            displayName = "Studio Mac",
        ),
        metadataVersion = 1,
        runnerState = null,
        runnerStateVersion = 0,
    )

    /** What the row asked the hub for, in order. */
    private val sent = mutableListOf<String>()

    /** The node that takes the focus when the operator taps away from the name. */
    private val elsewhere = FocusRequester()

    private val field = "machine-name-field"
    private val input = "machine-name-field-input"

    private fun mount(onRename: suspend (String, String) -> RenameOutcome) {
        sent.clear()
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                Surface {
                    Box(Modifier.size(412.dp, 915.dp)) {
                        Column {
                            MachineListContent(
                                machines = listOf(machine),
                                onRename = { id, draft ->
                                    sent += draft
                                    onRename(id, draft)
                                },
                            )
                            // Something else that can hold the focus: the page's
                            // own body is where a tap away lands.
                            Box(Modifier.size(24.dp).testTag("elsewhere").focusRequester(elsewhere).focusable())
                        }
                    }
                }
            }
        }
        compose.waitForIdle()
    }

    private fun startEditing(draft: String = "Studio Mac 2") {
        compose.onNodeWithText("Studio Mac").performClick()
        compose.waitForIdle()
        compose.onNodeWithTag(input).performTextReplacement(draft)
        compose.waitForIdle()
    }

    private fun tapAway() {
        compose.runOnUiThread { elsewhere.requestFocus() }
        compose.waitForIdle()
    }

    @Test
    fun `losing the focus saves the name, as the web's onBlur does`() {
        mount { _, _ -> RenameOutcome.Saved }
        startEditing()

        tapAway()

        assertEquals(listOf("Studio Mac 2"), sent)
        compose.onAllNodesWithTag(field).assertCountEquals(0)
        compose.onNodeWithText("Studio Mac").assertExists()
    }

    @Test
    fun `escape gives the name up and the editor's own blur does not save it`() {
        mount { _, _ -> RenameOutcome.Saved }
        startEditing()

        compose.onNodeWithTag(input).performKeyInput { pressKey(Key.Escape) }
        compose.waitForIdle()

        assertEquals(emptyList(), sent)
        compose.onAllNodesWithTag(field).assertCountEquals(0)
        compose.onNodeWithText("Studio Mac").assertExists()
    }

    @Test
    fun `back gives the name up and the editor's own blur does not save it`() {
        mount { _, _ -> RenameOutcome.Saved }
        startEditing()

        compose.runOnUiThread { compose.activity.onBackPressedDispatcher.onBackPressed() }
        compose.waitForIdle()

        assertEquals(emptyList(), sent)
        compose.onAllNodesWithTag(field).assertCountEquals(0)
        compose.onNodeWithText("Studio Mac").assertExists()
    }

    @Test
    fun `one save one request, however many ways it was asked for`() {
        val gate = CompletableDeferred<RenameOutcome>()
        mount { _, _ -> gate.await() }
        startEditing()

        // Enter: the field is disabled under `saving`, and disabling a focused
        // field forces a blur — the web's own note about `onBlur={save}`. The
        // guard turns that pair into one request.
        compose.onNodeWithTag(input).performImeAction()
        compose.waitForIdle()
        assertEquals(1, sent.size, "Enter and the blur it causes are one save")

        gate.complete(RenameOutcome.Saved)
        compose.waitForIdle()
        assertEquals(1, sent.size)
        compose.onAllNodesWithTag(field).assertCountEquals(0)
    }

    @Test
    fun `a refused save keeps the editor and says so`() {
        mount { _, _ -> RenameOutcome.Failed }
        startEditing()

        compose.onNodeWithTag(input).performImeAction()
        compose.waitForIdle()

        compose.onNodeWithTag(field).assertExists()
        compose.onNodeWithTag("machine-rename-error").assertExists()
        // What was typed is still there, ready for another try.
        compose.onNodeWithTag(input).assertExists()
        compose.onNodeWithText("Studio Mac 2").assertExists()
    }
}
