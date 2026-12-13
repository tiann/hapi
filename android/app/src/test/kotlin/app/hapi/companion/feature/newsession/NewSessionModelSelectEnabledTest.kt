package app.hapi.companion.feature.newsession

import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.size
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsEnabled
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onAllNodesWithTag
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.onLast
import androidx.compose.ui.test.performClick
import androidx.compose.ui.unit.dp
import app.hapi.companion.R
import app.hapi.companion.ui.theme.HapiTheme
import kotlin.test.Test
import kotlin.test.assertEquals
import org.junit.Rule
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/**
 * The create form's model select when the machine's model list could not be
 * read (web `NewSession`: the dsh and Claude selects are not disabled by a
 * failed list — the page says so under them and the pick can still be
 * changed, back to Default included; the other agents' selects are). Found by
 * the third independent review (R3-clients-3): with the select disabled, the
 * row the form keeps for a remembered model could not be left, and the hub's
 * "pick a model of this machine's own" could not be followed. The names are
 * made up.
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "en-rUS-w412dp-h915dp-xxhdpi")
class NewSessionModelSelectEnabledTest {
    @get:Rule val compose = createComposeRule()

    private val remembered = """["hapi-cccccccc","made-up-gone"]"""

    private fun show(agent: String, model: String, options: List<OptionItem>, modelsError: String?): MutableList<String> {
        val picked = mutableListOf<String>()
        val state = NewSessionUiState(
            form = NewSessionForm(machineId = "m1", directory = "/repo", agent = agent, model = model),
            machines = listOf(MachineOptionUi("m1", "Ref Mac")),
            machinesLoading = false,
            runnerSpawnError = null,
            suggestions = emptyList(),
            recentPaths = emptyList(),
            directoryStatus = null,
            agents = listOf(OptionItem(agent, "Agent")),
            agentAvailabilityLoading = false,
            agentAvailabilityError = null,
            modelOptions = options,
            modelsLoading = false,
            modelsError = modelsError,
            effortOptions = null,
            reasoningEffortOptions = null,
            permission = PermissionUi.NativeSelect(listOf(OptionItem("yolo", "Yolo"))),
            grokAutoUnavailable = false,
            showCollaborationMode = false,
            collaborationModeOptions = emptyList(),
            showFastMode = false,
            showCopilotAgentMode = false,
            copilotAgentModeOptions = emptyList(),
            worktreeNameError = null,
            isSpawning = false,
            spawnError = null,
            canCreate = true,
            confirmCreateDirectory = false,
        )
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false, oled = false) {
                Box(Modifier.size(412.dp, 915.dp)) {
                    NewSessionPage(title = stringResource(R.string.new_session_title), onBack = {}) {
                        NewSessionContent(
                            state = state,
                            onMachineSelected = {},
                            onDirectoryChange = {},
                            onSuggestionPicked = {},
                            onRecentPathPicked = {},
                            onSessionTypeChange = {},
                            onWorktreeNameChange = {},
                            onAgentSelected = {},
                            onModelSelected = { picked += it },
                            onEffortSelected = {},
                            onReasoningEffortSelected = {},
                            onPermissionModeSelected = {},
                            onYoloToggle = {},
                            onCollaborationModeSelected = {},
                            onCopilotAgentModeSelected = {},
                            onServiceTierSelected = {},
                            onCreate = {},
                        )
                    }
                }
            }
        }
        compose.waitForIdle()
        return picked
    }

    @Test
    fun `a dsh list that could not be read leaves the model select usable, and the pick can go back to Default`() {
        val error = "Failed to load models: Not connected"
        val picked = show(
            agent = "dsh",
            model = remembered,
            options = listOf(OptionItem("auto", "Default"), OptionItem(remembered, "made-up-gone")),
            modelsError = error,
        )
        // The page still says the list could not be read.
        compose.onNodeWithText(error, substring = true).assertIsDisplayed()
        // The form's second select is the machine's; the model's is the one under the model label.
        val select = compose.onAllNodesWithTag("new-session-select", useUnmergedTree = true)[1]
        select.assertIsEnabled()
        select.performClick()
        compose.waitForIdle()
        compose.onAllNodesWithText("Default").onLast().performClick()
        compose.waitForIdle()
        assertEquals(listOf("auto"), picked)
    }

    @Test
    fun `a Claude list that could not be read leaves the model select usable too`() {
        val picked = show(
            agent = "claude",
            model = "opus",
            options = NewSessionCatalogs.CLAUDE_MODELS,
            modelsError = "Failed to load models: Not connected",
        )
        val select = compose.onAllNodesWithTag("new-session-select", useUnmergedTree = true)[1]
        select.assertIsEnabled()
        select.performClick()
        compose.waitForIdle()
        compose.onAllNodesWithText("Sonnet").onLast().performClick()
        compose.waitForIdle()
        assertEquals(listOf("sonnet"), picked)
    }

    @Test
    fun `another agent's list that could not be read keeps its model select disabled, as on the web`() {
        show(
            agent = "grok",
            model = "auto",
            options = listOf(OptionItem("auto", "Default")),
            modelsError = "Failed to load models: Not connected",
        )
        compose.onAllNodesWithTag("new-session-select", useUnmergedTree = true)[1].assertIsNotEnabled()
    }
}
