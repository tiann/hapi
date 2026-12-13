package app.hapi.companion.specimens

import android.content.Context
import android.view.View
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.width
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.ui.graphics.toArgb
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.test.hasText
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.sp
import app.hapi.companion.feature.chat.ChatMedia
import app.hapi.companion.feature.chat.LocalChatMedia
import app.hapi.companion.feature.chat.LocalChatSettings
import app.hapi.companion.feature.chat.SessionStatusPanel
import app.hapi.companion.feature.chat.blocks.AgentReasoningBlockView
import app.hapi.companion.feature.chat.blocks.GeneratedImageBlockView
import app.hapi.companion.feature.chat.blocks.previewToolCall
import app.hapi.companion.feature.chat.blocks.unbrokenPaths
import app.hapi.companion.feature.settings.ChatSettings
import app.hapi.companion.ui.components.Text
import app.hapi.companion.ui.theme.HapiTheme
import app.hapi.companion.ui.theme.HapiTokensLight
import app.hapi.protocol.chat.AgentReasoningBlock
import app.hapi.protocol.chat.GeneratedImageBlock
import app.hapi.protocol.chat.SessionStatusData
import app.hapi.protocol.chat.ThreadGoal
import app.hapi.protocol.chat.ThreadGoalStatus
import app.hapi.protocol.wire.TodoItem
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.padding
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.test.assertCountEquals
import androidx.compose.ui.test.assertHasClickAction
import androidx.compose.ui.test.assertHasNoClickAction
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onAllNodesWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.semantics.SemanticsNode
import androidx.compose.ui.unit.DpRect
import androidx.compose.ui.unit.dp
import androidx.test.core.app.ApplicationProvider
import app.hapi.companion.R
import app.hapi.companion.feature.chat.blocks.AgentEventBlockView
import app.hapi.companion.feature.chat.blocks.CodexReviewBlockView
import app.hapi.companion.feature.chat.blocks.ToolCallBlockView
import app.hapi.companion.feature.chat.blocks.ToolGroupBlockView
import app.hapi.companion.feature.chat.blocks.UserTextBlockView
import app.hapi.protocol.chat.AgentEvent
import app.hapi.protocol.chat.AgentEventBlock
import app.hapi.protocol.chat.ChatToolCall
import app.hapi.protocol.chat.CodexReview
import app.hapi.protocol.chat.CodexReviewBlock
import app.hapi.protocol.chat.CodexReviewFinding
import app.hapi.protocol.chat.ToolCallBlock
import app.hapi.protocol.chat.ToolGroupBlock
import app.hapi.protocol.chat.ToolGroupingOptions
import app.hapi.protocol.chat.ToolState
import app.hapi.protocol.chat.UserTextBlock
import app.hapi.protocol.chat.buildVisibleChatBlocks
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode
import kotlin.math.abs
import kotlin.test.assertEquals
import kotlin.test.assertTrue

/**
 * The conversation page's cards against the web's measurements: the
 * compaction card and the system status line, a group of tools, the Codex
 * review, a to-do list, a prompt's `/command` chip. Fake data, no hub; the
 * page's own box is the thread's (12px), as the transcript gives its rows.
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "w412dp-h915dp-xxhdpi")
class ChatCardsSpecimenTest {
    @get:Rule val compose = createComposeRule()
    private val strings: Context = ApplicationProvider.getApplicationContext()

    @Test fun compactionLight() = compaction(SpecimenTheme.Light)
    @Test fun compactionDark() = compaction(SpecimenTheme.Dark)
    @Test fun compactionOled() = compaction(SpecimenTheme.Oled)
    @Test fun groupsLight() = groups(SpecimenTheme.Light)
    @Test fun groupsDark() = groups(SpecimenTheme.Dark)
    @Test fun reviewLight() = review(SpecimenTheme.Light)
    @Test fun reviewDark() = review(SpecimenTheme.Dark)
    @Test fun listsLight() = lists(SpecimenTheme.Light)
    @Test fun listsDark() = lists(SpecimenTheme.Dark)
    @Test fun promptsLight() = prompts(SpecimenTheme.Light)
    @Test fun promptsDark() = prompts(SpecimenTheme.Dark)
    @Test fun mediaLight() = media(SpecimenTheme.Light)
    @Test fun mediaDark() = media(SpecimenTheme.Dark)
    @Test fun statusLight() = status(SpecimenTheme.Light)
    @Test fun statusDark() = status(SpecimenTheme.Dark)

    // ------------------------------------------------------------- measuring --

    private fun DpRect.w() = right - left
    private fun DpRect.h() = bottom - top
    private fun DpRect.midX() = (left + right) / 2
    private fun DpRect.midY() = (top + bottom) / 2

    private fun rect(tag: String): DpRect = with(compose.density) {
        val node = compose.onNodeWithTag(tag, useUnmergedTree = true).fetchSemanticsNode()
        node.boundsInRoot.toDpRect()
    }

    private fun textRect(text: String, substring: Boolean = false): DpRect = with(compose.density) {
        compose.onNodeWithText(text, substring = substring, useUnmergedTree = true).fetchSemanticsNode().boundsInRoot.toDpRect()
    }

    private fun chipRect(value: String): DpRect = with(compose.density) {
        compose.onNodeWithContentDescription(value, useUnmergedTree = true).fetchSemanticsNode().boundsInRoot.toDpRect()
    }

    private fun androidx.compose.ui.geometry.Rect.toDpRect(): DpRect = with(compose.density) {
        DpRect(left.toDp(), top.toDp(), right.toDp(), bottom.toDp())
    }

    /** Within a pixel: both sides place things on whole pixels, and halve odd remainders their own way. */
    private fun near(expected: Dp, actual: Dp, what: String) {
        val tolerance = with(compose.density) { (1f / density).dp }
        assertTrue(abs(expected.value - actual.value) <= tolerance.value, "$what: expected $expected, was $actual")
    }

    // --------------------------------------------------------------- the data --

    private fun obj(vararg pairs: Pair<String, JsonElement>) = JsonObject(mapOf(*pairs))

    private fun compaction(id: String, summary: String = "", facts: Map<String, Long> = emptyMap()) = AgentEventBlock(
        id = id, createdAt = 8 * 3_600_000L, invokedAt = null,
        event = AgentEvent.of(
            JsonObject(
                mapOf("type" to JsonPrimitive("compact-summary"), "summary" to JsonPrimitive(summary)) +
                    facts.mapValues { JsonPrimitive(it.value) },
            ),
        ),
        meta = null,
    )

    private fun event(id: String, vararg pairs: Pair<String, String>) = AgentEventBlock(
        id = id, createdAt = 8 * 3_600_000L, invokedAt = null,
        event = AgentEvent.of(JsonObject(pairs.associate { (k, v) -> k to JsonPrimitive(v) })), meta = null,
    )

    private fun tool(id: String, name: String, input: JsonObject, description: String? = null) = ToolCallBlock(
        id = id, localId = null, createdAt = 1_000, invokedAt = null,
        tool = ChatToolCall(
            id = "c-$id", name = name, state = ToolState.COMPLETED, input = input, createdAt = 1_000L,
            startedAt = 1_000.0, completedAt = 3_600.0, description = description,
        ),
        children = emptyList(), meta = null,
    )

    private fun read(id: String, path: String, description: String? = null) = tool(id, "Read", obj("file_path" to JsonPrimitive(path)), description)
    private fun search(id: String, pattern: String) = tool(id, "Grep", obj("pattern" to JsonPrimitive(pattern)))
    private fun unknown(id: String) = tool(id, "read_image", obj("source" to JsonPrimitive(id)))

    private fun groupOf(open: Boolean, vararg tools: ToolCallBlock): ToolGroupBlock {
        val grouped = buildVisibleChatBlocks(tools.toList(), ToolGroupingOptions(hasMoreMessages = false, groupingMode = "grouped"))
            .filterIsInstance<ToolGroupBlock>().single()
        return ToolGroupBlock(
            id = grouped.id, createdAt = grouped.createdAt, invokedAt = grouped.invokedAt,
            firstToolId = grouped.firstToolId, lastToolId = grouped.lastToolId, tools = grouped.tools, defaultOpen = open,
            historyState = grouped.historyState, needsOlderHistory = grouped.needsOlderHistory,
            activityTitle = grouped.activityTitle, presentationMode = grouped.presentationMode,
            roundSummary = grouped.roundSummary, summary = grouped.summary,
        )
    }

    private val finding = CodexReviewFinding(
        title = "Remove retained sessions when sockets disconnect",
        body = "Retained sockets survive disconnects.",
        priority = 2.0,
        confidenceScore = 0.82,
        filePath = "/repo/hub/src/pairing/manager.ts",
        lineStart = 1614.0,
        lineEnd = 1619.0,
    )

    private fun reviewBlock(id: String, findings: List<CodexReviewFinding> = listOf(finding), explanation: String? = "The message-sending feature retains long-lived sockets but does not fully manage their lifecycle.") =
        CodexReviewBlock(
            id = id, localId = null, createdAt = 0, invokedAt = null,
            review = CodexReview(
                findings = findings, overallCorrectness = "patch is incorrect",
                overallExplanation = explanation, overallConfidenceScore = 0.8,
            ),
            meta = null,
        )

    private fun prompt(id: String, text: String) = UserTextBlock(id, null, 0, null, text, null, null, null, null)

    private fun plan(id: String, vararg steps: Pair<String, String>) = tool(
        id, "update_plan",
        obj("plan" to JsonArray(steps.map { (step, status) -> obj("step" to JsonPrimitive(step), "status" to JsonPrimitive(status)) })),
    )

    private fun todos(id: String, vararg items: Pair<String, String>) = tool(
        id, "TodoWrite",
        obj("todos" to JsonArray(items.map { (content, status) -> obj("content" to JsonPrimitive(content), "status" to JsonPrimitive(status)) })),
    )

    private fun failingImageLoader(): coil.ImageLoader {
        // The reference hub's image endpoint answers 404 (web `fx-codex-generated-image`).
        val context: Context = ApplicationProvider.getApplicationContext()
        val request = okhttp3.Request.Builder().url("https://hub.invalid/api/sessions/x/generated-images/y").build()
        val response = okhttp3.Response.Builder().request(request).protocol(okhttp3.Protocol.HTTP_1_1).code(404).message("Not Found").build()
        return coil.ImageLoader.Builder(context)
            .components {
                add(coil.intercept.Interceptor { chain ->
                    coil.request.ErrorResult(drawable = null, request = chain.request, throwable = coil.network.HttpException(response))
                })
            }
            .build()
    }

    private fun mediaOf(loader: coil.ImageLoader) = ChatMedia(
        imageLoader = loader,
        generatedImageUrl = { imageId -> "https://hub.invalid/api/sessions/s1/generated-images/$imageId" },
    )

    private fun imageBlock() = GeneratedImageBlock(
        id = "m1", localId = null, createdAt = 0, invokedAt = null, imageId = "latency-chart",
        fileName = "latency-chart.png", mimeType = null, source = null, meta = null,
    )

    /** `/goal` as the reference hub's `fx-codex-thread-goal-updated` carries it. */
    private fun goalStatus() = SessionStatusData(
        goal = ThreadGoal(
            threadId = "t1", objective = "Ship the pagination fix", status = ThreadGoalStatus.ACTIVE, timeUsedSeconds = 42.0,
        ),
        tasks = listOf(
            TodoItem(content = "Reproduce the crash", status = "completed"),
            TodoItem(content = "Fix the null check in session list", status = "in_progress"),
            TodoItem(content = "Add a regression test", status = "pending"),
        ),
    )

    private fun reasoning(id: String) = AgentReasoningBlock(
        id = id, localId = null, createdAt = 0, invokedAt = null, meta = null,
        text = "Reconnect stampedes: if every client retries at once, a hub restart is followed by a thundering-herd of reconnects.",
    )

    /** A question whose turn is still running and has no answer yet (web `fx-permission-local-question-pending`). */
    private fun pendingQuestion(): ToolCallBlock {
        val block = previewToolCall("q1", "AskUserQuestion", state = ToolState.RUNNING)
        block.tool = block.tool.copy(
            input = obj(
                "questions" to JsonArray(
                    listOf(
                        obj(
                            "header" to JsonPrimitive("Database"),
                            "question" to JsonPrimitive("Which database?"),
                            "options" to JsonArray(
                                listOf("Postgres", "SQLite").map { option ->
                                    obj("label" to JsonPrimitive(option), "description" to JsonPrimitive(""))
                                },
                            ),
                        ),
                    ),
                ),
            ),
        )
        return block
    }

    // -------------------------------------------------------------- specimens --

    private fun compaction(theme: SpecimenTheme) {
        compose.setContent {
            Specimen(theme, margins = 12.dp) {
                Column {
                    AgentEventBlockView(compaction("c1", summary = "# Checkpoint\n\nSaved **answer**.", facts = mapOf("tokensBefore" to 145_000L, "estimatedTokensAfter" to 12_000L)))
                    AgentEventBlockView(compaction("c2", summary = "# Only a summary"))
                    AgentEventBlockView(compaction("c3", facts = mapOf("tokensBefore" to 90_000L, "tokensAfter" to 12_000L)))
                    AgentEventBlockView(compaction("c4"))
                }
            }
        }
        compose.captureSpecimen("chat-compaction", theme)
    }

    private fun groups(theme: SpecimenTheme) {
        compose.setContent {
            Specimen(theme, margins = 12.dp) {
                Column {
                    ToolGroupBlockView(groupOf(false, read("g1", "/repo/package.json"), search("g2", "name")), basePath = null, modifier = Modifier.padding(vertical = 4.dp))
                    ToolGroupBlockView(groupOf(true, read("g3", "/repo/package.json", "Inspect package.json"), search("g4", "name")), basePath = null, modifier = Modifier.padding(vertical = 4.dp))
                    ToolGroupBlockView(groupOf(false, unknown("o1"), unknown("o2")), basePath = null, modifier = Modifier.padding(vertical = 4.dp))
                }
            }
        }
        compose.captureSpecimen("chat-groups", theme)
    }

    private fun review(theme: SpecimenTheme) {
        compose.setContent {
            Specimen(theme, margins = 12.dp) {
                Column {
                    // As the thread gives it: an assistant message's root is inset 4px.
                    CodexReviewBlockView(reviewBlock("r1"), modifier = Modifier.padding(horizontal = 4.dp))
                    CodexReviewBlockView(reviewBlock("r2", findings = emptyList(), explanation = null), modifier = Modifier.padding(horizontal = 4.dp))
                }
            }
        }
        compose.captureSpecimen("chat-review", theme)
    }

    private fun lists(theme: SpecimenTheme) {
        compose.setContent {
            Specimen(theme, margins = 12.dp) {
                Column {
                    ToolCallBlockView(plan("p1", "Reproduce the crash" to "completed", "Fix the null check in session list" to "in_progress", "Add a regression test" to "pending"), basePath = null)
                    ToolCallBlockView(todos("t1", "Write the test" to "pending", "Run it" to "completed"), basePath = null)
                }
            }
        }
        compose.captureSpecimen("chat-lists", theme)
    }

    /** A generated image the hub cannot serve: the card's title and the unavailable line. */
    private fun media(theme: SpecimenTheme) {
        val loader = failingImageLoader()
        compose.setContent {
            CompositionLocalProvider(LocalChatMedia provides mediaOf(loader)) {
                Specimen(theme, margins = 12.dp) {
                    // As the transcript gives a tool-only message: 4px at either end.
                    GeneratedImageBlockView(imageBlock(), Modifier.padding(vertical = 4.dp))
                }
            }
        }
        compose.waitUntil(10_000) {
            compose.onAllNodes(hasText("HTTP 404", substring = true), useUnmergedTree = true).fetchSemanticsNodes().isNotEmpty()
        }
        compose.captureSpecimen("chat-media-unavailable", theme)
    }

    /** The session status of a `/goal` session, open. */
    private fun status(theme: SpecimenTheme) {
        compose.setContent {
            Specimen(theme, margins = 0.dp) { SessionStatusPanel(status = goalStatus()) }
        }
        compose.onNodeWithText(strings.getString(R.string.session_status_title), useUnmergedTree = true).performClick()
        compose.captureSpecimen("chat-status", theme)
    }

    private fun prompts(theme: SpecimenTheme) {
        compose.setContent {
            Specimen(theme, margins = 12.dp) {
                Column {
                    UserTextBlockView(prompt("u1", "/goal Ship the pagination fix"))
                    UserTextBlockView(prompt("u2", "/compact"))
                    UserTextBlockView(prompt("u3", "/plan make it fast\nand keep it so"))
                    UserTextBlockView(prompt("u4", "5 / 2 is 2.5, a/b stays"))
                }
            }
        }
        compose.captureSpecimen("chat-prompts", theme)
    }

    // ------------------------------------------------------------ the numbers --

    /**
     * `CompactSummaryCard` on the web's reference: a block at most 92% of the
     * row wide, centred, 4px under the message's padding; inside it 12px of
     * padding and a row — 📦 in a 15px box, "Context compacted" in medium,
     * the time, and a 14px chevron ending 13px from the card's right edge when
     * there is a summary to open.
     */
    @Test fun `the compaction card is centred at 92 percent of the row and opens its summary`() {
        compose.setContent {
            Specimen(SpecimenTheme.Light, margins = 12.dp) {
                Column { AgentEventBlockView(compaction("c1", summary = "# Checkpoint", facts = mapOf("tokensBefore" to 145_000L, "estimatedTokensAfter" to 12_000L))) }
            }
        }
        compose.waitForIdle()
        val card = rect("compaction-card-c1")
        val chevron = rect("compaction-chevron")
        near(20.dp + 4.dp, card.top, "the message's 4px above the card")
        assertTrue(abs(388.dp.value * 0.92f - card.w().value) < 0.5f, "92% of the 388px row: ${card.w()}")
        near(206.dp, card.midX(), "centred in the row")
        // The button is the header row, inside the card's padding — on the web
        // the `button` is the flex row; the summary under it is no part of it.
        val header = rect("compaction-header-c1")
        near(card.left + 1.dp + 12.dp, header.left, "12px in")
        near(card.top + 1.dp, header.top, "from the top of the padding")
        near(card.right - 1.dp - 12.dp, header.right, "12px in")
        near(header.top + 8.dp, textRect("Context compacted").top, "8px above the header's first line")
        near(card.bottom - 1.dp - 8.dp, header.bottom, "8px below it while the summary is closed")
        near(card.left + 1.dp + 12.dp + 15.dp + 6.dp, textRect("Context compacted").left, "border, padding, the emoji's box and 6px before the title")
        near(card.right - 13.dp, chevron.right, "the chevron 12px from the edge, inside its border")
        near(14.dp, chevron.w(), "a 14px chevron")
        near(card.midY(), chevron.midY(), "the chevron on the card's middle")
        compose.onNodeWithText("Checkpoint").assertDoesNotExist()
        compose.onNodeWithTag("compaction-header-c1", useUnmergedTree = true).assertHasClickAction().performClick()
        compose.onNodeWithText("Checkpoint").assertIsDisplayed()
        // The open summary is reading matter: a tap on it is not the button.
        compose.onNodeWithText("Checkpoint").performClick()
        compose.onNodeWithText("Checkpoint").assertIsDisplayed()
        // The header stays where it was, and is still the button.
        near(card.top + 1.dp, rect("compaction-header-c1").top, "the header does not move")
        compose.onNodeWithTag("compaction-header-c1", useUnmergedTree = true).performClick()
        compose.onNodeWithText("Checkpoint").assertDoesNotExist()
    }

    @Test fun `token facts alone make a card without a chevron, and neither makes the status line`() {
        var block by mutableStateOf(compaction("c1", facts = mapOf("tokensBefore" to 90_000L, "tokensAfter" to 12_000L)))
        compose.setContent {
            Specimen(SpecimenTheme.Light, margins = 12.dp) { Column { AgentEventBlockView(block) } }
        }
        compose.waitForIdle()
        compose.onNodeWithText("90,000 → 12,000 tokens", substring = true).assertIsDisplayed()
        compose.onNodeWithTag("compaction-header-c1", useUnmergedTree = true).assertHasNoClickAction()
        compose.onNodeWithTag("compaction-chevron").assertDoesNotExist()
        assertTrue(abs(388.dp.value * 0.92f - rect("compaction-card-c1").w().value) < 0.5f)
        compose.runOnIdle { block = compaction("c1", summary = " \n", facts = mapOf("tokensBefore" to -1L)) }
        compose.waitForIdle()
        compose.onNodeWithTag("compaction-card-c1").assertDoesNotExist()
        compose.onNodeWithText("Context compacted").assertIsDisplayed()
    }

    /**
     * `SystemStatusLine`: one centred row — the event's emoji in a 15px box,
     * the text 4px on, the time 4px on again — 4px under the message's
     * padding, as high as its 16px line.
     */
    @Test fun `a status line is one centred row of emoji, text and time`() {
        compose.setContent {
            Specimen(SpecimenTheme.Light, margins = 12.dp) {
                Column { AgentEventBlockView(event("e1", "type" to "error", "message" to "Agent process exited unexpectedly")) }
            }
        }
        compose.waitForIdle()
        val emoji = rect("status-emoji")
        val text = textRect("Agent process exited unexpectedly")
        val time = rect("status-time")
        near(20.dp + 4.dp, text.top, "4px above")
        near(16.dp, text.h(), "a 16px line")
        near(15.dp, emoji.w(), "the emoji's 15px box")
        near(emoji.right + 4.dp, text.left, "4px between the emoji and the text")
        near(text.right + 4.dp, time.left, "4px before the time")
        near(206.dp, (emoji.left + time.right) / 2, "centred in the row")
        near(text.midY(), time.midY(), "the time on the line's middle")
    }

    /**
     * A group card's header (`ToolGroupCard`): 8px above; 8px below a 20px
     * row when there is a badge; the chevron 12px in, the title 8px after it,
     * the badge 12px from the right edge. The card is the thread's whole width:
     * a message of nothing but tools is not inset.
     */
    @Test fun `a group card's header has the chevron, the title, the time and the badge of the web's`() {
        // Two searches: a detail line (so, a badge) and no file to count after it.
        val group = groupOf(false, search("g1", "name"), search("g2", "tailRevision"))
        compose.setContent {
            Specimen(SpecimenTheme.Light, margins = 12.dp) {
                ToolGroupBlockView(group, basePath = null, modifier = Modifier.padding(vertical = 4.dp))
            }
        }
        compose.waitForIdle()
        val header = rect("tool-group-header-${group.id}")
        val chevron = rect("tool-group-chevron")
        val badge = rect("tool-group-count-badge")
        near(20.dp + 4.dp, header.top, "the part's 4px above the card")
        near(36.dp, header.h(), "8px around a 20px row")
        near(12.dp, header.left, "out to the thread's margin")
        near(400.dp, header.right, "the thread's whole width")
        near(header.left + 12.dp, chevron.left, "the chevron 12px in")
        near(14.dp, chevron.w(), "a 14px chevron")
        near(header.midY(), chevron.midY(), "the chevron on the row's middle")
        near(chevron.right + 8.dp, textRect(strings.getString(R.string.chat_group_search_target, "name")).left, "the title 8px after the chevron")
        near(16.dp, textRect("2.6s").h(), "the time's 12/16 line")
        near(header.right - 12.dp, badge.right, "the badge 12px from the edge")
        near(20.dp, badge.h(), "a 20px badge")
        near(header.midY(), badge.midY(), "the badge on the row's middle")
        compose.onNodeWithTag("tool-group-row-g1").assertDoesNotExist()
        compose.onNodeWithTag("tool-group-header-${group.id}", useUnmergedTree = true).assertHasClickAction().performClick()
        compose.onNodeWithTag("tool-group-row-g1", useUnmergedTree = true).assertIsDisplayed()
        compose.onNodeWithTag("tool-group-header-${group.id}", useUnmergedTree = true).performClick()
        compose.onNodeWithTag("tool-group-row-g1").assertDoesNotExist()
    }

    @Test fun `a group with no detail line has no badge and 12px below its row, and one that starts open lists its tools`() {
        val plain = groupOf(false, unknown("o1"), unknown("o2"))
        val open = groupOf(true, read("g1", "/repo/package.json"), read("g2", "/repo/README.md"))
        compose.setContent {
            Specimen(SpecimenTheme.Light, margins = 12.dp) {
                Column {
                    ToolGroupBlockView(plain, basePath = null, modifier = Modifier.padding(vertical = 4.dp))
                    ToolGroupBlockView(open, basePath = null, modifier = Modifier.padding(vertical = 4.dp))
                }
            }
        }
        compose.waitForIdle()
        val plainHeader = rect("tool-group-header-${plain.id}")
        compose.onNodeWithText(strings.getString(R.string.chat_group_title)).assertIsDisplayed()
        // No badge in that header (the open group below has its own).
        compose.onAllNodes(
            androidx.compose.ui.test.hasTestTag("tool-group-badge") and
                androidx.compose.ui.test.hasAnyAncestor(androidx.compose.ui.test.hasTestTag("tool-group-header-" + plain.id)),
            useUnmergedTree = true,
        ).assertCountEquals(0)
        // No badge: the row is the title's own 17.5px line, 12px below it.
        near(8.dp + 17.5f.dp + 12.dp, plainHeader.h(), "the header without a badge")
        val openHeader = rect("tool-group-header-${open.id}")
        val row = rect("tool-group-row-g1")
        // (A row's tag marks its title: after the border's pixel, the 12px of `px-3`, the
        // 12px status icon, 12px, the tool's 14px glyph and 8px — and 8px of `py-2` above.)
        near(openHeader.bottom + 4.dp + 1.dp + 8.dp, row.top, "the rows 4px under the header")
        near(openHeader.left + 12.dp + 1.dp + 12.dp + 12.dp + 12.dp + 14.dp + 8.dp, row.left, "the title where the web's row puts it")
        near(20.dp, row.h(), "a read's title, one 14/20 line")
        val next = rect("tool-group-row-g2")
        near(row.bottom + 8.dp + 1.dp + 8.dp + 1.dp + 8.dp, next.top, "8px between rows")
    }

    /**
     * `CodexReviewCard` on the web's reference: inset 8px in all (a message's
     * 4px and its own 4px), 4px under the message's padding; a header 39px
     * tall — 12px in, "Codex review" and two bordered badges 22px tall, 8px
     * apart, over a divider — and a body 12px in.
     */
    @Test fun `the review card has the web's header, badges and finding`() {
        compose.setContent {
            Specimen(SpecimenTheme.Light, margins = 12.dp) {
                CodexReviewBlockView(reviewBlock("r1"), modifier = Modifier.padding(horizontal = 4.dp))
            }
        }
        compose.waitForIdle()
        val card = rect("review-card-r1")
        val title = textRect("Codex review")
        val verdict = textRect("patch is incorrect")
        val confidence = textRect("80%")
        val explanation = textRect("The message-sending feature retains long-lived sockets but does not fully manage their lifecycle.")
        val count = textRect(strings.getString(R.string.chat_review_findings_one))
        val item = rect("review-finding")
        near(20.dp + 4.dp, card.top, "the card's own 4px above")
        // `my-1`: above and below only; at the sides the message's own 4px is all there is.
        near(12.dp + 4.dp, card.left, "inset 4px")
        near(400.dp - 4.dp, card.right, "inset 4px")
        near(card.left + 1.dp + 12.dp, title.left, "the title 12px in")
        near(card.top + 1.dp + 8.dp + 1.dp, title.top, "the title centred in the badge's 22px")
        near(20.dp, title.h(), "a 14/20 title")
        // (The measured nodes are the badges' text: 3px in — the border's pixel and 2px of padding.)
        near(16.dp, verdict.h(), "an 11/16 line")
        near(card.top + 1.dp + 8.dp, verdict.top - 3.dp, "8px above the badges")
        near(verdict.right + 7.dp + 8.dp, confidence.left - 7.dp, "8px between the badges")
        near(card.right - 1.dp - 12.dp, confidence.right + 7.dp, "12px from the edge")
        near(card.top + 1.dp + 39.dp + 12.dp, explanation.top, "the explanation 12px under the 39px header")
        // (Two lines of it fit the card on this font; each is a whole 24px line.)
        near(48.dp, explanation.h(), "two 14/24 lines")
        near(explanation.bottom + 12.dp, count.top, "the count 12px under the explanation")
        // (The finding's tag marks its content: 8px under the count, then the
        // finding's own border and its 12px of padding.)
        near(count.bottom + 8.dp + 1.dp + 12.dp, item.top, "the finding 8px under the count")
        near(card.left + 1.dp + 12.dp + 1.dp + 12.dp, item.left, "the finding 12px in")
        near(card.right - 1.dp - 12.dp - 1.dp - 12.dp, item.right, "the finding 12px in")
        // `mt-2 flex flex-wrap gap-x-3 gap-y-1 text-xs leading-5`: two 12/20 lines.
        val location = textRect("/repo/hub/src/pairing/manager.ts:1614-1619")
        val confidenceLine = textRect(strings.getString(R.string.chat_review_confidence, "82%"))
        near(item.top + 48.dp + 8.dp + 24.dp + 8.dp, location.top, "the location 8px under the body")
        near(20.dp, location.h(), "a 12/20 line")
        // Neither fits beside the other in the finding's width: the confidence wraps under the location, 4px below.
        near(location.left, confidenceLine.left, "the confidence wraps under the location")
        near(location.bottom + 4.dp, confidenceLine.top, "4px below it (`gap-y-1`)")
        near(20.dp, confidenceLine.h(), "a 12/20 line")
        near(item.bottom + 12.dp + 1.dp + 12.dp + 1.dp, card.bottom, "the finding's 12px and border, the body's 12px, the card's border")
    }

    /**
     * `GeneratedImageCard` for an image the hub answers 404 (web
     * `fx-codex-generated-image`): a card 92% of the row wide at its start;
     * 13px in, a 12/16 medium title in the hint color; 8px under it the
     * unavailable line at 14/20 with the status as the web's loader reports
     * it; 13px above the card's end.
     */
    @Test fun `an image that cannot load says so under its title`() {
        val loader = failingImageLoader()
        var view: View? = null
        compose.setContent {
            CompositionLocalProvider(LocalChatMedia provides mediaOf(loader)) {
                Specimen(SpecimenTheme.Light, margins = 12.dp) {
                    Box(Modifier.fillMaxWidth().testTag("stage")) {
                        GeneratedImageBlockView(imageBlock(), Modifier.padding(vertical = 4.dp))
                    }
                }
            }
            view = LocalView.current
        }
        compose.waitUntil(10_000) {
            compose.onAllNodes(hasText("HTTP 404", substring = true), useUnmergedTree = true).fetchSemanticsNodes().isNotEmpty()
        }
        val title = one("latency-chart.png")
        val line = one("HTTP 404")
        // The card's fill along the title's middle: from the thread's edge to 92% of the row.
        val bitmap = compose.pixelsOf(view!!, "stage")
        val row = ((title.midY().value - 20.dp.value) * 3f).toInt().coerceIn(0, bitmap.height - 1)
        val fill = HapiTokensLight.toolCardBg.toArgb()
        var left = -1
        var right = -1
        for (x in 0 until bitmap.width) {
            if (sameInk(bitmap.getPixel(x, row), fill, 2)) {
                if (left < 0) left = x
                right = x
            }
        }
        // (The stage begins at the thread's edge; the card's 1px border comes first.)
        assertTrue(left in 2..4, "the card starts at the thread's edge, under its border: $left px")
        assertTrue(
            abs((right + 3 + 1) - 388.dp.value * 0.92f * 3f) <= 1.5f,
            "the card ends at 92% of the row: ${right + 4} px",
        )
        near(12.dp + 1.dp + 12.dp, title.left, "the title 13px in")
        near(20.dp + 4.dp + 1.dp + 12.dp, title.top, "13px under the card's top")
        near(16.dp, title.h(), "a 12/16 title")
        near(title.bottom + 8.dp, line.top, "the line 8px under the title (`mb-2`)")
        near(25.dp, line.left, "the line where the title starts")
        near(20.dp, line.h(), "a 14/20 line")
    }

    /**
     * `SessionStatusPanel` on the web's reference (`fx-codex-thread-goal-updated`):
     * a 6px-cornered box 12px in from the sides with a hairline border; its
     * line 12px in and 8px under reads "Session status" at 12/16 semibold with
     * a 10px `▼` at the other end; open, a rule, then 10px under it the goal
     * under an 11px semibold upper-case heading — the objective at 14/20 and
     * 2px under it the status and the time at 12/16.
     */
    @Test fun `the session status is the web's box over the thread`() {
        compose.setContent {
            Specimen(SpecimenTheme.Light, margins = 0.dp) { SessionStatusPanel(status = goalStatus()) }
        }
        compose.waitForIdle()
        val title = one(strings.getString(R.string.session_status_title))
        val marker = one("▼")
        // The panel pads 12 at the sides and the top; the box is 1 + 32 + 1 tall while closed.
        val boxTop = 20.dp + 12.dp
        near(12.dp + 1.dp + 12.dp, title.left, "12px in")
        near(boxTop + 1.dp + 8.dp, title.top, "8px under the top")
        near(16.dp, title.h(), "a 12/16 title")
        near(400.dp - 1.dp - 12.dp, marker.right, "the marker at the other end, 12px in")
        compose.onNodeWithText(strings.getString(R.string.session_status_title), useUnmergedTree = true).performClick()
        val heading = one(strings.getString(R.string.session_status_goal).uppercase())
        val objective = one("Ship the pagination fix")
        val state = one(strings.getString(R.string.session_status_goal_active) + " · 42.0s")
        // (1) the top border, 32 the line, (1) the rule, then 10.
        near(boxTop + 1.dp + 32.dp + 1.dp + 10.dp, heading.top, "the heading 10px under the rule")
        near(16.5.dp, heading.h(), "an 11/16.5 heading")
        near(25.dp, heading.left, "the section 12px in")
        near(heading.bottom + 4.dp, objective.top, "the objective 4px under the heading (`mb-1`)")
        near(20.dp, objective.h(), "a 14/20 line")
        near(objective.bottom + 2.dp, state.top, "the state 2px under it (`mt-0.5`)")
        near(16.dp, state.h(), "a 12/16 line")
        // The tasks come 12px under the goal: their heading, then the list —
        // its 14px mark and 5px before the first item's 14/20 line.
        val tasks = one(strings.getString(R.string.session_status_tasks).uppercase() + " · 1/3")
        near(state.bottom + 12.dp, tasks.top, "the tasks' heading 12px under the goal")
        val firstTask = one("Reproduce the crash")
        near(tasks.bottom + 4.dp, firstTask.top, "the first item 4px under the heading")
        near(20.dp, firstTask.h(), "a 14/20 item")
        near(25.dp + 18.dp, firstTask.left, "the mark and 5px before the item")
    }

    /**
     * `ReasoningGroup` (`aui-reasoning-group my-3`, web
     * `fx-claude-thinking-block`): 12px above the card and 12px below it; open,
     * the text is 13px under the line (a 1px rule and 12px), in the foreground
     * color like any other prose.
     */
    @Test fun `the reasoning card keeps 12px above and below it and opens under a rule`() {
        var view: View? = null
        compose.setContent {
            CompositionLocalProvider(LocalChatSettings provides ChatSettings(reasoningCollapsed = true)) {
                Specimen(SpecimenTheme.Light, margins = 12.dp) {
                    Column {
                        AgentReasoningBlockView(reasoning("r1"))
                        Text(
                            "Jitter desynchronizes clients so a hub restart does not trigger a thundering-herd.",
                            modifier = Modifier.testTag("after"),
                        )
                    }
                }
            }
            view = LocalView.current
        }
        compose.waitForIdle()
        val card = rect("reasoning-card")
        val toggle = rect("reasoning-toggle")
        val after = rect("after")
        // The card's tag is on the box that carries the margin.
        near(20.dp, card.top, "the box begins with the thread")
        near(card.top + 12.dp, toggle.top, "12px of margin above the card's line")
        near(36.dp, toggle.h(), "10 + 16 + 10")
        near(12.dp, card.bottom - toggle.bottom, "12px of margin under it")
        near(card.bottom, after.top, "what follows starts at the box's end")
        compose.onNodeWithTag("reasoning-toggle", useUnmergedTree = true).performClick()
        val body = rect("reasoning-body")
        val text = one("Reconnect stampedes")
        near(toggle.bottom, body.top, "the body begins where the line ends")
        near(toggle.bottom + 1.dp + 12.dp, text.top, "the rule's pixel, then 12px (a first paragraph has no top margin)")
        assertTrue(abs((text.h().value * 3f) % 28f) <= 1f, "whole 15/28 lines: ${text.h()}")
        near(26.dp, text.left, "14px in from the card's edge (12 + 14)")
        val ink = compose.pixelsOf(view!!, "reasoning-body")
        val pixels = IntArray(ink.width * ink.height).also { ink.getPixels(it, 0, ink.width, 0, 0, ink.width, ink.height) }
        val foreground = HapiTokensLight.fg.toArgb()
        val hint = HapiTokensLight.hint.toArgb()
        val inForeground = pixels.count { sameInk(it, foreground, 24) }
        val inHint = pixels.count { sameInk(it, hint, 12) }
        assertTrue(inForeground > 400, "the text is in the foreground color: $inForeground px")
        assertTrue(inHint * 20 < inForeground, "not in the hint color: $inHint px against $inForeground")
    }

    /** A question nothing has answered yet is the web's closed card (`fx-permission-local-question-pending`): its summary, 8px under the detail line, and no room kept below. */
    @Test fun `a pending question leaves no empty room under its summary`() {
        compose.setContent {
            Specimen(SpecimenTheme.Light, margins = 12.dp) {
                ToolCallBlockView(pendingQuestion(), basePath = null, modifier = Modifier.testTag("question-card"))
            }
        }
        compose.waitForIdle()
        val card = rect("question-card")
        val subtitle = one("Which database?")
        near(20.dp, card.top, "the card at the specimen's top")
        near(20.dp + 12.dp, one("Database").top, "the title 12px under the card's top")
        near(24.dp, subtitle.left, "the detail line from the column's start")
        near(16.dp, subtitle.h(), "a 12/16 line")
        // `p-3 pb-2`: 8px under the detail line and nothing after it.
        near(subtitle.bottom + 8.dp, card.bottom, "8px under the detail line")
        near(57.5.dp, card.h(), "12 + 17.5 + 4 + 16 + 8")
    }

    /**
     * The web's `break-words`: Chrome never ends a line after a `/`, so a path
     * in a tool card's title is one word, cut where it stops fitting (measured
     * in the web's engine with `webref/linebreak-probe.cjs`); Android's line
     * breaker ends a line after every slash.
     */
    @Test fun `a path in a tool card title is one word`() {
        val path = "/repo/hub/migrations/0007_add_index.sql"
        assertEquals("README.md", unbrokenPaths("README.md"), "no slash, nothing to join")
        assertEquals("/\u2060a/\u2060b/\u2060c", unbrokenPaths("/a/b/c"))
        var lines: List<String> = emptyList()
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false, oled = false) {
                Surface {
                    Text(
                        unbrokenPaths(path),
                        style = MaterialTheme.typography.bodyMedium.copy(lineHeight = 17.5.sp, fontWeight = FontWeight.Medium),
                        onTextLayout = { result ->
                            // The joiners are invisible; read the lines without them.
                            lines = (0 until result.lineCount).map {
                                result.layoutInput.text.subSequence(result.getLineStart(it), result.getLineEnd(it)).toString().replace("\u2060", "")
                            }
                        },
                        modifier = Modifier.width(210.dp),
                    )
                }
            }
        }
        compose.waitForIdle()
        // Roboto at 14px in 210px: the slash is never where it breaks.
        assertEquals(listOf("/repo/hub/migrations/0007_add", "_index.sql"), lines)
    }

    /** The one node whose text contains [part], as a box. */
    private fun one(part: String): DpRect =
        compose.onAllNodes(hasText(part, substring = true), useUnmergedTree = true).fetchSemanticsNodes().single().box()

    private fun SemanticsNode.box(): DpRect = with(compose.density) {
        DpRect(boundsInRoot.left.toDp(), boundsInRoot.top.toDp(), boundsInRoot.right.toDp(), boundsInRoot.bottom.toDp())
    }

    private fun sameInk(pixel: Int, colour: Int, tolerance: Int): Boolean =
        listOf(16, 8, 0).all { shift -> abs(((pixel shr shift) and 0xFF) - ((colour shr shift) and 0xFF)) <= tolerance }


    @Test fun `a to-do or plan card counts its items in English and shows them in the card`() {
        compose.setContent {
            Specimen(SpecimenTheme.Light, margins = 12.dp) {
                ToolCallBlockView(
                    plan("p1", "Reproduce the crash" to "completed", "Fix the null check in session list" to "in_progress", "Add a regression test" to "pending"),
                    basePath = null,
                )
            }
        }
        compose.waitForIdle()
        compose.onNodeWithText("Plan").assertIsDisplayed()
        compose.onNodeWithText("3 steps").assertIsDisplayed()
        val first = textRect("Reproduce the crash")
        val second = textRect("Fix the null check in session list")
        val third = textRect("Add a regression test")
        near(20.dp, first.h(), "a 14/20 line")
        near(first.bottom + 4.dp, second.top, "4px between items")
        near(second.bottom + 4.dp, third.top, "4px between items")
        // No "input" and "result" sections around it: the checklist is the body.
        compose.onNodeWithText(strings.getString(R.string.settings_usage_input), useUnmergedTree = true).assertDoesNotExist()
    }

    /**
     * `DirectiveChip` on the web's reference: inside the bubble's 16px, 23px
     * tall — a 14px sparkle 8px in, the command's name 3px after it — and the
     * prompt's words 4px after the chip, on the same line.
     */
    @Test fun `a prompt's leading command is a chip before its words`() {
        compose.setContent {
            Specimen(SpecimenTheme.Light, margins = 12.dp) {
                Column {
                    UserTextBlockView(prompt("u1", "/goal Ship the pagination fix"))
                    UserTextBlockView(prompt("u2", "/compact"))
                    UserTextBlockView(prompt("u3", "/plan make it fast\nand keep it so"))
                }
            }
        }
        compose.waitForIdle()
        val bubbles = compose.onAllNodesWithTag("chat-user-bubble", useUnmergedTree = true).fetchSemanticsNodes().map { it.boundsInRoot.toDpRect() }
        assertEquals(3, bubbles.size)
        val chip = chipPart("/goal", "directive-chip")
        val sparkle = chipPart("/goal", "directive-sparkle")
        val label = chipPart("/goal", "directive-label")
        val words = textRect("Ship the pagination fix")
        near(bubbles[0].left + 16.dp, chip.left, "16px in")
        near(23.dp, chip.h(), "a 23px chip")
        near(chip.left + 8.dp, sparkle.left, "the sparkle 8px in")
        near(13.8.dp, sparkle.w(), "a 14px sparkle (0.92em of 15px)")
        near(sparkle.right + 3.2.dp, label.left, "the name 3px after the sparkle")
        near(label.right + 8.dp, chip.right, "8px out")
        near(chip.right + 4.dp, words.left, "the words 4px after the chip")
        near(words.midY(), chip.midY(), "the chip on the line's middle")
        // A command on its own is the whole bubble, 16px around it.
        val alone = chipPart("/compact", "directive-chip")
        near(bubbles[1].left + 16.dp, alone.left, "16px in")
        near(bubbles[1].right - 16.dp, alone.right, "16px from the other side")
        compose.onNodeWithText("compact").assertIsDisplayed()
        compose.onNodeWithText("/compact").assertDoesNotExist()
        // Words on more than one line go under the chip, 8px below it.
        val stacked = chipPart("/plan", "directive-chip")
        near(stacked.bottom + 8.dp, textRect("make it fast", substring = true).top, "8px under the chip")
    }

    /** A part of the chip for [value]: the chip, its sparkle or its name. */
    private fun chipPart(value: String, tag: String): DpRect = with(compose.density) {
        val ofThisChip = androidx.compose.ui.test.hasContentDescription(value)
        val within = if (tag == "directive-chip") ofThisChip else androidx.compose.ui.test.hasAnyAncestor(ofThisChip)
        compose.onNode(androidx.compose.ui.test.hasTestTag(tag) and within, useUnmergedTree = true)
            .fetchSemanticsNode().boundsInRoot.toDpRect()
    }
}
