package app.hapi.protocol.chat

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertIs
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonObject

/** `web/src/components/ToolCard/workflowParse.test.ts`, ported: the DSH `workflow` tool's plan and outcome readers. */
class WorkflowParseTest {

    private fun script(text: String) = buildJsonObject { put("script", text) }

    @Test
    fun `strips hapi truncation markers anywhere in the payload`() {
        val (script, truncated) = stripWorkflowTruncationMarkers("phase('A')\nconst x = 1 [hapi: truncated 4096 chars]")
        assertEquals("phase('A')\nconst x = 1 ", script)
        assertTrue(truncated)
    }

    @Test
    fun `leaves intact scripts untouched`() {
        val script = "phase('A') // [note: not a marker]"
        assertEquals(script to false, stripWorkflowTruncationMarkers(script))
    }

    @Test
    fun `reads structured phases from input meta phases with titles and details`() {
        val plan = parseWorkflowInput(
            buildJsonObject {
                putJsonObject("meta") {
                    put("name", "repo-audit")
                    put("description", "Audit every file")
                    put("phases", kotlinx.serialization.json.buildJsonArray {
                        add(buildJsonObject { put("title", "Scan"); put("detail", "find matching files") })
                        add(buildJsonObject { put("title", "Verify"); put("detail", JsonPrimitive(null as String?)) })
                    })
                }
                put("script", "phase(\"unused\")")
            },
        )!!
        assertEquals("repo-audit", plan.name)
        assertEquals("Audit every file", plan.description)
        assertEquals(listOf("Scan", "Verify"), plan.phases.map { it.title })
        assertEquals("find matching files", plan.phases[0].detail)
        assertNull(plan.phases[1].detail)
        // Structured meta wins; script phase() calls do not duplicate it.
        assertEquals(2, plan.phases.size)
    }

    @Test
    fun `falls back to phase call order in the script when meta has no phases`() {
        val plan = parseWorkflowInput(
            script("phase('Discover')\nlog('working')\nphase('Fix')\nphase('Discover') // duplicate call"),
        )!!
        assertEquals(listOf("Discover", "Fix"), plan.phases.map { it.title })
    }

    @Test
    fun `keeps the checklist empty when neither source yields phases`() {
        val plan = parseWorkflowInput(
            buildJsonObject {
                putJsonObject("meta") { put("name", "empty") }
                put("script", "return 1")
            },
        )!!
        assertEquals(emptyList(), plan.phases)
        assertEquals(emptyList(), plan.strayAgents)
    }

    @Test
    fun `marks run_in_background and truncation markers`() {
        val plan = parseWorkflowInput(
            buildJsonObject {
                put("run_in_background", true)
                put("script", "phase('A') [hapi: truncated 9999 chars]")
            },
        )!!
        assertTrue(plan.background)
        assertTrue(plan.truncated)
        assertEquals(listOf("A"), plan.phases.map { it.title })
        assertFalse(parseWorkflowInput(script("phase('A')"))!!.background)
    }

    @Test
    fun `returns null for non-workflow input`() {
        assertNull(parseWorkflowInput(null))
        assertNull(parseWorkflowInput(JsonPrimitive("workflow")))
        assertNull(parseWorkflowInput(buildJsonObject { put("command", "ls") }))
    }

    private val agentScript = script(
        "phase('audit')\n" +
            "const r1 = agent('look at a', { label: 'reader', phase: 'audit' })\n" +
            "const r2 = agent('look at b', { phase: 'audit', label: 'checker' })\n" +
            "const s = parallel([() => agent('x', { label: 'stray' })])\n" +
            "pipeline(files, () => agent('y', { label: 'fixer', phase: 'repair' }))",
    )

    @Test
    fun `groups labels under their phase sibling`() {
        val audit = parseWorkflowInput(agentScript)!!.phases.single { it.title == "audit" }
        assertEquals(listOf("reader", "checker"), audit.agents)
    }

    @Test
    fun `keeps phase-less labels as stray agents`() {
        assertEquals(listOf("stray"), parseWorkflowInput(agentScript)!!.strayAgents)
    }

    @Test
    fun `appends undeclared phases named by label siblings`() {
        val repair = parseWorkflowInput(agentScript)!!.phases.single { it.title == "repair" }
        assertEquals(listOf("fixer"), repair.agents)
    }

    @Test
    fun `ignores labels longer than 60 chars and unescapes quotes`() {
        val longLabel = "x".repeat(61)
        val plan = parseWorkflowInput(script("agent('p', { label: '$longLabel' })\nagent('q', { label: 'it\\'s fine' })"))!!
        assertEquals(listOf("it's fine"), plan.strayAgents)
    }

    @Test
    fun `picks the nearest phase sibling when agent calls sit close together`() {
        val plan = parseWorkflowInput(
            script("agent('p1', { label: 'first', phase: 'one' }); agent('p2', { label: 'second', phase: 'two' })"),
        )!!
        assertEquals(listOf("first"), plan.phases.single { it.title == "one" }.agents)
        assertEquals(listOf("second"), plan.phases.single { it.title == "two" }.agents)
    }

    @Test
    fun `parses a completed blocking run with a fenced return-value block`() {
        val result = "workflow \"repo-audit\" completed (5 agents)\n\nReturn value:\n```json\n{\"files\": 12, \"findings\": [\"a\", \"b\"]}\n```"
        assertEquals(
            WorkflowOutcome.Completed(name = "repo-audit", agents = 5, returnValue = "{\"files\": 12, \"findings\": [\"a\", \"b\"]}"),
            parseWorkflowResult(JsonPrimitive(result)),
        )
    }

    @Test
    fun `parses a completed run with a bare JSON return value`() {
        assertEquals(
            WorkflowOutcome.Completed(name = "x", agents = 1, returnValue = "{\"ok\":true}"),
            parseWorkflowResult(JsonPrimitive("workflow \"x\" completed (1 agent)\nReturn value:\n{\"ok\":true}")),
        )
    }

    @Test
    fun `keeps a truncated return value readable and marker-free`() {
        val outcome = parseWorkflowResult(JsonPrimitive("workflow \"x\" completed (2 agents)\nReturn value:\n```json\n{\"half\": \" [hapi: truncated 512 chars]"))
        val completed = assertIs<WorkflowOutcome.Completed>(outcome)
        assertFalse(completed.returnValue!!.contains("hapi: truncated"))
        assertTrue(completed.returnValue!!.contains("\"half\""))
    }

    @Test
    fun `treats an Error prefix as failure with the remaining text`() {
        assertEquals(
            WorkflowOutcome.Error("Misused hooks end the whole script"),
            parseWorkflowResult(JsonPrimitive("Error: Misused hooks end the whole script")),
        )
    }

    @Test
    fun `extracts the background job id from instant background results`() {
        assertEquals(
            WorkflowOutcome.Background(name = "repo-audit", jobId = "workflow-0f1e2d3c4b5a"),
            parseWorkflowResult(JsonPrimitive("workflow \"repo-audit\" started in the background as job workflow-0f1e2d3c4b5a")),
        )
    }

    @Test
    fun `unwraps documented result containers`() {
        assertEquals(
            WorkflowOutcome.Error("boom"),
            parseWorkflowResult(kotlinx.serialization.json.buildJsonArray { add(buildJsonObject { put("type", "text"); put("text", "Error: boom") }) }),
        )
        assertEquals(
            WorkflowOutcome.Completed(name = "n", agents = 3, returnValue = null),
            parseWorkflowResult(buildJsonObject { put("content", "workflow \"n\" completed (3 agents)") }),
        )
    }

    @Test
    fun `returns null for absent or unrecognized results`() {
        assertNull(parseWorkflowResult(null))
        assertNull(parseWorkflowResult(kotlinx.serialization.json.JsonNull))
        assertNull(parseWorkflowResult(JsonPrimitive("some unrelated tool output")))
        assertNull(parseWorkflowResult(JsonPrimitive("   ")))
    }

    @Test
    fun `marks the first phase in_progress and the rest queued while running`() {
        assertEquals(ChecklistStatus.IN_PROGRESS, workflowPhaseStatus(0, running = true, outcome = null))
        assertEquals(ChecklistStatus.PENDING, workflowPhaseStatus(1, running = true, outcome = null))
    }

    @Test
    fun `marks every phase completed once the workflow completes`() {
        val outcome = WorkflowOutcome.Completed(name = null, agents = 4, returnValue = null)
        assertEquals(ChecklistStatus.COMPLETED, workflowPhaseStatus(0, running = false, outcome = outcome))
        assertEquals(ChecklistStatus.COMPLETED, workflowPhaseStatus(2, running = false, outcome = outcome))
    }

    @Test
    fun `keeps the first phase live for a background job start`() {
        val outcome = WorkflowOutcome.Background(name = null, jobId = "workflow-abc")
        assertEquals(ChecklistStatus.IN_PROGRESS, workflowPhaseStatus(0, running = false, outcome = outcome))
        assertEquals(ChecklistStatus.PENDING, workflowPhaseStatus(1, running = false, outcome = outcome))
    }

    @Test
    fun `queues everything again after a failure`() {
        assertEquals(ChecklistStatus.PENDING, workflowPhaseStatus(0, running = false, outcome = WorkflowOutcome.Error("bad script")))
    }
}
