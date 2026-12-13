package app.hapi.companion.feature.chat.blocks

import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.material3.Surface
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.getOrNull
import androidx.compose.ui.test.assertHasClickAction
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onAllNodesWithTag
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performTouchInput
import androidx.compose.ui.unit.dp
import app.hapi.companion.feature.chat.ChatInspectionActions
import app.hapi.companion.feature.chat.LocalChatInspection
import app.hapi.companion.ui.theme.HapiTheme
import app.hapi.protocol.chat.ToolGroupBlock
import app.hapi.protocol.chat.ToolGroupingOptions
import app.hapi.protocol.chat.buildVisibleChatBlocks
import kotlin.test.assertEquals
import kotlin.test.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/**
 * P7c: pressing a row of an opened command group — the terminal card that
 * aggregates several calls — marks a rounded, inset shape, not a rectangle.
 *
 * The row is a rounded card with a hairline border (`rounded-[16px]`). Its
 * `clickable` used to sit *above* the Surface that draws that corner, so the
 * indication it drew was clipped by nothing: a square ripple over a rounded row,
 * running out past the border. The press now belongs to the row inside the card:
 * the shape follows the card's corner a hair inside its hairline, and pressing
 * changes no geometry at all.
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "en-rUS-w412dp-h915dp-xxhdpi")
class ToolGroupRowPressTest {

    @get:Rule val compose = createComposeRule()

    private val opened = mutableListOf<String>()

    private fun group(): ToolGroupBlock {
        val tools = listOf(
            previewToolCall("g1", "Bash", input = mapOf("command" to "bun test")),
            previewToolCall("g2", "Bash", input = mapOf("command" to "bun run build")),
            previewToolCall("g3", "Bash", input = mapOf("command" to "git status")),
        )
        return buildVisibleChatBlocks(tools, ToolGroupingOptions(hasMoreMessages = false))
            .filterIsInstance<ToolGroupBlock>()
            .first()
    }

    /** Mounts the group and opens it, so its rows are on screen. */
    private fun mountOpened() {
        val block = group()
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false, oled = false) {
                Surface {
                    CompositionLocalProvider(
                        LocalChatInspection provides object : ChatInspectionActions {
                            override fun openTool(id: String) {
                                opened += id
                            }

                            override fun openGroup(id: String) = Unit

                            override fun openMessage(id: String) = Unit
                        },
                    ) {
                        Box(Modifier.fillMaxWidth()) {
                            ToolGroupBlockView(block, basePath = null)
                        }
                    }
                }
            }
        }
        compose.waitForIdle()
        // A default-closed group opens with one tap on its header, exactly as the
        // reader would open it.
        if (compose.onAllNodesWithTag("tool-group-row-press-g1").fetchSemanticsNodes().isEmpty()) {
            compose.onNodeWithTag("tool-group-header-${block.id}").performClick()
            compose.waitForIdle()
        }
    }

    @Test
    fun `a row of an opened group is pressable and opens its tool`() {
        mountOpened()
        val row = compose.onNodeWithTag("tool-group-row-press-g2")
        row.assertHasClickAction()
        row.performClick()
        compose.waitForIdle()
        assertEquals(listOf("g2"), opened)
    }

    @Test
    fun `pressing a row does not change its geometry`() {
        mountOpened()
        val row = compose.onNodeWithTag("tool-group-row-press-g1")
        val before = row.fetchSemanticsNode().boundsInRoot
        row.performTouchInput { down(center) }
        val pressed = compose.onNodeWithTag("tool-group-row-press-g1").fetchSemanticsNode().boundsInRoot
        compose.onNodeWithTag("tool-group-row-press-g1").performTouchInput { up() }
        val after = compose.onNodeWithTag("tool-group-row-press-g1").fetchSemanticsNode().boundsInRoot
        // "按压不变形": the press is paint only, never a size or offset change.
        assertEquals(before.left, pressed.left)
        assertEquals(before.top, pressed.top)
        assertEquals(before.width, pressed.width)
        assertEquals(before.height, pressed.height)
        assertEquals(before, after)
    }

    @Test
    fun `the press shape follows the card's corner, a hair inside its border`() {
        // 16dp card, 1dp hairline: the indication's corner is one dp smaller, so
        // it never paints over the border it sits inside.
        assertEquals(16.dp, ToolGroupRowRadius)
        assertEquals(15.dp, ToolGroupRowPressRadius, "one dp inside the card's own corner")
        assertEquals(ToolGroupRowRadius - 1.dp, ToolGroupRowPressRadius)
        assertTrue(ToolGroupRowPressRadius > 0.dp, "a rounded press, never a rectangle")
    }
}
