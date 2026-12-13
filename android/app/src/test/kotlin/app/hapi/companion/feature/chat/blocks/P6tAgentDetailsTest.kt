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
import app.hapi.companion.ui.theme.HapiTheme
import app.hapi.protocol.chat.ChatToolCall
import app.hapi.protocol.chat.ToolState
import app.hapi.protocol.wire.HapiJson
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonPrimitive
import org.junit.Rule
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/**
 * P6t C and D — what a subagent's details page is made of.
 *
 * C: `Task`/`Agent` (the SDK's own subagent call, and its `<name>:<type>`
 * flavors) draws its `input.prompt` as the Markdown document it is, its other
 * fields as chips, and never the raw JSON it used to fall back to; Codex's
 * agent family reads its prompt the same way.
 *
 * D: a `wait_agent` / `list_agents` result lists every agent it answered for as
 * a card — its id, its state and the last words of it — and an agent's long
 * account is paged rather than cut.
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "en-rUS-w412dp-h915dp-xxhdpi")
class P6tAgentDetailsTest {
    @get:Rule val compose = createComposeRule()

    private fun json(raw: String): JsonElement = HapiJson.parseToJsonElement(raw)

    private fun tool(name: String, input: String? = null, result: JsonElement? = null) = ChatToolCall(
        id = "t-$name",
        name = name,
        state = ToolState.COMPLETED,
        input = input?.let(::json),
        createdAt = 0,
        description = null,
        result = result,
    )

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

    // ------------------------------------------------------ C: the prompt --

    @Test
    fun `a Task prompt is the body, its fields are chips, and the JSON is gone`() {
        body(
            tool(
                "Task",
                input = """{"description":"Audit every file","prompt":"# Repo sweep\n\nRead **every** file.","subagent_type":"Explore","run_in_background":true}""",
            ),
        )
        compose.onNodeWithText("Prompt").assertExists()
        // Markdown, not a code block: the heading is a heading, not `# Audit`.
        compose.onNodeWithText("Repo sweep").assertExists()
        compose.onNodeWithText("# Audit", substring = true).assertDoesNotExist()
        // The rest of the call is chips (Work is the description, Type the agent type).
        compose.onNodeWithText("Work:").assertExists()
        compose.onNodeWithText("Type:").assertExists()
        compose.onNodeWithText("Explore").assertExists()
        compose.onNodeWithText("Background:").assertExists()
        // Nothing dumps the recorded input any more.
        compose.onNodeWithText("\"subagent_type\"", substring = true).assertDoesNotExist()
        compose.onNodeWithText("subagent_type", substring = true).assertDoesNotExist()
    }

    @Test
    fun `Agent and its type-flavored names take the same body as Task`() {
        for (name in listOf("Agent", "Agent:Explore", "Task:Plan")) {
            body(tool(name, input = """{"prompt":"Do the thing","subagent_type":"Explore"}"""))
            compose.onNodeWithText("Prompt").assertExists()
            compose.onNodeWithText("Do the thing").assertExists()
            compose.onNodeWithText("Type:").assertExists()
            compose.onNodeWithText("\"prompt\"", substring = true).assertDoesNotExist()
        }
    }

    @Test
    fun `the codex agent family reads its prompt as Markdown too`() {
        body(
            tool(
                "spawn_agent",
                input = """{"prompt":"## Plan\n\nShip **the** change.","agentId":"a-1"}""",
            ),
        )
        compose.onNodeWithText("Prompt").assertExists()
        compose.onNodeWithText("Plan").assertExists()
        compose.onNodeWithText("## Plan", substring = true).assertDoesNotExist()
        // The chips are still there, beside the prompt.
        compose.onNodeWithText("Agent:").assertExists()
        compose.onNodeWithText("a-1").assertExists()
    }

    // ------------------------------------------------- D: one card per agent --

    @Test
    fun `wait_agent and list_agents name their agents, and no other tool does`() {
        val waiting = json(
            """{"status":{"a-1":"running","a-2":{"completed":true},"a-3":{"failed":"boom"}},"timed_out":false}""",
        )
        assertEquals(
            listOf(
                AgentStatusCard("a-1", "running", null),
                AgentStatusCard("a-2", "completed", null),
                AgentStatusCard("a-3", "failed", "boom"),
            ),
            codexAgentCards("wait_agent", waiting),
        )

        val listed = json(
            """{"agents":[{"agent_name":"a","agent_status":"running"},{"agent_id":"b","agent_status":{"status":"completed","message":"all done"}}]}""",
        )
        assertEquals(
            listOf(
                AgentStatusCard("a", "running", null),
                AgentStatusCard("b", "completed", "all done"),
            ),
            codexAgentCards("list_agents", listed),
        )

        // A payload neither shape names nobody, and no other agent tool has cards.
        assertEquals(emptyList(), codexAgentCards("wait_agent", json("""{"status":{},"timed_out":true}""")))
        assertEquals(emptyList(), codexAgentCards("list_agents", json("""{"agents":[]}""")))
        assertEquals(emptyList(), codexAgentCards("spawn_agent", json("""{"agent_id":"a-1"}""")))
    }

    @Test
    fun `the details page draws a card per agent, with its state and its last words`() {
        body(
            tool(
                "wait_agent",
                input = """{"timeout_ms":1500}""",
                result = JsonPrimitive(
                    """{"status":{"a-1":"running","a-2":{"completed":true},"a-3":{"failed":"boom"}},"timed_out":false}""",
                ),
            ),
        )
        compose.onAllNodesWithTag("tool-agent-card").assertCountEquals(3)
        compose.onNodeWithText("a-1").assertExists()
        compose.onNodeWithText("running").assertExists()
        compose.onNodeWithText("a-3").assertExists()
        compose.onNodeWithText("boom").assertExists()
        // The one-line outcome the card always carried is still the first word.
        compose.onNodeWithTag("tool-agent-result").assertExists()
    }

    @Test
    fun `list_agents draws its cards too`() {
        body(
            tool(
                "list_agents",
                result = JsonPrimitive(
                    """{"agents":[{"agent_name":"agent-one","agent_status":"running"},{"agent_name":"agent-two","agent_status":"completed"}]}""",
                ),
            ),
        )
        compose.onAllNodesWithTag("tool-agent-card").assertCountEquals(2)
        compose.onNodeWithText("agent-one").assertExists()
        compose.onNodeWithText("agent-two").assertExists()
    }

    @Test
    fun `an agent's long account is paged, not cut`() {
        val long = (1..80).joinToString(" ") { "sentence-$it " + "x".repeat(60) }
        assertTrue(long.length > 4_000, "the fixture must outgrow one page")
        body(
            tool(
                "list_agents",
                result = JsonPrimitive(
                    """{"agents":[{"agent_name":"a-long","agent_status":{"status":"running","message":"$long"}}]}""",
                ),
            ),
        )
        compose.onAllNodesWithTag("tool-agent-card").assertCountEquals(1)
        compose.onNodeWithText("sentence-1", substring = true).assertExists()
        // `PagedTextContent`'s own controls: the reader moves through the account.
        compose.onNodeWithTag("reader-next").assertExists()
        compose.onNodeWithTag("reader-previous").assertExists()
    }

    @Test
    fun `a result naming no agent keeps the one-line outcome alone`() {
        body(tool("wait_agent", result = JsonPrimitive("""{"status":{},"timed_out":true}""")))
        compose.onAllNodesWithTag("tool-agent-card").assertCountEquals(0)
        compose.onNodeWithTag("tool-agent-result").assertExists()
        assertNull(codexAgentCards("wait_agent", JsonPrimitive("""{"status":{},"timed_out":true}""")).firstOrNull())
    }
}
