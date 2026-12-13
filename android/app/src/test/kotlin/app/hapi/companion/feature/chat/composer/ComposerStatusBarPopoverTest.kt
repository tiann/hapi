package app.hapi.companion.feature.chat.composer

import androidx.compose.foundation.layout.Column
import androidx.compose.material3.Surface
import androidx.compose.ui.test.assertCountEquals
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onAllNodesWithTag
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import app.hapi.companion.feature.chat.ContextUsageDetails
import app.hapi.companion.feature.chat.ContextUsageIndicator
import app.hapi.companion.feature.chat.ContextUsageWarning
import app.hapi.companion.ui.theme.HapiTheme
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue
import org.junit.Rule
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/**
 * The two taps the web's `StatusBar` answers (P6h): the word that names the
 * pending requests — straight to the one, a list for several — and the
 * context figure, whose popover says what the cache answered, the share of the
 * window in use and what is left of it.
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "en-rUS-w412dp-h915dp-xxhdpi")
class ComposerStatusBarPopoverTest {
    @get:Rule val compose = createComposeRule()

    private val approval = PendingRequestTarget(
        id = "req-1",
        kind = "permission",
        detail = "pnpm test",
    )
    private val question = PendingRequestTarget(
        id = "req-2",
        kind = "input",
        detail = "Which branch?",
        moreCount = 2,
    )

    private fun show(status: ComposerStatus, onPending: MutableList<String> = mutableListOf()) {
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false, oled = false) {
                Surface {
                    Column {
                        ComposerStatusBar(
                            connected = true,
                            status = status.copy(pendingClick = { id -> onPending += id }),
                        )
                    }
                }
            }
        }
        compose.waitForIdle()
    }

    private fun pending(count: Int, targets: List<PendingRequestTarget>) = ComposerStatus(
        pendingRequests = count,
        pendingRequestKinds = targets.map { it.kind },
        pendingTargets = targets,
    )

    @Test
    fun `one waiting request is one tap away`() {
        val picked = mutableListOf<String>()
        show(pending(1, listOf(approval)), picked)

        // The word names it, and says no list: no popover was opened by the tap.
        compose.onNodeWithText("Approval required").performClick()
        compose.waitForIdle()
        assertEquals(listOf("req-1"), picked)
        compose.onAllNodesWithTag("chat-composer-pending-popover").assertCountEquals(0)
    }

    @Test
    fun `several waiting requests open the list, oldest first, each with its kind and its line`() {
        val picked = mutableListOf<String>()
        show(pending(2, listOf(approval, question)), picked)
        compose.onNodeWithText("2 pending requests").performClick()
        compose.waitForIdle()

        compose.onNodeWithTag("chat-composer-pending-popover").assertIsDisplayed()
        // Kind, what it acts on, and how many questions follow the first.
        compose.onNodeWithText("Approval required").assertIsDisplayed()
        compose.onNodeWithText("pnpm test").assertIsDisplayed()
        compose.onNodeWithText("Awaiting your answer").assertIsDisplayed()
        compose.onNodeWithText("Which branch?").assertIsDisplayed()
        compose.onNodeWithText("More questions: 2").assertIsDisplayed()
        compose.onAllNodesWithTag("chat-composer-pending-row").assertCountEquals(2)

        // A row takes the tap to its own request, the list closing behind it.
        compose.onAllNodesWithTag("chat-composer-pending-row")[1].performClick()
        compose.waitForIdle()
        assertEquals(listOf("req-2"), picked)
        compose.onAllNodesWithTag("chat-composer-pending-popover").assertCountEquals(0)
    }

    @Test
    fun `without a callback or without the requests the word stays inert`() {
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false, oled = false) {
                Surface {
                    Column {
                        // A summary that knows a count but no request: nothing to go to.
                        ComposerStatusBar(
                            connected = true,
                            status = ComposerStatus(pendingRequests = 1, pendingRequestKinds = listOf("permission")),
                        )
                    }
                }
            }
        }
        compose.waitForIdle()
        compose.onNodeWithText("Approval required").performClick()
        compose.waitForIdle()
        compose.onAllNodesWithTag("chat-composer-pending-popover").assertCountEquals(0)
    }

    @Test
    fun `the context figure says the cache, the share used and what is left`() {
        show(
            ComposerStatus(
                contextUsage = ContextUsageIndicator(
                    used = "90k",
                    budget = "190k",
                    usedPercent = 47,
                    remainingPercent = 53,
                    warning = ContextUsageWarning.NORMAL,
                ),
                contextDetails = ContextUsageDetails(
                    cacheRead = "12k",
                    used = "90k",
                    usedPercent = 47,
                    remaining = "100k",
                    remainingPercent = 53,
                ),
            ),
        )
        compose.onNodeWithTag("chat-composer-context").performClick()
        compose.waitForIdle()

        compose.onNodeWithTag("chat-composer-context-popover").assertIsDisplayed()
        compose.onNodeWithText("Cache: 12k").assertIsDisplayed()
        compose.onNodeWithText("Used: 90k (47%)").assertIsDisplayed()
        compose.onNodeWithText("Remaining: 100k (53%)").assertIsDisplayed()
    }

    @Test
    fun `an unknown window says only the tokens used`() {
        // The budget is unknown: no share, no remaining — the web prints the count alone.
        show(
            ComposerStatus(
                contextUsage = ContextUsageIndicator(used = "45k", budget = null, usedPercent = null, remainingPercent = null),
                contextDetails = ContextUsageDetails(
                    cacheRead = null,
                    used = "45k",
                    usedPercent = null,
                    remaining = null,
                    remainingPercent = null,
                ),
            ),
        )
        compose.onNodeWithTag("chat-composer-context").performClick()
        compose.waitForIdle()

        compose.onNodeWithTag("chat-composer-context-popover").assertIsDisplayed()
        compose.onNodeWithText("Used: 45k").assertIsDisplayed()
        compose.onAllNodesWithTag("chat-composer-context-popover").assertCountEquals(1)
        assertTrue(compose.onAllNodesWithTag("chat-composer-pending-popover").fetchSemanticsNodes().isEmpty())
    }
}
