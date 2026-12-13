package app.hapi.companion.feature.newsession

import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.size
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.test.assertCountEquals
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.unit.dp
import app.hapi.companion.R
import app.hapi.companion.ui.theme.HapiTheme
import kotlin.test.Test
import org.junit.Rule
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/**
 * The create form when the chosen model cannot be used on this machine now
 * (web `chosenModelOutOfReach`): under the model's select, in the page's
 * words, why — the reason the greyed row carries — and that another model is
 * to be picked. The names are made up.
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "en-rUS-w412dp-h915dp-xxhdpi")
class NewSessionModelOutOfReachTest {
    @get:Rule val compose = createComposeRule()

    private fun show(outOfReach: String?) {
        val state = NewSessionUiState(
            form = NewSessionForm(machineId = "m1", directory = "/repo", agent = "dsh", model = """["hapi-bbbbbbbb","made-up-small"]"""),
            machines = listOf(MachineOptionUi("m1", "Ref Mac")),
            machinesLoading = false,
            runnerSpawnError = null,
            suggestions = emptyList(),
            recentPaths = emptyList(),
            directoryStatus = null,
            agents = listOf(OptionItem("dsh", "DSH")),
            agentAvailabilityLoading = false,
            agentAvailabilityError = null,
            modelOptions = listOf(
                OptionItem("auto", "Default"),
                OptionItem("""["hapi-bbbbbbbb","made-up-small"]""", "Made-up Small", enabled = false, unavailableReason = "machine-offline"),
            ),
            modelsLoading = false,
            modelsError = null,
            modelOutOfReach = outOfReach,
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
            canCreate = outOfReach == null,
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
                            onModelSelected = {},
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
    }

    @Test
    fun `a chosen model the machine cannot use now is said under the select, with the reason`() {
        show(outOfReach = "machine-offline")
        compose.onNodeWithText(
            "The chosen model cannot be used right now (That machine is offline). Pick another model.",
        ).assertIsDisplayed()
    }

    @Test
    fun `a chosen model the machine can use says nothing of the kind`() {
        show(outOfReach = null)
        compose.onAllNodesWithText("cannot be used right now", substring = true).assertCountEquals(0)
    }
}
