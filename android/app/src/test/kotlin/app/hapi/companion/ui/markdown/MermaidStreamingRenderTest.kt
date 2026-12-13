package app.hapi.companion.ui.markdown

import android.app.Application
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.ui.test.assertCountEquals
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onAllNodesWithContentDescription
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithText
import app.hapi.companion.ui.theme.HapiTheme
import kotlin.test.Test
import org.junit.Rule
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/**
 * The streaming guard where it is wired, not just where it is decided (P7a):
 * the markdown pass hands [MermaidDiagramView] the live tail's unclosed fence,
 * and that block draws its source alone — no diagram surface (the mermaid view
 * names itself after its code) and none of the failure notice a parse error
 * would carry. The same fence, once it closed, is a diagram block again.
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "en-rUS-w412dp-h900dp", application = Application::class)
class MermaidStreamingRenderTest {

    @get:Rule val compose = createComposeRule()

    private val source = "graph TD\nA --> B"

    private fun mount(text: String, streaming: MarkdownStreaming) {
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                CompositionLocalProvider(LocalMarkdownStreaming provides streaming) {
                    Markdown(text)
                }
            }
        }
    }

    /** The mermaid view describes itself with its own source (`MermaidDiagramView`). */
    private fun diagramSurfaces() = compose.onAllNodesWithContentDescription(source, useUnmergedTree = true)

    @Test
    fun `a live unclosed fence shows its source and no failure notice`() {
        mount("```mermaid\n$source", MarkdownStreaming(isStreaming = true, hasUnclosedFence = true))

        // The raw source stands where the diagram would be — the block's exit.
        compose.onNodeWithText(source).assertExists()
        // Nothing was asked of mermaid, so there is no reason to report.
        compose.onAllNodesWithText("Could not render diagram.").assertCountEquals(0)
        // And no diagram went up: the WebView is not even created.
        diagramSurfaces().assertCountEquals(0)
    }

    @Test
    fun `the same fence, closed, is handed to the diagram again`() {
        mount("```mermaid\n$source\n```", MarkdownStreaming(isStreaming = true, hasUnclosedFence = false))

        // The guard is not holding it: the mermaid view is composed (its source
        // fallback stays until the document answers, as it always has).
        diagramSurfaces().assertCountEquals(1)
    }
}
