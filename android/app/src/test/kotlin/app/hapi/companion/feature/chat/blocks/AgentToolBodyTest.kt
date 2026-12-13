package app.hapi.companion.feature.chat.blocks

import androidx.compose.material3.Surface
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.test.assertCountEquals
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onAllNodesWithTag
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import app.hapi.companion.ui.theme.HapiTheme
import app.hapi.protocol.chat.ChatToolCall
import app.hapi.protocol.chat.ToolState
import app.hapi.protocol.wire.HapiJson
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import org.junit.Rule
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/**
 * The agent family's card body (web `ToolCard/views/_all.tsx` `CodexAgentView`
 * over `components/ToolCard/codexAgents.ts`): every one of the ten names takes
 * the dedicated branch — the whole prompt as text, the call's key fields as
 * chips, the result as the web's one-line outcome — and "Source" still folds
 * the raw input and result away underneath.
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "en-rUS-w412dp-h915dp-xxhdpi")
class AgentToolBodyTest {
    @get:Rule val compose = createComposeRule()

    private val agentNames = listOf(
        "CodexAgent",
        "spawn_agent",
        "send_input",
        "send_message",
        "resume_agent",
        "followup_task",
        "wait_agent",
        "close_agent",
        "interrupt_agent",
        "list_agents",
    )

    private fun json(raw: String): JsonElement = HapiJson.parseToJsonElement(raw)

    /** A JSON string as the wire sends tool results. */
    private fun text(value: String): JsonElement = JsonPrimitive(value)

    private fun tool(name: String, state: String = ToolState.COMPLETED, input: String? = null, result: JsonElement? = null) =
        ChatToolCall(
            id = "t-$name",
            name = name,
            state = state,
            input = input?.let(::json),
            createdAt = 0,
            description = null,
            result = result,
        )

    /** The input/result parsers run off the main thread; drain both, then the main looper. */
    private fun settle() {
        compose.waitForIdle()
        Thread.sleep(300)
        compose.waitForIdle()
    }

    private var showing by mutableStateOf<ChatToolCall?>(null)
    @Volatile private var mounted = false

    private fun body(tool: ChatToolCall) {
        if (!mounted) {
            mounted = true
            compose.setContent {
                HapiTheme(darkTheme = false, dynamicColor = false, oled = false) {
                    Surface {
                        val current = showing
                        if (current != null) {
                            ToolCallBody(tool = current, basePath = null, showSourceToggle = true)
                        }
                    }
                }
            }
        }
        showing = tool
        settle()
    }

    // ------------------------------------------------------------- routing --

    @Test
    fun `the ten agent names are the dedicated branch`() {
        for (name in agentNames) assertTrue(isCodexAgentTool(name), name)
        // `functions.`-prefixed hub names resolve onto the same branch.
        assertTrue(isCodexAgentTool("functions.spawn_agent"))
        // The neighbours that keep their own views are not agent tools.
        assertFalse(isCodexAgentTool("SendMessage"))
        assertFalse(isCodexAgentTool("Task"))
        assertFalse(isCodexAgentTool("Bash"))
    }

    @Test
    fun `every agent tool draws the whole prompt and never the raw json`() {
        val prompt = "Audit every source file.\n\nSecond paragraph stays whole — the prompt is never summarized here."
        val input = JsonObject(
            mapOf("prompt" to JsonPrimitive(prompt), "agentId" to JsonPrimitive("a-1")),
        ).toString()
        for (name in agentNames) {
            body(tool(name, input = input))
            compose.onNodeWithText("Prompt").assertExists()
            // The full text, both lines of it.
            compose.onNodeWithText("Second paragraph stays whole", substring = true).assertExists()
            // The generic JSON body is what the branch replaced.
            compose.onNodeWithText("\"prompt\"", substring = true).assertDoesNotExist()
        }
    }

    @Test
    fun `the prompt comes from a list-shaped items input too`() {
        assertEquals("first\n\nsecond", codexAgentPrompt(json("""{"items":[{"text":" first "},{"text":"second"}]}""")))
        assertEquals("direct", codexAgentPrompt(json("""{"message":"direct"}""")))
        assertNull(codexAgentPrompt(json("""{"items":[]}""")))
        assertNull(codexAgentPrompt(null))
    }

    // --------------------------------------------------------------- chips --

    @Test
    fun `chips are the fields each tool carries, in the web's order`() {
        val spawn = json(
            """{"agentId":"a-1","agent_type":"explorer","model":"gpt-5.1","reasoning_effort":"high",""" +
                """"fork_context":true,"timeout_ms":1500,"path_prefix":"web/","summary":"Audit the repo"}""",
        )
        assertEquals(
            listOf(
                "Agent" to "a-1",
                "Work" to "Audit the repo",
                "Type" to "explorer",
                "Model" to "gpt-5.1",
                "Reasoning" to "high",
                "Fork context" to "true",
                "Timeout" to "1500 ms",
                "Path prefix" to "web/",
            ),
            codexAgentFieldRows("spawn_agent", spawn),
        )
        // The same input read by the capitalized twin.
        assertEquals(codexAgentFieldRows("spawn_agent", spawn), codexAgentFieldRows("CodexAgent", spawn))

        assertEquals(listOf("Target" to "a-1"), codexAgentFieldRows("send_message", json("""{"target":"a-1"}""")))
        assertEquals(listOf("Target" to "a-1"), codexAgentFieldRows("send_input", json("""{"id":"a-1"}""")))
        assertEquals(
            listOf("Targets" to "a-1, a-2"),
            codexAgentFieldRows("wait_agent", json("""{"targets":["a-1","a-2"]}""")),
        )
        // A resume names the agent it brings back; its target and agent id are one chip.
        assertEquals(listOf("Agent" to "a-1"), codexAgentFieldRows("resume_agent", json("""{"id":"a-1"}""")))
        assertEquals(listOf("Agent" to "a-1"), codexAgentFieldRows("close_agent", json("""{"agent_id":"a-1"}""")))
        // A target and an id naming the same agent is still one chip.
        assertEquals(
            listOf("Agent" to "a-1"),
            codexAgentFieldRows("close_agent", json("""{"agent_id":"a-1","target":"a-1"}""")),
        )
        // list_agents carries no fields of its own.
        assertEquals(emptyList(), codexAgentFieldRows("list_agents", json("""{"filter":"running"}""")))
        // A status is the activity line, normalized while the agent still runs.
        assertEquals(
            listOf("Agent" to "a-1", "Status" to "Tool finished"),
            codexAgentFieldRows("interrupt_agent", json("""{"agentId":"a-1","activity":"Tool completed","status":"running"}""")),
        )
    }

    @Test
    fun `the chips render beside the prompt`() {
        body(
            tool(
                "spawn_agent",
                input = """{"prompt":"Audit the repo","agentId":"a-1","model":"gpt-5.1"}""",
            ),
        )
        compose.onAllNodesWithTag("tool-agent-field").assertCountEquals(2)
        compose.onNodeWithText("Agent:").assertExists()
        compose.onNodeWithText("a-1").assertExists()
        compose.onNodeWithText("Model:").assertExists()
        compose.onNodeWithText("gpt-5.1").assertExists()
    }

    // -------------------------------------------------------------- result --

    @Test
    fun `the result summary is the web's line per tool`() {
        assertEquals(
            "Launched Ada (audit)",
            codexAgentResultSummary(
                "spawn_agent",
                text("""{"agent_id":"a-1","nickname":"Ada","task_name":"audit"}"""),
            ),
        )
        // An object result reads the same as the string one.
        assertEquals(
            "Launched a-1",
            codexAgentResultSummary("spawn_agent", json("""{"agent_id":"a-1"}""")),
        )
        assertEquals(
            "1 completed, 1 non-completed, timed out",
            codexAgentResultSummary(
                "wait_agent",
                json("""{"status":{"a":{"completed":true},"b":"running"},"timed_out":true}"""),
            ),
        )
        assertEquals(
            "Timed out",
            codexAgentResultSummary("wait_agent", json("""{"status":{},"timed_out":true}""")),
        )
        assertEquals("Closed (completed)", codexAgentResultSummary("close_agent", json("""{"previous_status":"completed"}""")))
        assertEquals(
            "Interrupted (canceled)",
            codexAgentResultSummary("interrupt_agent", json("""{"previousStatus":"cancelled"}""")),
        )
        assertEquals(
            "2 live, 1 running",
            codexAgentResultSummary(
                "list_agents",
                json("""{"agents":[{"agent_name":"a","agent_status":"running"},{"agent_name":"b","agent_status":"completed"}]}"""),
            ),
        )
        assertEquals("No live agents", codexAgentResultSummary("list_agents", json("""{"agents":[]}""")))
        // send_input has no outcome line of its own, as on the web.
        assertNull(codexAgentResultSummary("send_input", text("""{"agent_id":"a-1"}""")))
    }

    @Test
    fun `the summary replaces the raw result in the card`() {
        val result = text("""{"agent_id":"a-1","nickname":"Ada","task_name":"audit"}""")
        body(tool("spawn_agent", input = """{"prompt":"Audit the repo"}""", result = result))
        compose.onNodeWithTag("tool-agent-result").assertExists()
        compose.onNodeWithText("Launched Ada (audit)").assertExists()
        // The raw payload is not dumped into the result section any more.
        compose.onNodeWithText("\"agent_id\"", substring = true).assertDoesNotExist()
    }

    // -------------------------------------------------------------- source --

    @Test
    fun `Source still folds the raw input and result away`() {
        val result = text("""{"agent_id":"a-1"}""")
        body(tool("spawn_agent", input = """{"prompt":"Audit the repo","agentId":"a-1"}""", result = result))
        compose.onNodeWithText("agentId", substring = true).assertDoesNotExist()
        compose.onNodeWithText("Source").performClick()
        settle()
        // The recorded input and result are the raw JSON, verbatim.
        compose.onNodeWithText("agentId", substring = true).assertExists()
        compose.onNodeWithText("agent_id", substring = true).assertExists()
    }
}
