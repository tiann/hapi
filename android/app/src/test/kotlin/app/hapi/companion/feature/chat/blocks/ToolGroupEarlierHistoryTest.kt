package app.hapi.companion.feature.chat.blocks

import androidx.compose.material3.Surface
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.mutableStateOf
import androidx.compose.ui.test.assertCountEquals
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.hasTestTag
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import app.hapi.companion.ui.theme.HapiTheme
import app.hapi.protocol.chat.ToolGroupActionKind
import app.hapi.protocol.chat.ToolGroupBlock
import app.hapi.protocol.chat.ToolGroupSummary
import kotlin.test.Test
import kotlin.test.assertEquals
import org.junit.Rule
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/**
 * P6p B — the tail of an opened group whose activity starts below the loaded
 * window (web `ToolGroupCard.tsx:420-431`): "Loading earlier tool activity…"
 * while the page before it is on its way, and "Earlier tool activity is
 * unavailable." once there is nothing more to ask the hub for. Opening such a
 * group is what asks (web's `loadOlderMessagesPreservingScroll` effect).
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "en-rUS-w412dp-h915dp-xxhdpi")
class ToolGroupEarlierHistoryTest {
    @get:Rule val compose = createComposeRule()

    private fun group(needsOlderHistory: Boolean) = ToolGroupBlock(
        id = "g1",
        createdAt = 1_797_000_000_000,
        invokedAt = 1_797_000_000_100,
        firstToolId = "t1",
        lastToolId = "t2",
        tools = listOf(
            previewToolCall("t1", "Bash", input = mapOf("command" to "ls")),
            previewToolCall("t2", "Read", input = mapOf("file_path" to "/repo/a.kt")),
        ),
        defaultOpen = true,
        historyState = if (needsOlderHistory) "needs-older-history" else "complete",
        needsOlderHistory = needsOlderHistory,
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

    @Test
    fun `an opened group says whether the page before it is coming or gone`() {
        var asks = 0
        val earlier = mutableStateOf(
            EarlierHistoryStatus(canLoadEarlier = true, loadingEarlier = false, onLoadEarlier = { asks += 1 }),
        )
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false, oled = false) {
                Surface {
                    CompositionLocalProvider(LocalEarlierHistory provides earlier.value) {
                        ToolGroupBlockView(group(needsOlderHistory = true), basePath = null)
                    }
                }
            }
        }
        compose.waitForIdle()

        // Opening the group asks for the page before it (web's effect), and
        // while that page has not started there is nothing to say yet.
        assertEquals(1, asks)
        compose.onAllNodes(hasTestTag("tool-group-earlier-history")).assertCountEquals(0)

        // The page is on its way: the tail says so.
        compose.runOnIdle { earlier.value = earlier.value.copy(loadingEarlier = true) }
        compose.waitForIdle()
        compose.onNodeWithTag("tool-group-earlier-history").assertIsDisplayed()
        compose.onNodeWithText("Loading earlier tool activity…").assertIsDisplayed()

        // It landed and the window has nothing before it: the group says that instead.
        compose.runOnIdle { earlier.value = earlier.value.copy(loadingEarlier = false, canLoadEarlier = false) }
        compose.waitForIdle()
        compose.onNodeWithTag("tool-group-earlier-history").assertIsDisplayed()
        compose.onNodeWithText("Earlier tool activity is unavailable.").assertIsDisplayed()
        compose.onNodeWithText("Loading earlier tool activity…").assertDoesNotExist()
        assertEquals(1, asks, "a second ask would be a page the window does not have")
    }

    @Test
    fun `a group that starts inside the window says nothing and asks nothing`() {
        var asks = 0
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false, oled = false) {
                Surface {
                    CompositionLocalProvider(
                        LocalEarlierHistory provides EarlierHistoryStatus(
                            canLoadEarlier = true,
                            loadingEarlier = true,
                            onLoadEarlier = { asks += 1 },
                        ),
                    ) {
                        ToolGroupBlockView(group(needsOlderHistory = false), basePath = null)
                    }
                }
            }
        }
        compose.waitForIdle()

        assertEquals(0, asks)
        compose.onAllNodes(hasTestTag("tool-group-earlier-history")).assertCountEquals(0)
    }
}
