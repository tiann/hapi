package app.hapi.companion.feature.chat.blocks

import androidx.compose.material3.Surface
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.test.assertCountEquals
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onAllNodesWithTag
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import app.hapi.companion.ui.theme.HapiTheme
import app.hapi.protocol.chat.ChatToolCall
import app.hapi.protocol.chat.ToolCallBlock
import app.hapi.protocol.chat.ToolState
import app.hapi.protocol.wire.HapiJson
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import org.junit.Rule
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/**
 * The DSH `workflow` / `run_code` / `plugin_manager` and the goal tools'
 * dedicated views in the tool card (web `ToolCard/views/<name>.tsx`): the inline card's
 * body is the view, the inspector's is the view under "Input" then the Result
 * section.
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "en-rUS-w412dp-h915dp-xxhdpi")
class ToolViewsTest {
    @get:Rule val compose = createComposeRule()

    private fun tool(name: String, state: String = ToolState.COMPLETED, input: String? = null, result: String? = null) = ChatToolCall(
        id = "t-$name",
        name = name,
        state = state,
        input = input?.let { HapiJson.parseToJsonElement(it) },
        createdAt = 0,
        description = null,
        result = result?.let { HapiJson.parseToJsonElement(it) },
    )

    /** A JSON string as the wire sends tool results. */
    private fun text(value: String): String = kotlinx.serialization.json.JsonPrimitive(value).toString()

    /** The view's model is parsed off the main thread (as the card does): give it a moment, then drain the main looper. */
    private fun settle() {
        compose.waitForIdle()
        Thread.sleep(400)
        compose.waitForIdle()
    }

    /** What is on screen: one composition per test, swapped through this state. */
    private var showing by mutableStateOf<Showing?>(null)

    private sealed interface Showing {
        data class Body(val tool: ChatToolCall, val dialog: Boolean) : Showing
        data class Card(val block: ToolCallBlock) : Showing
    }

    @Volatile private var mounted = false

    private fun mount() {
        if (mounted) return
        mounted = true
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false, oled = false) {
                Surface {
                    when (val current = showing) {
                        is Showing.Body -> ToolCallBody(tool = current.tool, basePath = null, showSourceToggle = current.dialog)
                        is Showing.Card -> ToolCallBlockView(current.block, basePath = "/repo")
                        null -> Unit
                    }
                }
            }
        }
    }

    private fun body(tool: ChatToolCall, dialog: Boolean) {
        mount()
        showing = Showing.Body(tool, dialog)
        settle()
    }

    private fun card(block: ToolCallBlock) {
        mount()
        showing = Showing.Card(block)
        settle()
    }

    private val workflowInput = """{"meta":{"name":"repo-audit","description":"Audit every file","phases":[{"title":"Scan","detail":"find matching files"},{"title":"Verify","detail":null}]},"script":"phase('Scan')\nagent('look', { label: 'reader', phase: 'Scan' })"}"""
    private val workflowDone = text("workflow \"repo-audit\" completed (5 agents)\n\nReturn value:\n```json\n{\"files\": 12}\n```")

    @Test
    fun `the views are routed as the web routes them`() {
        assertEquals(ToolViewKind.WORKFLOW, toolViewKind(tool("functions.workflow")))
        assertEquals(ToolViewKind.RUN_CODE, toolViewKind(tool("run_code", input = """{"code":"return 1"}""")))
        assertEquals(ToolViewKind.PLUGIN_MANAGER, toolViewKind(tool("plugin_manager", input = """{"action":"list"}""")))
        assertEquals(ToolViewKind.GOAL, toolViewKind(tool("functions.get_goal", state = ToolState.RUNNING, input = """{"status":"active"}""")))
        // No preview for a goal call in error, nor one with neither a result nor a request in its input.
        assertNull(toolViewKind(tool("get_goal", state = ToolState.ERROR, result = text("""{"goal":null}"""))))
        assertNull(toolViewKind(tool("create_goal", input = """{"command":"ls"}""")))
        assertNull(toolViewKind(tool("Bash", input = """{"command":"ls"}""")))

        assertTrue(hasToolViewContent(tool("workflow", state = ToolState.RUNNING, input = workflowInput)))
        assertTrue(hasToolViewContent(tool("workflow", result = workflowDone)))
        assertTrue(hasToolViewContent(tool("run_code", input = """{"code":" return 1 "}""")))
        assertTrue(hasToolViewContent(tool("plugin_manager", input = """{"action":"install","target":"x"}""")))
        assertTrue(hasToolViewContent(tool("create_goal", state = ToolState.RUNNING, input = """{"objective":"Ship it"}""")))
        // Nothing either the input or the result says: no body at all, as the web views return null.
        assertFalse(hasToolViewContent(tool("workflow", state = ToolState.RUNNING, input = """{"command":"ls"}""")))
        assertFalse(hasToolViewContent(tool("run_code", input = """{"code":"   "}""")))
        assertFalse(hasToolViewContent(tool("plugin_manager", input = """{"other":1}""")))
    }

    @Test
    fun `a running workflow card is its plan - name, description, phases and agents, no detail`() {
        body(tool("workflow", state = ToolState.RUNNING, input = workflowInput), dialog = false)

        compose.onNodeWithTag("tool-workflow-view").assertExists()
        compose.onNodeWithTag("tool-workflow-name").assertExists()
        compose.onNodeWithText("repo-audit").assertExists()
        compose.onNodeWithTag("tool-workflow-description").assertExists()
        compose.onAllNodesWithTag("tool-workflow-phase").assertCountEquals(2)
        compose.onNodeWithText("Scan").assertExists()
        compose.onNodeWithText("Verify").assertExists()
        compose.onNodeWithTag("tool-workflow-agents").assertExists()
        compose.onNodeWithText("reader").assertExists()
        // The phase's detail and the script are the inspector's.
        compose.onNodeWithText("find matching files").assertDoesNotExist()
        compose.onNodeWithTag("tool-workflow-script").assertDoesNotExist()
        // The card's body is the view alone: no Input / Result labels.
        compose.onAllNodesWithText("Input").assertCountEquals(0)
        compose.onAllNodesWithText("Result").assertCountEquals(0)
        compose.onNodeWithTag("tool-workflow-result-completed").assertDoesNotExist()
    }

    @Test
    fun `a completed workflow card folds its outcome in`() {
        body(tool("workflow", input = workflowInput, result = workflowDone), dialog = false)

        compose.onNodeWithTag("tool-workflow-result-completed").assertExists()
        compose.onNodeWithText("5 agents").assertExists()
        compose.onNodeWithText("Return value").assertExists()
        compose.onNodeWithText("files", substring = true).assertDoesNotExist()
        compose.onNodeWithTag("tool-workflow-return-value").performClick()
        compose.onNodeWithText("files", substring = true).assertExists()
    }

    @Test
    fun `the inspector shows the workflow's detail and script under Input, and the failure under Result`() {
        body(
            tool(
                "workflow",
                input = """{"meta":{"name":"repo-audit","description":"Audit every file","phases":[{"title":"Scan","detail":"find matching files"}]},"script":"phase('Scan')"}""",
                // The outcome text itself says the run failed (the call's own state is "completed").
                result = text("Error: Misused hooks end the whole script"),
            ),
            dialog = true,
        )

        compose.onAllNodesWithText("Input").assertCountEquals(1)
        compose.onNodeWithTag("tool-workflow-view").assertExists()
        compose.onNodeWithText("find matching files").assertExists()
        // The script sits behind its fold.
        compose.onNodeWithTag("tool-workflow-script").assertExists()
        compose.onNodeWithText("phase('Scan')", substring = true).assertDoesNotExist()
        compose.onNodeWithTag("tool-workflow-script").performClick()
        compose.onNodeWithText("phase('Scan')", substring = true).assertExists()
        // The outcome is the Result section's, not the view's.
        compose.onAllNodesWithText("Result").assertCountEquals(1)
        compose.onNodeWithTag("tool-workflow-result-error").assertExists()
        compose.onNodeWithText("Misused hooks end the whole script").assertExists()
    }

    @Test
    fun `run_code folds its program and, once settled, its logs and result`() {
        body(tool("run_code", state = ToolState.RUNNING, input = """{"code":"const rows = await sdk.listMachines()\nreturn rows.length","description":"Count machines"}"""), dialog = false)
        compose.onNodeWithTag("tool-run-code-view").assertExists()
        compose.onNodeWithTag("tool-run-code-program").assertExists()
        compose.onNodeWithText("sdk.listMachines()", substring = true).assertDoesNotExist()
        compose.onNodeWithTag("tool-run-code-program").performClick()
        compose.onNodeWithText("sdk.listMachines()", substring = true).assertExists()
        compose.onNodeWithTag("tool-run-code-outcome").assertDoesNotExist()

        body(
            tool(
                "run_code",
                input = """{"code":"const rows = await sdk.listMachines()\nreturn rows.length"}""",
                result = text("""{"logs":["counted 3"],"result":{"count":3}}"""),
            ),
            dialog = false,
        )
        compose.onNodeWithTag("tool-run-code-outcome").assertExists()
        // Code blocks label themselves in capitals (web `uppercase`).
        compose.onNodeWithText("LOGS").assertExists()
        compose.onNodeWithText("RESULT").assertExists()
        compose.onNodeWithText("counted 3", substring = true).assertExists()
        compose.onNodeWithText("\"count\": 3", substring = true).assertExists()

        // The inspector defers the outcome to its Result section.
        body(
            tool(
                "run_code",
                input = """{"code":"return 1"}""",
                result = text("""{"logs":["counted 3"],"result":{"count":3}}"""),
            ),
            dialog = true,
        )
        compose.onAllNodesWithText("Input").assertCountEquals(1)
        compose.onNodeWithTag("tool-run-code-outcome").assertDoesNotExist()
        compose.onAllNodesWithText("Result").assertCountEquals(1)
        compose.onNodeWithText("counted 3", substring = true).assertExists()
    }

    @Test
    fun `plugin_manager shows the action's chips and what came of it`() {
        body(
            tool("plugin_manager", state = ToolState.RUNNING, input = """{"action":"install","target":"@hapi/plugin-x","enabled":true,"registry":"default"}"""),
            dialog = false,
        )
        compose.onNodeWithTag("tool-plugin-manager-view").assertExists()
        compose.onNodeWithTag("tool-plugin-action").assertExists()
        compose.onNodeWithText("install").assertExists()
        compose.onNodeWithText("@hapi/plugin-x").assertExists()
        compose.onNodeWithText("enabled").assertExists()
        compose.onNodeWithText("default").assertExists()
        compose.onNodeWithTag("tool-plugin-result-changed").assertDoesNotExist()

        body(
            tool(
                "plugin_manager",
                input = """{"action":"install","target":"@hapi/plugin-x"}""",
                result = text("""{"application":"restart-required","nextStep":"Tell the user to restart DSH to load the bundle."}"""),
            ),
            dialog = false,
        )
        compose.onNodeWithTag("tool-plugin-result-changed").assertExists()
        compose.onNodeWithText("restart-required").assertExists()
        compose.onNodeWithTag("tool-plugin-next-step").assertExists()
        compose.onNodeWithText("NEXT STEP").assertExists()
        compose.onNodeWithText("Tell the user to restart DSH to load the bundle.").assertExists()

        body(tool("plugin_manager", input = """{"action":"list"}""", result = text("""{"entries":[{}],"total":12,"nextOffset":6}""")), dialog = false)
        compose.onNodeWithTag("tool-plugin-result-listed").assertExists()
        compose.onNodeWithText("12 entries").assertExists()
        compose.onNodeWithText("next: 6").assertExists()

        body(tool("plugin_manager", input = """{"action":"list"}""", result = text("plugin manager refused: unknown action")), dialog = false)
        compose.onNodeWithTag("tool-plugin-result-text").assertExists()
        compose.onNodeWithText("plugin manager refused: unknown action").assertExists()
    }

    private val goal = """{"threadId":"thread-1","objective":"Compare the options and validate the chosen approach.","status":"active","tokenBudget":1000,"tokensUsed":250,"timeUsedSeconds":65,"createdAt":1704067200,"updatedAt":1704067200}"""

    @Test
    fun `a goal call's card is the goal summary - status, objective, tokens and the budget bar`() {
        body(tool("functions.get_goal", result = text("""{"goal":$goal}""")), dialog = false)

        compose.onNodeWithTag("tool-goal-view").assertExists()
        compose.onNodeWithTag("tool-goal-status").assertExists()
        compose.onNodeWithText("Active").assertExists()
        compose.onNodeWithText("Compare the options and validate the chosen approach.").assertExists()
        compose.onNodeWithText("250 / 1,000 tokens").assertExists()
        compose.onNodeWithTag("tool-goal-budget-bar").assertExists()
        // Thread, dates and the raw answer are the inspector's.
        compose.onNodeWithText("Thread").assertDoesNotExist()
        compose.onNodeWithText("Raw JSON").assertDoesNotExist()
        compose.onAllNodesWithText("Result").assertCountEquals(0)
    }

    @Test
    fun `the inspector's goal view has the thread and the dates and the raw answer behind a fold`() {
        body(tool("functions.get_goal", result = text("""{"goal":$goal}""")), dialog = true)

        // On the dialog surface the goal view itself has the thread and the dates (web `renderMetadata`).
        compose.onAllNodesWithText("Input").assertCountEquals(1)
        compose.onAllNodesWithText("Thread").assertCountEquals(2)
        compose.onAllNodesWithText("thread-1").assertCountEquals(2)
        compose.onAllNodesWithText("Created").assertCountEquals(2)
        compose.onAllNodesWithText("Updated").assertCountEquals(2)
        // The Result section is the goal view again; each has the raw answer behind its fold.
        compose.onAllNodesWithText("Result").assertCountEquals(1)
        compose.onAllNodesWithText("Raw JSON").assertCountEquals(2)
        compose.onAllNodesWithText("\"objective\"", substring = true).assertCountEquals(0)
        compose.onAllNodesWithTag("tool-goal-raw")[0].performClick()
        compose.onAllNodesWithText("\"objective\"", substring = true).assertCountEquals(1)
    }

    @Test
    fun `a pending goal call shows what it asks for`() {
        body(tool("create_goal", state = ToolState.RUNNING, input = """{"objective":"Ship it"}"""), dialog = false)
        compose.onNodeWithTag("tool-goal-request").assertExists()
        compose.onNodeWithText("Requested goal").assertExists()
        compose.onNodeWithText("Ship it").assertExists()

        body(tool("update_goal", state = ToolState.RUNNING, input = """{"status":"paused"}"""), dialog = false)
        compose.onNodeWithText("Requested status").assertExists()
        compose.onNodeWithText("Paused").assertExists()

        body(tool("get_goal", result = text("""{"goal":null}""")), dialog = false)
        compose.onNodeWithText("No goal set").assertExists()

        body(tool("get_goal", result = text("""{"goal":{"objective":"Ship it","status":"complete","tokenBudget":null,"tokensUsed":10}}""")), dialog = false)
        compose.onNodeWithText("Complete").assertExists()
        compose.onNodeWithText("10 tokens").assertExists()
        compose.onNodeWithText("No limit").assertExists()
    }

    @Test
    fun `the card itself carries the view, and keeps the plain card where there is none`() {
        val workflow = tool("workflow", state = ToolState.RUNNING, input = workflowInput)
        card(ToolCallBlock(id = workflow.id, localId = null, createdAt = 0, invokedAt = null, tool = workflow, children = emptyList(), meta = null))
        compose.onNodeWithTag("tool-workflow-view").assertExists()

        val failed = tool("get_goal", state = ToolState.ERROR, result = text("""{"goal":$goal}"""))
        card(ToolCallBlock(id = failed.id, localId = null, createdAt = 0, invokedAt = null, tool = failed, children = emptyList(), meta = null))
        compose.onNodeWithTag("tool-goal-view").assertDoesNotExist()
    }
}
