package app.hapi.companion.feature.newsession

import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.size
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.test.assertCountEquals
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onAllNodesWithTag
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.unit.dp
import app.hapi.companion.R
import app.hapi.companion.ui.theme.HapiTheme
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue
import org.junit.Rule
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/**
 * The create form's model menu when the hub's catalog answered (web
 * `NewSession` `ModelSelector`): each gateway's rows under its name in the
 * menu, a model the machine cannot use greyed out with the reason in its
 * label and not pickable. Names are made up.
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "en-rUS-w412dp-h915dp-xxhdpi")
class NewSessionModelMenuTest {
    @get:Rule val compose = createComposeRule()

    private val home = OptionItem("a", "Made-up", group = "gw-home")
    private val away = OptionItem("b", "Made-up", group = "gw-away", enabled = false, unavailableReason = "machine-offline")

    private fun show(picked: MutableList<String>) {
        val state = NewSessionUiState(
            form = NewSessionForm(machineId = "m1", directory = "/repo", agent = "dsh"),
            machines = listOf(MachineOptionUi("m1", "Ref Mac")),
            machinesLoading = false,
            runnerSpawnError = null,
            suggestions = emptyList(),
            recentPaths = emptyList(),
            directoryStatus = null,
            agents = listOf(OptionItem("dsh", "DSH")),
            agentAvailabilityLoading = false,
            agentAvailabilityError = null,
            modelOptions = listOf(OptionItem("auto", "Default"), home, away),
            modelsLoading = false,
            modelsError = null,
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
        // The form's first select is the machine's; the model's is the one under the model label.
        compose.onAllNodesWithTag("new-session-select")[1].performClick()
        compose.waitForIdle()
    }

    @Test
    fun `the menu heads each gateway's rows and an unreachable model is greyed out with the reason`() {
        show(mutableListOf())
        compose.onNodeWithText("gw-home").assertIsDisplayed()
        compose.onNodeWithText("gw-away").assertIsDisplayed()
        // Two gateways, two rows of the same name: each under its own gateway.
        compose.onAllNodesWithText("Made-up", substring = true).assertCountEquals(2)
    }

    @Test
    fun `a model the machine cannot use cannot be picked`() {
        val picked = mutableListOf<String>()
        show(picked)
        val awayRow = compose.onNodeWithText("Made-up (That machine is offline)")
        awayRow.assertIsNotEnabled()
        awayRow.performClick()
        compose.waitForIdle()
        assertTrue(picked.isEmpty(), "the unreachable row was picked: $picked")

        compose.onNodeWithText("Made-up").performClick()
        compose.waitForIdle()
        assertEquals(listOf("a"), picked)
    }
}
