package app.hapi.companion.feature.chat.blocks

import android.content.Context
import androidx.activity.ComponentActivity
import androidx.compose.foundation.layout.Column
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.test.SemanticsMatcher
import androidx.compose.ui.test.assert
import androidx.compose.ui.test.assertCountEquals
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.performClick
import androidx.test.core.app.ApplicationProvider
import app.hapi.companion.R
import app.hapi.companion.ui.theme.HapiTheme
import app.hapi.protocol.chat.AgentEvent
import app.hapi.protocol.chat.AgentEventBlock
import app.hapi.protocol.chat.CliOutputBlock
import app.hapi.protocol.chat.ToolGroupActionKind
import app.hapi.protocol.chat.ToolGroupBlock
import app.hapi.protocol.chat.ToolGroupSummary
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlin.test.Test
import kotlin.test.assertTrue
import org.junit.Rule
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/**
 * P6f, TalkBack half: every head a finger can fold says whether it is open —
 * and says it in the reader's language. The four tests below are the same
 * composition read in the app's four languages; the words come from
 * `chat_reasoning_state_expanded` / `..._collapsed` and
 * `chat_block_header_opens_details`, never from an English constant.
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "en-w412dp-h915dp-xxhdpi")
class BlockFoldTalkBackTest {
    @get:Rule val compose = createAndroidComposeRule<ComponentActivity>()
    private val context: Context = ApplicationProvider.getApplicationContext()

    private fun said(res: Int) = context.getString(res)

    private fun stateDescription(value: String) =
        SemanticsMatcher.expectValue(SemanticsProperties.StateDescription, value)

    /** The compaction card's fold, a tool group's fold, a tool card's head and the CLI card's preview. */
    private fun mountHeads() {
        compose.setContent {
            HapiTheme(dynamicColor = false) {
                Surface(color = MaterialTheme.colorScheme.background) {
                    Column {
                        AgentEventBlockView(compaction)
                        ToolGroupBlockView(group, basePath = null, modifier = androidx.compose.ui.Modifier)
                        ToolCallBlockView(previewToolCall("t1", "Bash", input = mapOf("command" to "ls")), basePath = null)
                        CliOutputBlockView(cli)
                    }
                }
            }
        }
        compose.waitForIdle()
    }

    private val compaction = AgentEventBlock(
        id = "e1",
        createdAt = 1_797_000_000_000,
        invokedAt = null,
        event = AgentEvent.of(
            JsonObject(
                mapOf(
                    "type" to JsonPrimitive("compact-summary"),
                    "summary" to JsonPrimitive("Carried the paging fix forward"),
                    "tokensBefore" to JsonPrimitive(120_000),
                    "tokensAfter" to JsonPrimitive(40_000),
                ),
            ),
        ),
        meta = null,
    )

    private val group = ToolGroupBlock(
        id = "g1",
        createdAt = 1_797_000_000_000,
        invokedAt = null,
        firstToolId = "t1",
        lastToolId = "t2",
        tools = listOf(
            previewToolCall("t1", "Bash", input = mapOf("command" to "ls")),
            previewToolCall("t2", "Read", input = mapOf("file_path" to "/repo/a.kt")),
        ),
        defaultOpen = false,
        historyState = "complete",
        needsOlderHistory = false,
        activityTitle = "Inspect the repository",
        presentationMode = "default",
        summary = ToolGroupSummary(
            totalTools = 2,
            countsByKind = emptyMap<ToolGroupActionKind, Int>(),
            fileTargets = listOf("/repo/a.kt"),
            commandTargets = listOf("ls"),
            searchTargets = emptyList(),
            urlTargets = emptyList(),
            otherTargets = emptyList(),
            errorCount = 0,
            runningCount = 0,
            pendingCount = 0,
        ),
    )

    /** Long enough for the card to be cut to its preview, which is the fold it reports. */
    private val cli = CliOutputBlock(
        id = "c1",
        localId = null,
        createdAt = 1_797_000_000_000,
        invokedAt = null,
        text = "<command-name>/goal</command-name>\n<local-command-stdout>" +
            (1..40).joinToString("\n") { "line $it of the command's output" } +
            "</local-command-stdout>",
        source = "user",
        meta = null,
    )

    private fun assertHeadsSpeakTheReadersLanguage() {
        mountHeads()

        // The compaction summary: closed, then open.
        val compactionHead = compose.onNodeWithTag("compaction-header-e1")
        compactionHead.assert(stateDescription(said(R.string.chat_reasoning_state_collapsed)))
        compactionHead.performClick()
        compactionHead.assert(stateDescription(said(R.string.chat_reasoning_state_expanded)))

        // A tool group: closed, then open.
        val groupHead = compose.onNodeWithTag("tool-group-header-g1")
        groupHead.assert(stateDescription(said(R.string.chat_reasoning_state_collapsed)))
        groupHead.performClick()
        groupHead.assert(stateDescription(said(R.string.chat_reasoning_state_expanded)))

        // A tool card's head opens the inspector rather than folding: it says so.
        compose.onAllNodes(stateDescription(said(R.string.chat_block_header_opens_details)))
            .assertCountEquals(1)

        // The CLI card's preview: cut short until it is opened.
        compose.onNodeWithTag("cli-output-card")
            .assert(stateDescription(said(R.string.chat_reasoning_state_collapsed)))

        // The state a task is in has a sentence of its own, and it holds no clock.
        val nextRun = said(R.string.tasks_status_next_run_live)
        assertTrue(nextRun.isNotBlank())
        assertTrue(nextRun.none { it.isDigit() }, "a live sentence must not carry a number: $nextRun")
    }

    @Test
    fun `every fold head says its state in English`() = assertHeadsSpeakTheReadersLanguage()

    @Test
    @Config(qualifiers = "zh-rCN-w412dp-h915dp-xxhdpi")
    fun `every fold head says its state in Chinese`() = assertHeadsSpeakTheReadersLanguage()

    @Test
    @Config(qualifiers = "ja-w412dp-h915dp-xxhdpi")
    fun `every fold head says its state in Japanese`() = assertHeadsSpeakTheReadersLanguage()

    @Test
    @Config(qualifiers = "ru-w412dp-h915dp-xxhdpi")
    fun `every fold head says its state in Russian`() = assertHeadsSpeakTheReadersLanguage()
}
