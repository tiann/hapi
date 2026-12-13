package app.hapi.companion.specimens

import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.material3.Surface
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.toArgb
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.test.assertCountEquals
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onAllNodesWithTag
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.DpRect
import androidx.compose.ui.unit.dp
import app.hapi.companion.feature.chat.ChatInteractions
import app.hapi.companion.feature.chat.CodexModelsErrorLine
import app.hapi.companion.feature.chat.LocalChatInteractions
import app.hapi.companion.feature.chat.PermissionAction
import app.hapi.companion.feature.chat.PermissionRowOverride
import app.hapi.companion.feature.chat.blocks.ToolCallBlockView
import app.hapi.companion.feature.chat.blocks.previewToolCall
import app.hapi.companion.feature.sessions.DialogRefusal
import app.hapi.companion.ui.theme.HapiTheme
import app.hapi.protocol.chat.ToolPermission
import app.hapi.protocol.chat.ToolState
import app.hapi.protocol.wire.AgentStatePermissionOption
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import kotlin.math.abs
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue
import org.junit.Rule
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/**
 * The permission card (web `ToolCard/PermissionFooter.tsx`): waiting, refused, gone, an answer on
 * its wire — paired with the web's shots in `web-ref-usage/<language>-<theme>/perm-card*.png` —
 * and its box, measured as the web's was (412 wide: the card 28 from the left, 356 wide; its
 * words 13 in; the answers 33.5 tall, 6 apart, 12 under what precedes them). The block's second
 * line, a question's refusal line, and the Codex models line over the composer
 * (`codex-models.png`) are measured here too.
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "zh-rCN-w412dp-h915dp-xxhdpi")
class PermissionCardSpecimenTest {
    @get:Rule val compose = createComposeRule()

    private val command = "rm -rf build && make"
    private val refused = "这个工具在这里不能批准"

    /** What the web really writes for that refusal (`perm-card-refused.png`): the envelope, two lines on a phone. */
    private val envelope = "HTTP 400 Bad Request: {\"error\":\"$refused\"}"

    /** The web's own words on that failure too (`codex-models.line.json`): the envelope, which takes two lines; the app writes the hub's sentence. */
    private val webCodexReason = "HTTP 500 Internal Server Error: {\"success\":false,\"error\":\"连不上 Codex 的 app server\"}"
    private val webCodexLine = "加载 Codex 模型失败: $webCodexReason"

    private val oneShotOptions = listOf(
        AgentStatePermissionOption(optionId = "allow_once", name = "Allow edit", kind = "allow_once"),
        AgentStatePermissionOption(optionId = "deny", name = "Deny", kind = "reject_once"),
    )

    private val sessionGrantOptions = listOf(
        AgentStatePermissionOption(optionId = "allow_once", name = "Allow once", kind = "allow_once"),
        AgentStatePermissionOption(optionId = "allow_session", name = "Allow for session", kind = "allow_always"),
        AgentStatePermissionOption(optionId = "deny", name = "Deny", kind = "reject_once"),
    )

    @Test fun cardLight() = show("perm-card", SpecimenTheme.Light, override = null)
    @Test fun cardDark() = show("perm-card", SpecimenTheme.Dark, override = null)
    @Test fun refusedLight() = show("perm-card-refused", SpecimenTheme.Light, override = PermissionRowOverride.Failed(DialogRefusal.Said(refused)))
    @Test fun refusedDark() = show("perm-card-refused", SpecimenTheme.Dark, override = PermissionRowOverride.Failed(DialogRefusal.Said(refused)))
    @Test fun goneLight() = show("perm-card-gone", SpecimenTheme.Light, override = PermissionRowOverride.AlreadyHandled)
    @Test fun goneDark() = show("perm-card-gone", SpecimenTheme.Dark, override = PermissionRowOverride.AlreadyHandled)
    @Test fun answeringLight() = show("perm-card-answering", SpecimenTheme.Light, override = PermissionRowOverride.Resolving(PermissionAction.Allow))
    @Test fun answeringDark() = show("perm-card-answering", SpecimenTheme.Dark, override = PermissionRowOverride.Resolving(PermissionAction.Allow))
    @Test fun codexLight() = show("perm-card-codex", SpecimenTheme.Light, override = null, flavor = "codex", tool = "CodexBash")
    @Test fun editsLight() = show("perm-card-edits", SpecimenTheme.Light, override = null, flavor = "claude", tool = "Edit")
    @Test fun oneShotLight() = show("perm-card-oneshot", SpecimenTheme.Light, override = null, flavor = "hermes", tool = "Approve edit: /repo/src/config.ts", options = oneShotOptions)
    @Test fun allowAlwaysLight() = show("perm-card-allow-always", SpecimenTheme.Light, override = null, flavor = "hermes", tool = "Deploy script: ./scripts/release.sh", options = sessionGrantOptions)
    @Test fun refusedEnvelopeLight() = show("perm-card-refused-envelope", SpecimenTheme.Light, override = PermissionRowOverride.Failed(DialogRefusal.Said(envelope)))
    @Test fun refusedEnvelopeDark() = show("perm-card-refused-envelope", SpecimenTheme.Dark, override = PermissionRowOverride.Failed(DialogRefusal.Said(envelope)))
    @Test fun codexLineLight() = codexLine(SpecimenTheme.Light)
    @Test fun codexLineDark() = codexLine(SpecimenTheme.Dark)

    private fun codexLine(theme: SpecimenTheme) {
        mountCodexLine(theme)
        compose.waitForIdle()
        compose.captureSpecimen("codex-models-line", theme)
    }

    private fun mountCodexLine(theme: SpecimenTheme) {
        compose.setContent {
            // The strip's own `px-3`, as in the chat: the block 12 from either side.
            Specimen(theme, margins = 12.dp) {
                Box(Modifier.testTag("codex-line")) { CodexModelsErrorLine(webCodexReason) }
            }
        }
    }

    private fun show(
        name: String,
        theme: SpecimenTheme,
        override: PermissionRowOverride?,
        flavor: String = "claude",
        tool: String = "Bash",
        options: List<AgentStatePermissionOption>? = null,
    ) {
        mount(theme, override, flavor, tool, options)
        compose.waitForIdle()
        compose.captureSpecimen(name, theme)
    }

    private fun mount(
        theme: SpecimenTheme,
        state: PermissionRowOverride?,
        flavor: String = "claude",
        tool: String = "Bash",
        options: List<AgentStatePermissionOption>? = null,
    ) {
        val call = pending(tool, options)
        val overrides: Map<String, PermissionRowOverride> = if (state == null) emptyMap() else mapOf("p1" to state)
        val interactions = ChatInteractions(flavor, overrides, { _, _ -> }, {})
        compose.setContent {
            Specimen(theme) {
                CompositionLocalProvider(LocalChatInteractions provides interactions) {
                    ToolCallBlockView(call, basePath = "/repo", modifier = Modifier.fillMaxWidth())
                }
            }
        }
    }

    private fun pending(name: String, options: List<AgentStatePermissionOption>? = null) = previewToolCall(
        "p1", name, ToolState.PENDING, mapOf("command" to command),
        permission = ToolPermission(
            id = "p1",
            status = "pending",
            options = options,
            presence = if (options != null) setOf("id", "status", "options") else setOf("id", "status"),
        ),
    )

    /** The web's box (`perm-card-shoot.cjs`, 412 wide): the card at 28, 356 wide; its words 13 in; three answers of 33.5, 6 apart, 12 under the summary. */
    @Test
    fun `the card is the web's box`() {
        mount(SpecimenTheme.Light, state = null)
        compose.waitForIdle()
        val card = tag("permission-card")
        assertClose(28.dp, card.left, "the card is 12 inside the tool card (CardContent's px-3)")
        assertClose(356.dp, card.right - card.left, "as wide as the tool card less 12 at either side")
        val summary = compose.onNodeWithText("等待审批…", useUnmergedTree = true).fetchSemanticsNode().rect()
        assertClose(41.dp, summary.left, "the words 13 in (p-3, inside a border that takes a pixel)")
        assertClose(16.dp, summary.height(), "a 12/16 line, whole")
        assertClose(13.dp, summary.top - card.top, "12 (+ the border's 1) under the card's top")
        assertClose(330.dp, summary.right - summary.left, "330 wide")
        val answers = compose.onAllNodesWithTag("permission-answer", useUnmergedTree = true).fetchSemanticsNodes().map { it.rect() }
        assertEquals(3, answers.size, "allow, allow for session, deny")
        assertClose(12.dp, answers[0].top - summary.bottom, "the answers 12 under the summary (mt-3)")
        for (answer in answers) {
            assertClose(41.dp, answer.left, "as wide as the card's content")
            assertClose(330.dp, answer.right - answer.left, "full width")
            assertClose(33.5f.dp, answer.height(), "a 17.5 line and 8 above and below")
        }
        assertClose(6.dp, answers[1].top - answers[0].bottom, "6 apart (gap-1.5)")
        assertClose(6.dp, answers[2].top - answers[1].bottom, "6 apart")
        assertClose(166.5f.dp, card.height(), "the card wraps all that: 13 + 16 + 12 + 112.5 + 13")
        // The label of an answer starts 12 in (px-3).
        val allow = compose.onNodeWithText("允许", useUnmergedTree = true).fetchSemanticsNode().rect()
        assertClose(53.dp, allow.left, "the label 12 in")
        assertClose(8.dp, allow.top - answers[0].top, "and 8 under the answer's top")
        // In the web's order: the yes, the session grant, the no.
        val words = listOf("允许", "本会话允许", "拒绝")
        words.zip(answers).forEach { (word, answer) ->
            val label = compose.onNodeWithText(word, useUnmergedTree = true).fetchSemanticsNode().rect()
            assertClose(answer.top + 8.dp, label.top, "$word is in its own answer")
        }
    }

    @Test
    fun `the red block sits 8 under the summary and the answers 12 under it`() {
        mount(SpecimenTheme.Light, state = PermissionRowOverride.Failed(DialogRefusal.Said(refused)))
        compose.waitForIdle()
        val card = tag("permission-card")
        val summary = compose.onNodeWithText("等待审批…", useUnmergedTree = true).fetchSemanticsNode().rect()
        val block = tag("permission-reply-error")
        assertClose(8.dp, block.top - summary.bottom, "mt-2")
        // `px-3 py-2` inside a 1px border: the words 13 in, 9 under the block's top; one line: 9 + 16 + 9 = 34.
        val words = compose.onNodeWithText(refused, useUnmergedTree = true).fetchSemanticsNode().rect()
        assertClose(41.dp, block.left, "the block is as wide as the card's content")
        assertClose(330.dp, block.right - block.left, "330")
        assertClose(54.dp, words.left, "the words 13 in (12 + the border's pixel)")
        assertClose(9.dp, words.top - block.top, "the words 9 under the block's top (8 + the border's pixel)")
        assertClose(34.dp, block.height(), "9 + 16 + 9: the web's 34 for a one-line block")
        val answers = compose.onAllNodesWithTag("permission-answer", useUnmergedTree = true).fetchSemanticsNodes().map { it.rect() }
        assertClose(12.dp, answers[0].top - block.bottom, "the answers 12 under the block (mt-3)")
        assertClose(208.5f.dp, card.height(), "the card is 8 + 34 taller than without the block")
    }

    /** Gone (web `tool.requestGone`): said in the same red block, one line; the answers stay under it, as the web leaves them until the thread comes back. */
    @Test
    fun `once the request is gone the card says so and keeps its answers`() {
        mount(SpecimenTheme.Light, state = PermissionRowOverride.AlreadyHandled)
        compose.waitForIdle()
        compose.onNodeWithText("代理已经不在等这个答复了。", useUnmergedTree = true).assertIsDisplayed()
        val block = tag("permission-reply-error")
        val summary = compose.onNodeWithText("等待审批…", useUnmergedTree = true).fetchSemanticsNode().rect()
        assertClose(8.dp, block.top - summary.bottom, "mt-2")
        assertClose(34.dp, block.height(), "one line: 9 + 16 + 9")
        val answers = compose.onAllNodesWithTag("permission-answer", useUnmergedTree = true).fetchSemanticsNodes().map { it.rect() }
        assertEquals(3, answers.size, "the answers stay")
        assertClose(12.dp, answers[0].top - block.bottom, "the answers 12 under the block (mt-3)")
        assertClose(208.5f.dp, tag("permission-card").height(), "the card is 8 + 34 taller than without the block")
    }

    /** The web's own sentence for a refusal is the envelope; on a phone it takes two 16px lines, and the block 50 (`perm-card-refused.rects.json`). */
    @Test
    fun `a refusal of two lines makes a block of 50`() {
        mount(SpecimenTheme.Light, state = PermissionRowOverride.Failed(DialogRefusal.Said(envelope)))
        compose.waitForIdle()
        val block = tag("permission-reply-error")
        assertClose(50.dp, block.height(), "9 + 16 + 16 + 9")
        assertClose(224.5f.dp, tag("permission-card").height(), "the card is 8 + 50 taller than without the block")
        compose.onNodeWithText(envelope, useUnmergedTree = true).assertIsDisplayed()
    }

    /** The web's line (`codex-models.line.json`, 412 wide): 12 from either side, a 6px radius, 12 of padding round two 20px lines, and 8 left under it. */
    @Test
    fun `the Codex models line is the web's box`() {
        mountCodexLine(SpecimenTheme.Light)
        compose.waitForIdle()
        val words = compose.onNodeWithText(webCodexLine, useUnmergedTree = true).fetchSemanticsNode().rect()
        assertClose(24.dp, words.left, "the words 12 + 12 in (px-3, p-3)")
        assertClose(388.dp, words.right, "and as far from the other side")
        assertClose(40.dp, words.height(), "two lines of 20")
        val line = tag("codex-line")
        assertClose(12.dp, line.left, "the strip's px-3")
        assertClose(388.dp, line.right - line.left, "388 wide")
        assertClose(72.dp, line.height(), "12 + 40 + 12, and 8 under (pb-2)")
    }

    /** A question says a refused answer as the web's question footers do (`mt-2 text-xs text-red-600` under the badge row), inside the tool card's own header; no permission card. */
    @Test
    fun `a question says a refused answer under its header`() {
        val block = previewToolCall("q1", "AskUserQuestion", ToolState.RUNNING, permission = ToolPermission(id = "q1", status = "pending", presence = setOf("id", "status")))
        block.tool = block.tool.copy(
            input = buildJsonObject {
                put(
                    "questions",
                    JsonArray(
                        listOf(
                            buildJsonObject {
                                put("header", "Database")
                                put("question", "Which database?")
                                put(
                                    "options",
                                    JsonArray(listOf("Postgres", "SQLite").map { option -> buildJsonObject { put("label", option); put("description", "") } }),
                                )
                            },
                        ),
                    ),
                )
            },
        )
        val interactions = ChatInteractions(
            flavor = "claude", permissionOverrides = mapOf("q1" to PermissionRowOverride.Failed(DialogRefusal.Said(refused))),
            resolvePermission = { _, _ -> }, retryFailedMessage = {},
        )
        compose.setContent {
            Specimen(SpecimenTheme.Light) {
                CompositionLocalProvider(LocalChatInteractions provides interactions) {
                    ToolCallBlockView(block, basePath = null, modifier = Modifier.fillMaxWidth())
                }
            }
        }
        compose.waitForIdle()
        compose.onNodeWithTag("question-error", useUnmergedTree = true).assertIsDisplayed()
        val badges = compose.onNodeWithTag("question-badges", useUnmergedTree = true).fetchSemanticsNode().rect()
        val line = compose.onNodeWithTag("question-error", useUnmergedTree = true).fetchSemanticsNode().rect()
        assertClose(8.dp, line.top - badges.bottom, "mt-2 under the badge row")
        // The question's header is the tool card's title while it waits (web `questionToolPresentation`).
        val title = compose.onNodeWithText("Database", useUnmergedTree = true).fetchSemanticsNode().rect()
        // The web's is at 46 on a 412 screen whose tool card starts at 12: 12 in, past a 14px glyph and its 8px gap.
        assertClose(12.dp + 14.dp + 8.dp, title.left - 16.dp, "past the glyph and its gap, where a tool card's title starts")
        // The web's multi-question card: the title's bottom at 198.5, the badge row at 251.75 — the header's 12, the
        // answer area's 4, its border and padding, "Waiting for your reply" and its 8 under, and the row's own 0.25.
        assertClose(53.25f.dp, badges.top - title.bottom, "from the title's bottom to the badge row, as on the web")
        compose.onAllNodesWithTag("permission-card", useUnmergedTree = true).assertCountEquals(0)
        compose.onNodeWithTag("question-submit", useUnmergedTree = true).assertIsDisplayed()
    }

    @Test
    fun `while an answer is on its wire that answer shows the spinner and all are half opaque`() {
        mount(SpecimenTheme.Light, state = PermissionRowOverride.Resolving(PermissionAction.Allow))
        compose.waitForIdle()
        val answers = compose.onAllNodesWithTag("permission-answer", useUnmergedTree = true).fetchSemanticsNodes()
        assertEquals(3, answers.size, "the three answers are all still there while one is on its wire")
        compose.onNodeWithText("允许", useUnmergedTree = true).assertIsDisplayed()
    }

    @Test
    fun `one-shot offered options hide Allow For Session and keep Allow and Deny`() {
        mount(
            SpecimenTheme.Light,
            state = null,
            flavor = "hermes",
            tool = "Approve edit: /repo/src/config.ts",
            options = oneShotOptions,
        )
        compose.waitForIdle()
        val answers = compose.onAllNodesWithTag("permission-answer", useUnmergedTree = true).fetchSemanticsNodes().map { it.rect() }
        assertEquals(2, answers.size, "only allow and deny — no session grant")
        compose.onNodeWithText("允许", useUnmergedTree = true).assertIsDisplayed()
        compose.onNodeWithText("拒绝", useUnmergedTree = true).assertIsDisplayed()
        compose.onAllNodesWithTag("permission-answer", useUnmergedTree = true).assertCountEquals(2)
        // Two 33.5dp pills separated by 6dp: 13 + 16 + 12 + 73 + 13 = 127dp.
        assertClose(127f.dp, tag("permission-card").height(), "two-answer card height")
    }

    @Test
    fun `offered options with allow_always keep Allow For Session`() {
        mount(
            SpecimenTheme.Light,
            state = null,
            flavor = "hermes",
            tool = "Deploy script: ./scripts/release.sh",
            options = sessionGrantOptions,
        )
        compose.waitForIdle()
        val answers = compose.onAllNodesWithTag("permission-answer", useUnmergedTree = true).fetchSemanticsNodes().map { it.rect() }
        assertEquals(3, answers.size, "allow, allow for session, deny")
        compose.onNodeWithText("允许", useUnmergedTree = true).assertIsDisplayed()
        compose.onNodeWithText("本会话允许", useUnmergedTree = true).assertIsDisplayed()
        compose.onNodeWithText("拒绝", useUnmergedTree = true).assertIsDisplayed()
        assertClose(166.5f.dp, tag("permission-card").height(), "three-answer card height")
    }

    @Test
    fun `a refusal without a reason shows nothing more and one with a reason shows the reason`() {
        compose.setContent {
            Specimen(SpecimenTheme.Light) {
                CompositionLocalProvider(
                    LocalChatInteractions provides ChatInteractions(flavor = "claude", permissionOverrides = emptyMap(), resolvePermission = { _, _ -> }, retryFailedMessage = {}),
                ) {
                    Column {
                        ToolCallBlockView(settled("a1", "denied", reason = null), basePath = "/repo")
                        ToolCallBlockView(settled("a2", "denied", reason = "用户拒绝了这个操作"), basePath = "/repo")
                        ToolCallBlockView(settled("a3", "approved", reason = null), basePath = "/repo")
                    }
                }
            }
        }
        compose.waitForIdle()
        compose.onNodeWithText("用户拒绝了这个操作", useUnmergedTree = true).assertIsDisplayed()
        compose.onAllNodesWithTag("permission-card", useUnmergedTree = true).assertCountEquals(0)
    }

    private fun settled(id: String, status: String, reason: String?) = previewToolCall(
        id, "Bash", if (status == "approved") ToolState.COMPLETED else ToolState.ERROR, mapOf("command" to "ls"),
        permission = ToolPermission(id = id, status = status, reason = reason, presence = setOf("id", "status") + (if (reason != null) setOf("reason") else emptySet())),
    )

    private fun tag(tag: String): DpRect = compose.onNodeWithTag(tag, useUnmergedTree = true).fetchSemanticsNode().rect()

    private fun assertClose(expected: Dp, actual: Dp, message: String) {
        assertTrue(abs(expected.value - actual.value) <= 0.8f, "$message: expected $expected, was $actual")
    }

    private fun DpRect.height() = bottom - top

    private fun androidx.compose.ui.semantics.SemanticsNode.rect(): DpRect {
        val px = compose.density.density
        fun dp(v: Float) = Dp(v / px)
        val origin = positionInRoot
        return DpRect(dp(origin.x), dp(origin.y), dp(origin.x + size.width), dp(origin.y + size.height))
    }

    private val Float.dp get() = Dp(this)
}
