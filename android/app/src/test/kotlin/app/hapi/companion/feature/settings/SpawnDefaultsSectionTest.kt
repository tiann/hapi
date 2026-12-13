package app.hapi.companion.feature.settings

import androidx.activity.ComponentActivity
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.unit.dp
import androidx.compose.material3.Surface
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.test.assert
import androidx.compose.ui.test.assertCountEquals
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.assertIsNotSelected
import androidx.compose.ui.test.assertIsSelected
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performImeAction
import androidx.compose.ui.test.performTextReplacement
import app.hapi.companion.ui.theme.HapiTheme
import app.hapi.protocol.wire.PeerSpawnDefaults
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue
import org.junit.Rule
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/**
 * The "agents" block of the General page (web `routes/settings/general.tsx`): the hub's spawn defaults — what it shows for
 * the defaults the hub gave, and what a change hands on: the three together, the model only once it is done with.
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "w412dp-h915dp-xxhdpi")
class SpawnDefaultsSectionTest {
    @get:Rule val compose = createAndroidComposeRule<ComponentActivity>()

    private val changes = mutableListOf<PeerSpawnDefaults>()
    private val claude = PeerSpawnDefaults(agent = "claude", permissionMode = "yolo", models = mapOf("claude" to "sonnet"))

    private fun mount(defaults: PeerSpawnDefaults = claude) {
        compose.setContent {
            HapiTheme {
                Surface {
                    Box(Modifier.fillMaxWidth()) {
                        SpawnDefaultsSection(defaults, onChange = { changes += it })
                        // Somewhere else for the focus to go, as it does when the person taps past the model's field.
                        BasicTextField(value = "", onValueChange = {}, modifier = Modifier.width(40.dp).testTag("elsewhere"))
                    }
                }
            }
        }
        compose.waitForIdle()
    }

    private fun count(word: String) = compose.onAllNodesWithText(word).fetchSemanticsNodes().size

    /** The keyboard's own done on the model's field. */
    private fun imeDone() = compose.onNodeWithTag("spawn-model").performImeAction()

    @Test
    fun `it shows the hub's defaults - the agent chosen, its own permission modes with the hub's chosen, that agent's model`() {
        mount()
        compose.onNodeWithText("claude").assertIsSelected()
        // The hub's stock mode is `yolo`, which Claude's own list does not have (its automatic one is `bypassPermissions`,
        // named Yolo): nothing is selected, as on the web — the hub maps the word when it spawns.
        compose.onNodeWithText("Yolo").assertIsNotSelected()
        compose.onNodeWithText("Default").assertIsNotSelected()
        // Claude's five modes (`CLAUDE_PERMISSION_MODES`), none of Codex's or Cursor's.
        for (mode in listOf("Default", "Accept Edits", "Auto", "Yolo", "Plan Mode")) compose.onNodeWithText(mode)
        assertEquals(0, count("Read Only"))
        assertEquals(0, count("Ask Mode"))
        compose.onNodeWithTag("spawn-model").assert(hasText("sonnet"))
        assertTrue(changes.isEmpty())
    }

    @Test
    fun `the agents are the creatable flavours, each named by its id, and none that is not creatable`() {
        mount()
        val ids = listOf("agy", "berry", "claude", "codex", "dsh", "copilot", "cursor", "grok", "hermes", "kimi", "opencode", "pi", "zcode")
        for (id in ids) assertEquals(1, count(id), id)
        assertEquals(0, count("gemini"))
    }

    @Test
    fun `picking an agent hands the three on together, the permission mode as it was`() {
        mount()
        compose.onNodeWithText("codex").performClick()
        assertEquals(listOf(PeerSpawnDefaults(agent = "codex", permissionMode = "yolo", models = mapOf("claude" to "sonnet"))), changes)
    }

    @Test
    fun `picking a permission mode hands it on with the agent and the models as they were`() {
        mount()
        compose.onNodeWithText("Plan Mode").performClick()
        assertEquals(listOf(PeerSpawnDefaults(agent = "claude", permissionMode = "plan", models = mapOf("claude" to "sonnet"))), changes)
    }

    @Test
    fun `an agent is shown its own modes - Codex four`() {
        mount(PeerSpawnDefaults(agent = "codex", permissionMode = "yolo", models = mapOf("codex" to "o3")))
        for (mode in listOf("Default", "Read Only", "Auto", "Yolo")) compose.onNodeWithText(mode)
        assertEquals(0, count("Plan Mode"))
        compose.onNodeWithText("Yolo").assertIsSelected()
        compose.onNodeWithTag("spawn-model").assert(hasText("o3"))
    }

    @Test
    fun `an agent with no permission modes - Pi - shows none, and the word the hub kept is not one`() {
        mount(PeerSpawnDefaults(agent = "pi", permissionMode = "default", models = mapOf("pi" to "qwerty")))
        compose.onAllNodesWithText("Default").assertCountEquals(0)
        compose.onAllNodesWithText("default").assertCountEquals(0)
        compose.onNodeWithTag("spawn-model").assert(hasText("qwerty"))
    }

    @Test
    fun `the model is handed on once the keyboard is done with it, trimmed, for the chosen agent alone`() {
        mount()
        compose.onNodeWithTag("spawn-model").performClick().performTextReplacement("  opus  ")
        imeDone()
        assertEquals(listOf(PeerSpawnDefaults(agent = "claude", permissionMode = "yolo", models = mapOf("claude" to "opus"))), changes)
    }

    @Test
    fun `the model is handed on when the field loses focus`() {
        mount()
        compose.onNodeWithTag("spawn-model").performClick().performTextReplacement("haiku")
        compose.onNodeWithTag("elsewhere").performClick()
        assertEquals(listOf(PeerSpawnDefaults(agent = "claude", permissionMode = "yolo", models = mapOf("claude" to "haiku"))), changes)
    }

    @Test
    fun `a model that is what was stored is not handed on again, and an empty one clears`() {
        mount()
        compose.onNodeWithTag("spawn-model").performClick().performTextReplacement("sonnet")
        imeDone()
        assertTrue(changes.isEmpty())
        compose.onNodeWithTag("spawn-model").performTextReplacement("")
        imeDone()
        assertEquals(listOf(PeerSpawnDefaults(agent = "claude", permissionMode = "yolo", models = mapOf("claude" to ""))), changes)
    }

    @Test
    fun `leaving the page with a model typed hands it on`() {
        val shown = mutableStateOf(true)
        compose.setContent {
            HapiTheme {
                Surface { if (shown.value) SpawnDefaultsSection(claude, onChange = { changes += it }) }
            }
        }
        compose.waitForIdle()
        compose.onNodeWithTag("spawn-model").performClick().performTextReplacement("opus")
        assertTrue(changes.isEmpty())
        compose.runOnIdle { shown.value = false }
        compose.waitForIdle()
        assertEquals(listOf(PeerSpawnDefaults(agent = "claude", permissionMode = "yolo", models = mapOf("claude" to "opus"))), changes)
    }

    @Test
    fun `leaving the page with the model as it was stored hands nothing on`() {
        val shown = mutableStateOf(true)
        compose.setContent {
            HapiTheme {
                Surface { if (shown.value) SpawnDefaultsSection(claude, onChange = { changes += it }) }
            }
        }
        compose.waitForIdle()
        compose.runOnIdle { shown.value = false }
        compose.waitForIdle()
        assertTrue(changes.isEmpty())
    }
}
