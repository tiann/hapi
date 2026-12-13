package app.hapi.companion.feature.chat.blocks

import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.material3.Surface
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.ui.Modifier
import androidx.compose.ui.test.assertCountEquals
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onAllNodesWithTag
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.performClick
import app.hapi.companion.feature.chat.ChatInspectionActions
import app.hapi.companion.feature.chat.LocalChatInspection
import app.hapi.companion.ui.theme.HapiTheme
import app.hapi.protocol.chat.ChatToolCall
import app.hapi.protocol.chat.ToolCallBlock
import app.hapi.protocol.chat.ToolState
import app.hapi.protocol.wire.HapiJson
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlinx.serialization.json.JsonElement
import org.junit.Rule
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/**
 * P6t B — a Codex patch/diff that fits stays in its card (web
 * `CodexPatchView` / `CodexDiffCompactView`), drawn by the shared `DiffView`;
 * one at or past the fold threshold is left to the details page, whose own row
 * says so. A tap on the drawn diff is a tap on the diff — never a door into
 * the details page.
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "en-rUS-w412dp-h915dp-xxhdpi")
class P6tInlineDiffTest {
    @get:Rule val compose = createComposeRule()

    private fun json(raw: String): JsonElement = HapiJson.parseToJsonElement(raw)

    /** A unified diff of [lines] added lines and one unchanged one, under `--- / +++` headers. */
    private fun unifiedDiff(lines: Int): String = buildString {
        append("--- a/app/Foo.kt\n")
        append("+++ b/app/Foo.kt\n")
        append("@@ -1,1 +1,$lines @@\n")
        repeat(lines) { append("+line ").append(it).append('\n') }
        append(" same\n")
    }

    private fun patchInput(diff: String): JsonElement = json(
        """{"changes":[{"path":"app/Foo.kt","type":"update","unified_diff":${quote(diff)}}]}""",
    )

    private fun quote(raw: String): String = buildString {
        append('"')
        for (char in raw) {
            when (char) {
                '"' -> append("\\\"")
                '\\' -> append("\\\\")
                '\n' -> append("\\n")
                else -> append(char)
            }
        }
        append('"')
    }

    private fun call(name: String, input: JsonElement?): ChatToolCall = ChatToolCall(
        id = "tool-$name",
        name = name,
        state = ToolState.COMPLETED,
        input = input,
        createdAt = 0,
        description = null,
    )

    private class RecordingInspection : ChatInspectionActions {
        val opened = mutableListOf<String>()
        override fun openTool(id: String) { opened += id }
        override fun openGroup(id: String) {}
        override fun openMessage(id: String) {}
    }

    private val inspection = RecordingInspection()

    private fun card(tool: ChatToolCall) {
        val block = ToolCallBlock(
            id = "block-1",
            localId = null,
            createdAt = 0,
            invokedAt = null,
            tool = tool,
            children = emptyList(),
            meta = null,
        )
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false, oled = false) {
                CompositionLocalProvider(LocalChatInspection provides inspection) {
                    Surface(Modifier.fillMaxWidth()) {
                        ToolCallBlockView(block = block, basePath = null)
                    }
                }
            }
        }
        compose.waitForIdle()
        Thread.sleep(200)
        compose.waitForIdle()
    }

    // ------------------------------------------------------- the threshold --

    @Test
    fun `a diff folds at two thousand characters or fifty lines`() {
        assertTrue(diffFitsInline(unifiedDiff(lines = 10)))
        // Headers and the hunk line count: this document is 44 lines.
        assertTrue(diffFitsInline(unifiedDiff(lines = 40)), "under fifty lines still fits")
        assertFalse(diffFitsInline(unifiedDiff(lines = 60)))

        val atChars = "x".repeat(INLINE_DIFF_MAX_CHARS)
        val underChars = "x".repeat(INLINE_DIFF_MAX_CHARS - 1)
        assertTrue(diffFitsInline(underChars))
        assertFalse(diffFitsInline(atChars), "2000 characters is the fold")

        val atLines = "x\n".repeat(INLINE_DIFF_MAX_LINES) // fifty lines
        val underLines = "x\n".repeat(INLINE_DIFF_MAX_LINES - 1)
        assertFalse(diffFitsInline(atLines), "50 lines is the fold")
        assertTrue(diffFitsInline(underLines))
    }

    // ---------------------------------------------------------- the preview --

    @Test
    fun `the patch and the diff both carry their files to the card`() {
        val patch = toolDiffPreview(call("CodexPatch", patchInput(unifiedDiff(lines = 6))))
        assertNotNull(patch)
        assertFalse(patch.folded)
        assertEquals(listOf("app/Foo.kt"), patch.files.map { it.displayPath })

        val diff = toolDiffPreview(
            call("CodexDiff", json("""{"unified_diff":${quote(unifiedDiff(lines = 6))}}""")),
        )
        assertNotNull(diff)
        assertFalse(diff.folded)
        assertEquals(1, diff.files.size)

        // `functions.apply_patch` is the hub's name for the same call.
        assertNotNull(toolDiffPreview(call("functions.apply_patch", patchInput(unifiedDiff(lines = 3)))))
        // A call that carries no diff at all asks for nothing new in its card.
        assertNull(toolDiffPreview(call("Bash", json("""{"command":"ls"}"""))))
    }

    @Test
    fun `a large diff is folded and its card says where it went`() {
        val folded = toolDiffPreview(call("CodexPatch", patchInput(unifiedDiff(lines = 60))))
        assertNotNull(folded)
        assertTrue(folded.folded)
        assertTrue(folded.files.isEmpty(), "a folded diff draws nothing in the card")

        val wide = toolDiffPreview(call("CodexDiff", json("""{"unified_diff":${quote("x".repeat(2_100))}}""")))
        assertNotNull(wide)
        assertTrue(wide.folded)
    }

    // ------------------------------------------------------------ the card --

    @Test
    fun `a small diff is drawn in the card and a tap on it opens nothing`() {
        card(call("CodexPatch", patchInput(unifiedDiff(lines = 6))))
        compose.onAllNodesWithTag("tool-inline-diff").assertCountEquals(1)
        compose.onAllNodesWithTag("tool-inline-diff-fold").assertCountEquals(0)

        // The diff is the card's body, not its header: tapping it stays here.
        compose.onNodeWithTag("tool-inline-diff").performClick()
        compose.waitForIdle()
        assertTrue(inspection.opened.isEmpty(), "a tap on the diff is not a tap into the details page")
    }

    @Test
    fun `a large diff is folded and its row opens the details page`() {
        card(call("CodexPatch", patchInput(unifiedDiff(lines = 60))))
        compose.onAllNodesWithTag("tool-inline-diff").assertCountEquals(0)
        compose.onNodeWithTag("tool-inline-diff-fold").performClick()
        compose.waitForIdle()
        assertEquals(listOf("block-1"), inspection.opened)
    }

    @Test
    fun `a codex diff of a few lines is drawn inline too`() {
        card(call("CodexDiff", json("""{"unified_diff":${quote(unifiedDiff(lines = 4))}}""")))
        compose.onAllNodesWithTag("tool-inline-diff").assertCountEquals(1)
        assertTrue(inspection.opened.isEmpty())
    }
}
