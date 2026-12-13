package app.hapi.protocol.chat

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

/**
 * The DSH `run_code` / `plugin_manager` and the goal tools' result readers —
 * `web/src/components/ToolCard/views/RunCodeView.test.tsx`,
 * `views/PluginManagerView.test.tsx` and `goalTools.test.ts`, ported.
 */
class ToolViewParsersTest {

    private fun json(text: String) = JsonPrimitive(text)

    // --------------------------------------------------------------- run_code --

    @Test
    fun `run_code splits a structured DSH payload into logs and result`() {
        val outcome = parseRunCodeResult(buildJsonObject { put("logs", buildJsonArray { add(JsonPrimitive("a")); add(JsonPrimitive("")) }); put("result", buildJsonObject { put("count", 3) }) })
        assertEquals(RunCodeOutcome(logs = listOf("a"), resultText = "{\n  \"count\": 3\n}"), outcome)
    }

    @Test
    fun `run_code accepts the structured payload shipped as JSON text`() {
        val outcome = parseRunCodeResult(json("""{"logs":["a"],"result":{"count":3}}"""))
        assertEquals(RunCodeOutcome(logs = listOf("a"), resultText = "{\n  \"count\": 3\n}"), outcome)
    }

    @Test
    fun `run_code keeps the flattened bridge text as the result`() {
        assertEquals(RunCodeOutcome(logs = emptyList(), resultText = "counted 3 machines"), parseRunCodeResult(json("counted 3 machines")))
    }

    @Test
    fun `run_code returns null without a result`() {
        assertNull(parseRunCodeResult(null))
        assertNull(parseRunCodeResult(JsonNull))
        assertNull(parseRunCodeResult(json("   ")))
    }

    // ---------------------------------------------------------- plugin_manager --

    @Test
    fun `plugin_manager recognizes list results with totals and pagination`() {
        val outcome = parsePluginManagerResult(json("""{"entries":[{},{},{}],"total":5,"nextOffset":3}"""))
        assertEquals(PluginManagerOutcome.Listed(total = 5, shown = 3, nextOffset = 3), outcome)
    }

    @Test
    fun `plugin_manager extracts the application verdict and nextStep hint`() {
        val outcome = parsePluginManagerResult(
            json("""{"application":"restart-required","nextStep":"Tell the user to restart DSH to load the bundle."}"""),
        )
        assertEquals(
            PluginManagerOutcome.Changed(application = "restart-required", nextStep = "Tell the user to restart DSH to load the bundle.", detail = null),
            outcome,
        )
    }

    @Test
    fun `plugin_manager collects failure details from error payloads`() {
        val outcome = parsePluginManagerResult(
            json("""{"application":"failed","error":{"code":"target_not_found"},"packageResult":{"kind":"install-failed"},"restartReason":"bundle"}"""),
        )
        assertEquals(
            PluginManagerOutcome.Changed(application = "failed", nextStep = null, detail = "error: target_not_found · package: install-failed · restart: bundle"),
            outcome,
        )
    }

    @Test
    fun `plugin_manager keeps non-JSON text as-is and reads exemptions`() {
        assertEquals(
            PluginManagerOutcome.Text("plugin manager refused: unknown action"),
            parsePluginManagerResult(json("plugin manager refused: unknown action")),
        )
        assertNull(parsePluginManagerResult(null))
        assertEquals(PluginManagerOutcome.Exemptions(runtimeVersion = "1.2.3"), parsePluginManagerResult(json("""{"runtimeVersion":"1.2.3"}""")))
        assertEquals(PluginManagerOutcome.Exemptions(runtimeVersion = null), parsePluginManagerResult(json("""{"exemptions":[{"id":"e"}]}""")))
        assertEquals(
            PluginManagerOutcome.Text("{\n  \"other\": true\n}"),
            parsePluginManagerResult(json("""{"other":true}""")),
        )
    }

    // -------------------------------------------------------------------- goal --

    private fun goalJson(extra: String = ""): String = """{"threadId":"thread-1","objective":"Compare the options and validate the chosen approach.","status":"active","tokenBudget":null,"tokensUsed":0,"timeUsedSeconds":0,"createdAt":1704067200,"updatedAt":1704067200$extra}"""
    private val goal = GoalSnapshot(
        threadId = "thread-1",
        objective = "Compare the options and validate the chosen approach.",
        status = "active",
        tokenBudget = GoalTokenBudget.Unlimited,
        tokensUsed = 0,
        timeUsedSeconds = 0,
        createdAt = 1704067200,
        updatedAt = 1704067200,
    )

    /** A JSON text parsed, as the wire would hand it over. */
    private fun parse(text: String) = app.hapi.protocol.wire.HapiJson.parseToJsonElement(text)

    @Test
    fun `reads the goal snapshot from supported envelopes`() {
        val expected = GoalResult.Goal(goal)
        // The goal as JSON text inside the envelopes that carry text.
        val goalText = """{"goal":${goalJson()}}""".replace("\"", "\\\"")
        val results = listOf(
            """{"goal":${goalJson()}}""",
            """{"output":"$goalText"}""",
            """{"result":{"content":[{"type":"text","text":"$goalText"}]}}""",
            """[{"type":"text","text":"$goalText"}]""",
            goalJson(),
        )
        // The goal under `goal` as an object, and the same through each documented wrapper.
        assertEquals(expected, parseGoalToolResult(parse("""{"goal":${goalJson()}}""")))
        assertEquals(expected, parseGoalToolResult(json("""{"goal":${goalJson()}}""")))
        results.forEach { assertEquals(expected, parseGoalToolResult(json(it)), it) }
    }

    @Test
    fun `keeps an explicit empty goal distinct from missing results`() {
        assertEquals(GoalResult.Empty, parseGoalToolResult(json("""{"goal":null}""")))
        assertNull(parseGoalToolResult(null))
        assertNull(parseGoalToolResult(JsonNull))
    }

    @Test
    fun `leaves malformed, error and unrelated results to the generic renderer`() {
        val bad = listOf(
            "{broken",
            "Output:\n" + """{"goal":${goalJson()}}""",
            """{"data":{"goal":${goalJson()}}}""",
            """{"goal":{"status":"active"}}""",
            """{"goal":{"objective":"  ","status":"active"}}""",
            """{"isError":true,"content":[{"type":"text","text":"{\"goal\":${goalJson()}}"}]}""",
            """{"error":"denied","goal":${goalJson()}}""",
            """{"result":{"result":{"result":{"result":{"result":{"goal":${goalJson()}}}}}}}""",
        )
        bad.forEach { assertNull(parseGoalToolResult(json(it)), it) }
    }

    @Test
    fun `normalizes named snake_case fields and preserves zero and null`() {
        assertEquals(
            GoalResult.Goal(
                GoalSnapshot(
                    objective = goal.objective, status = "futureState", threadId = "thread-2",
                    tokenBudget = GoalTokenBudget.Unlimited, tokensUsed = 0, timeUsedSeconds = 0, createdAt = 1704067200,
                ),
            ),
            parseGoalToolResult(
                json("""{"goal":{"objective":"${goal.objective}","status":"futureState","thread_id":"thread-2","token_budget":null,"tokens_used":0,"time_used_seconds":0,"created_at":1704067200}}"""),
            ),
        )
    }

    @Test
    fun `does not invent missing counters or display invalid numeric fields`() {
        assertEquals(
            GoalResult.Goal(GoalSnapshot(objective = "ship", status = "active")),
            parseGoalToolResult(json("""{"goal":{"objective":"ship","status":"active","tokensUsed":-1,"updatedAt":-2}}""")),
        )
        assertEquals(
            GoalResult.Goal(GoalSnapshot(objective = "ship", status = "active")),
            parseGoalToolResult(json("""{"goal":{"objective":"ship","status":"active"}}""")),
        )
    }

    @Test
    fun `does not substitute snake_case values for explicit camelCase null`() {
        // The budget field after the rest: an explicit camelCase null wins over a snake_case number.
        val withSnake = goalJson().removeSuffix("}") + ""","token_budget":100}"""
        assertEquals(GoalResult.Goal(goal.copy(tokenBudget = GoalTokenBudget.Unlimited)), parseGoalToolResult(json("""{"goal":$withSnake}""")))
        // And a camelCase number is a limit.
        val limited = goalJson().replace("\"tokenBudget\":null", "\"tokenBudget\":100")
        assertEquals(
            GoalResult.Goal(goal.copy(tokenBudget = GoalTokenBudget.Limited(100))),
            parseGoalToolResult(json("""{"goal":$limited}""")),
        )
    }

    @Test
    fun `recognizes the goal tools by name`() {
        listOf("create_goal", "get_goal", "update_goal", "functions.create_goal", "functions.get_goal", "functions.update_goal")
            .forEach { assertTrue(isGoalToolName(it), it) }
        listOf("mcp__other__create_goal", "other.create_goal", "recreate_goal", "functions.functions.create_goal", "Create_Goal", "create_goal_extra")
            .forEach { assertFalse(isGoalToolName(it), it) }
    }

    @Test
    fun `accepts phase as an alias for status and prefers an explicit status`() {
        assertEquals(
            GoalResult.Goal(GoalSnapshot(objective = "Fix the parser", status = "active")),
            parseGoalToolResult(json("""{"goal":{"objective":"Fix the parser","phase":"active"}}""")),
        )
        listOf("active", "paused", "blocked", "complete").forEach { phase ->
            assertEquals(
                GoalResult.Goal(GoalSnapshot(objective = "ship it", status = phase)),
                parseGoalToolResult(json("""{"goal":{"objective":"ship it","phase":"$phase"}}""")),
                phase,
            )
        }
        assertEquals(
            GoalResult.Goal(GoalSnapshot(objective = "ship it", status = "complete")),
            parseGoalToolResult(json("""{"goal":{"objective":"ship it","phase":"paused","status":"complete"}}""")),
        )
    }

    @Test
    fun `reads DSH round counters alongside the phase`() {
        assertEquals(
            GoalResult.Goal(GoalSnapshot(objective = "ship it", status = "active", roundsStarted = 2, maxGoalRounds = 5)),
            parseGoalToolResult(json("""{"goal":{"objective":"ship it","phase":"active","roundsStarted":2,"max_goal_rounds":5}}""")),
        )
        assertNull(parseGoalToolResult(json("""{"goal":{"objective":"orphan"}}""")))
        assertNull(parseGoalToolResult(json("""{"goal":{"objective":"orphan","phase":"  "}}""")))
    }

    @Test
    fun `the goal preview shows for a readable completed call or a request in the input, never an error`() {
        val request = buildJsonObject { put("objective", "ship it") }
        assertTrue(canShowGoalPreview("running", request, null))
        assertTrue(canShowGoalPreview("completed", request, json("""{"goal":${goalJson()}}""")))
        assertFalse(canShowGoalPreview("completed", request, json("not a goal")))
        assertFalse(canShowGoalPreview("error", request, json("""{"goal":${goalJson()}}""")))
        assertFalse(canShowGoalPreview("pending", buildJsonObject { put("command", "ls") }, null))
        assertEquals(PendingGoalRequest(PendingGoalRequest.Kind.STATUS, "active"), getPendingGoalRequest(buildJsonObject { put("status", "active") }))
    }
}
