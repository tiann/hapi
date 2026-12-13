package app.hapi.companion.feature.chat.blocks

import androidx.compose.material3.Surface
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onAllNodesWithTag
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithTag
import app.hapi.companion.ui.theme.HapiTheme
import app.hapi.protocol.chat.ChatToolCall
import app.hapi.protocol.chat.ToolState
import app.hapi.protocol.wire.HapiJson
import kotlinx.serialization.json.JsonPrimitive
import kotlin.test.Test
import kotlin.test.assertEquals
import org.junit.Rule
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/**
 * What the inspector actually draws for a command's two streams and for a file
 * read (web `_results.tsx`: `BashResultView` :529-539, `ReadResultView`
 * :669-711): stdout and stderr as two labelled blocks under the exit pill, and
 * the read's basename above its "File content" block.
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "en-rUS-w412dp-h915dp-xxhdpi")
class ToolResultStreamsTest {
    @get:Rule val compose = createComposeRule()

    private fun tool(name: String, result: String, nativeKind: String? = null) = ChatToolCall(
        id = "t-$name",
        name = name,
        state = ToolState.COMPLETED,
        input = HapiJson.parseToJsonElement("""{"file_path":"/workspace/src/main.kt"}"""),
        createdAt = 0,
        description = null,
        nativeKind = nativeKind,
        result = HapiJson.parseToJsonElement(result),
    )

    /** The body parses off the main thread, as the card does: give it a moment, then drain the looper. */
    private fun show(tool: ChatToolCall) {
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false, oled = false) {
                Surface { ToolCallBody(tool, basePath = "/workspace", showSourceToggle = false) }
            }
        }
        compose.waitForIdle()
        Thread.sleep(400)
        compose.waitForIdle()
    }

    private fun count(text: String) = compose.onAllNodesWithText(text, substring = false).fetchSemanticsNodes().size

    @Test
    fun `a command result keeps its streams apart under the exit pill`() {
        show(tool("bash", """{"stdout":"hello out\n","stderr":"careful\n","exit_code":3}"""))
        compose.onNodeWithTag("tool-result-pill").assertExists()
        assertEquals(1, count("exit 3"))
        // CodeBlock labels are uppercased ("stdout" arrives as the block's title).
        assertEquals(1, count("STDOUT"))
        assertEquals(1, count("STDERR"))
        assertEquals(1, count("hello out"))
        assertEquals(1, count("careful"))
    }

    @Test
    fun `a read shows its basename above the file content block`() {
        show(tool("read", """{"file":{"filePath":"/workspace/src/main.kt","content":"50: val a = 1"}}""", nativeKind = "agy-numbered-read"))
        compose.onNodeWithTag("tool-read-path").assertExists()
        assertEquals(1, count("main.kt"))
        assertEquals(1, count("FILE CONTENT"))
        // The agy numbering is stripped, so the code line itself is unprefixed.
        assertEquals(1, compose.onAllNodesWithText("val a = 1", substring = true).fetchSemanticsNodes().size)
    }

    @Test
    fun `a plain string result keeps the terminal path`() {
        show(ChatToolCall(
            id = "t-raw",
            name = "bash",
            state = ToolState.COMPLETED,
            input = JsonPrimitive("printf done"),
            createdAt = 0,
            description = null,
            result = JsonPrimitive("raw terminal line\n"),
        ))
        assertEquals(0, compose.onAllNodesWithTag("tool-result-pill").fetchSemanticsNodes().size)
        assertEquals(1, compose.onAllNodesWithText("raw terminal line", substring = true).fetchSemanticsNodes().size)
    }
}
