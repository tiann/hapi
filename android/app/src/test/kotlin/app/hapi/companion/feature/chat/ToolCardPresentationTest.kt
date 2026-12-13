package app.hapi.companion.feature.chat

import android.content.res.Resources
import app.hapi.protocol.chat.ChatToolCall
import app.hapi.protocol.chat.ToolState
import app.hapi.protocol.wire.HapiJson
import kotlinx.serialization.json.JsonElement
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode
import kotlin.test.assertEquals
import kotlin.test.assertNull
import kotlin.test.assertTrue

/**
 * The tool cards' DSH vocabulary and the inspector's timing grid, against the
 * web (`knownTools.tsx`'s DSH entries + `create_goal`/`get_goal`/`update_goal`,
 * and `ToolCard.tsx`:171-203 for the grid).
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35])
class ToolCardPresentationTest {
    private val res: Resources = RuntimeEnvironment.getApplication().resources

    private fun presentation(
        name: String,
        input: String? = null,
        description: String? = null,
    ) = toolCardPresentation(
        ChatToolCall(
            id = "c-$name",
            name = name,
            state = ToolState.COMPLETED,
            input = input?.let { HapiJson.parseToJsonElement(it) },
            createdAt = 0,
            description = description,
        ),
        basePath = null,
        res = res,
    )

    /** The glyph by the name the icon builder gave it (`HapiIcons.ToolCode.name`). */
    private fun glyph(name: String, input: String? = null) = presentation(name, input).icon.name

    @Test
    fun `the dsh tools are titled by their own words and keep their glyphs`() {
        // run_code: semantic title when the model gave no description.
        assertEquals("Terminal", glyph("run_code"))
        assertEquals("Run code", presentation("run_code").title)
        // workflow: named by input.meta.name (web `parseWorkflowInput`).
        assertEquals("ToolUsers", glyph("workflow", """{"meta":{"name":"release"},"script":"x"}"""))
        assertEquals("Workflow", presentation("workflow", """{"meta":{"name":"release"},"script":"x"}""").title)
        assertEquals("release", presentation("workflow", """{"meta":{"name":"release"},"script":"x"}""").subtitle)
        // plugin_manager / plugin_market: the action verb leads, the qualifier follows.
        assertEquals("ToolPuzzle", glyph("plugin_manager", """{"action":"install","target":"pkg"}"""))
        assertEquals("install pkg", presentation("plugin_manager", """{"action":"install","target":"pkg"}""").title)
        assertEquals("Manage plugins", presentation("plugin_manager").title)
        assertEquals("Files", glyph("plugin_market", """{"action":"list_indexes"}"""))
        assertEquals("list_indexes", presentation("plugin_market", """{"action":"list_indexes"}""").title)
        assertEquals("Browse plugin market", presentation("plugin_market").title)
        // job_output / job_list: a thin chip naming the job.
        assertEquals("ToolClipboard", glyph("job_output", """{"job_id":"job-1"}"""))
        assertEquals("Job: job-1", presentation("job_output", """{"job_id":"job-1"}""").title)
        assertEquals("Read job output", presentation("job_output").title)
        assertEquals("ToolClipboard", glyph("job_list"))
        assertEquals("List jobs", presentation("job_list").title)
        // cordis_inspect_*: the directory read and one provider.method query.
        assertEquals("ToolEye", glyph("cordis_inspect_list"))
        assertEquals("Inspect providers", presentation("cordis_inspect_list").title)
        assertEquals("ToolEye", glyph("cordis_inspect_query", """{"provider":"gy","method":"snap"}"""))
        assertEquals("gy.snap", presentation("cordis_inspect_query", """{"provider":"gy","method":"snap"}""").title)
        assertEquals("Inspect runtime", presentation("cordis_inspect_query").title)
        // skill: DSH sends {name}, Claude sends {skill} — both title the card.
        assertEquals("ToolSparkles", glyph("skill", """{"name":"pdf"}"""))
        assertEquals("Skill: pdf", presentation("skill", """{"name":"pdf"}""").title)
        assertEquals("Skill: pdf", presentation("Skill", """{"skill":"pdf"}""").title)
        assertEquals("Skill", presentation("skill").title)
    }

    @Test
    fun `the goal tools are titled by which verb they are`() {
        assertEquals("ToolBulb", glyph("create_goal"))
        assertEquals("Create goal", presentation("create_goal").title)
        assertEquals("Get goal", presentation("get_goal").title)
        assertEquals("Update goal", presentation("update_goal").title)
        // The `functions.` prefix resolves through the same goal lookup.
        assertEquals("Create goal", presentation("functions.create_goal").title)
        // Its subtitle stays empty: the goal itself is the body's job.
        assertNull(presentation("get_goal").subtitle)
    }

    @Test
    fun `run_code takes its description as the title and previews the program under it`() {
        val described = presentation("run_code", """{"description":"Count files","code":"\n  const n = await tools.exec({command: 'ls'})\n"}""")
        assertEquals("Count files", described.title)
        assertEquals("const n = await tools.exec({command: 'ls'})", described.subtitle)
        // Without a description the first code line is the title, and nothing repeats it beneath.
        val bare = presentation("run_code", """{"code":"\n  const n = 1\n"}""")
        assertEquals("const n = 1", bare.title)
        assertNull(bare.subtitle)
        // A call with neither falls back to the semantic title.
        assertEquals("Run code", presentation("run_code", """{"code":"\n   \n"}""").title)
        assertEquals("const n = 1", firstCodeLine(" \n const n = 1 \n"))
        assertNull(firstCodeLine("\n\n"))
        assertNull(firstCodeLine(null))
    }

    @Test
    fun `the inspector timing grid has a running, a finished and an empty state`() {
        // Running: a start and a duration counting to now, and no finish line yet.
        val running = toolTimingRows(tool(ToolState.RUNNING, createdAt = 1_000, startedAt = 2_500.0), nowMs = 10_000)
        assertEquals(2_500L, running.startedAt)
        assertNull(running.completedAt)
        assertEquals(7_500L, running.durationMs)

        // Finished: both ends and the span between them.
        val finished = toolTimingRows(tool(ToolState.COMPLETED, startedAt = 1_000.0, completedAt = 19_400.0), nowMs = 99)
        assertEquals(1_000L, finished.startedAt)
        assertEquals(19_400L, finished.completedAt)
        assertEquals(18_400L, finished.durationMs)

        // Pending: nothing to say rather than a misleading zero.
        assertTrue(toolTimingRows(tool(ToolState.PENDING, startedAt = 1_000.0), nowMs = 10_000).isEmpty)

        // Clocks that disagree keep both ends but drop the duration.
        val skewed = toolTimingRows(tool(ToolState.ERROR, startedAt = 19_400.0, completedAt = 1_000.0), nowMs = 10_000)
        assertEquals(19_400L, skewed.startedAt)
        assertEquals(1_000L, skewed.completedAt)
        assertNull(skewed.durationMs)
        assertTrue(!skewed.isEmpty)

        // Both ends of the exec pair win over the delivery times.
        val exec = toolTimingRows(
            tool(ToolState.COMPLETED, startedAt = 1_000.0, completedAt = 19_400.0, execStartedAt = 6_000.0, execCompletedAt = 11_000.0),
            nowMs = 99,
        )
        assertEquals(6_000L, exec.startedAt)
        assertEquals(11_000L, exec.completedAt)
        assertEquals(5_000L, exec.durationMs)
    }

    private fun tool(
        state: String,
        createdAt: Long = 1_000,
        startedAt: Double? = null,
        completedAt: Double? = null,
        execStartedAt: Double? = null,
        execCompletedAt: Double? = null,
    ): ChatToolCall = ChatToolCall(
        id = "t", name = "Bash", state = state, input = null as JsonElement?, createdAt = createdAt,
        startedAt = startedAt, completedAt = completedAt,
        execStartedAt = execStartedAt, execCompletedAt = execCompletedAt, description = null,
    )
}
