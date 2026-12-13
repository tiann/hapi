package app.hapi.companion.feature.chat

import androidx.compose.material3.Surface
import androidx.compose.ui.test.assertCountEquals
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsEnabled
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import app.hapi.companion.ui.theme.HapiTheme
import app.hapi.protocol.wire.LastModelError
import kotlin.test.Test
import kotlin.test.assertEquals
import org.junit.Rule
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/**
 * The chat's model-error banner (web `components/ModelErrorBanner.tsx`): what
 * it says of each state of the record, and which of its words answer.
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "en-rUS-w412dp-h915dp-xxhdpi")
class ModelErrorBannerTest {
    @get:Rule val compose = createComposeRule()

    private var dismissed = 0
    private var bridges = 0

    private fun record(
        transient: Boolean = true,
        claimedDone: Boolean = false,
        bridgedForEventId: String? = null,
        retriedAndFailed: Boolean? = null,
        acknowledgedAt: Long? = null,
        bridgeable: Boolean? = null,
    ) = LastModelError(
        eventId = "ev-1", kind = "overloaded_error", transient = transient, rawSnippet = """529 {"type":"error","error":{"type":"overloaded_error"}}""",
        atTs = 1, priorAssistantClaimsDone = claimedDone, bridgedForEventId = bridgedForEventId, retriedAndFailed = retriedAndFailed,
        acknowledgedAt = acknowledgedAt, bridgeable = bridgeable,
    )

    /** The banner alone, as ChatScreen places it under the status panel. */
    private fun show(
        error: LastModelError?,
        canBridge: Boolean = true,
        bridging: Boolean = false,
        bridgeFailed: Boolean = false,
        offerBridge: Boolean = canBridge,
    ) {
        dismissed = 0
        bridges = 0
        val banner = ChatViewModel.ModelErrorBannerUi(error = error, canBridge = canBridge, bridging = bridging, bridgeFailed = bridgeFailed)
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false, oled = false) {
                Surface {
                    ModelErrorBanner(
                        banner = banner,
                        onDismiss = { dismissed += 1 },
                        onBridge = if (offerBridge) ({ bridges += 1 }) else null,
                    )
                }
            }
        }
        compose.waitForIdle()
    }

    @Test
    fun `an unrecovered transient error says its kind, that the turn failed, and offers the bridge and the dismiss`() {
        show(record())

        compose.onNodeWithTag("chat-model-error-banner").assertIsDisplayed()
        compose.onNodeWithText("MODEL ERROR — overloaded_error").assertIsDisplayed()
        compose.onNodeWithText("(transient)").assertIsDisplayed()
        compose.onNodeWithText("The last agent turn failed mid-execution.").assertIsDisplayed()

        compose.onNodeWithTag("chat-model-error-bridge").assertIsEnabled()
        compose.onNodeWithText("Bridge & retry").assertIsDisplayed()
        compose.onNodeWithTag("chat-model-error-bridge").performClick()
        compose.runOnIdle { assertEquals(1, bridges) }

        compose.onNodeWithText("Bridge failed — try again or dismiss.").assertDoesNotExist()
        compose.onNodeWithTag("chat-model-error-dismiss").performClick()
        compose.runOnIdle { assertEquals(1, dismissed) }
    }

    @Test
    fun `a non-transient error after a claimed completion says both`() {
        show(record(transient = false, claimedDone = true, bridgeable = false))

        compose.onNodeWithText("(non-transient)").assertIsDisplayed()
        compose.onNodeWithText("The agent claimed completion before this error. The work is likely INCOMPLETE.").assertIsDisplayed()
        // Not bridgeable: the record's own word, the bridge is not offered.
        compose.onNodeWithTag("chat-model-error-bridge").assertDoesNotExist()
    }

    @Test
    fun `view raw unfolds the error's own text`() {
        show(record())

        compose.onNodeWithText("529 {\"type\":\"error\"", substring = true).assertDoesNotExist()
        compose.onNodeWithTag("chat-model-error-view-raw").performClick()

        compose.onNodeWithText("""529 {"type":"error","error":{"type":"overloaded_error"}}""").assertIsDisplayed()
    }

    @Test
    fun `while the bridge is out its word waits and does not ask twice`() {
        show(record(), bridging = true)

        val bridge = compose.onNodeWithTag("chat-model-error-bridge")
        compose.onNodeWithText("Bridging…").assertIsDisplayed()
        bridge.assertIsNotEnabled()
    }

    @Test
    fun `a bridge that failed on the line is said beside a word that asks again`() {
        show(record(), bridgeFailed = true)

        compose.onNodeWithTag("chat-model-error-bridge-failed").assertIsDisplayed()
        compose.onNodeWithText("Bridge failed — try again or dismiss.").assertIsDisplayed()
        compose.onNodeWithText("MODEL ERROR — overloaded_error").assertIsDisplayed()
        compose.onNodeWithTag("chat-model-error-bridge").assertIsEnabled().performClick()
        compose.runOnIdle { assertEquals(1, bridges) }
    }

    @Test
    fun `a failed bridge the record keeps is titled so and offers no other`() {
        show(record(retriedAndFailed = true))

        compose.onNodeWithText("BRIDGE FAILED — overloaded_error").assertIsDisplayed()
        compose.onNodeWithText("The automatic or manual bridge retry failed. Check the session or dismiss this notice.").assertIsDisplayed()
        compose.onNodeWithTag("chat-model-error-bridge").assertDoesNotExist()
        compose.onNodeWithTag("chat-model-error-dismiss").assertIsDisplayed()
    }

    @Test
    fun `recovered is the green notice with no subtitle and no bridge`() {
        show(record(bridgedForEventId = "ev-1"))

        compose.onNodeWithText("RECOVERED — continued after overloaded_error").assertIsDisplayed()
        compose.onNodeWithText("HAPI bridged the failure and re-sent your last message. Dismiss when you no longer need this notice.").assertIsDisplayed()
        compose.onAllNodesWithText("(transient)").assertCountEquals(0)
        compose.onNodeWithTag("chat-model-error-bridge").assertDoesNotExist()
        compose.onNodeWithTag("chat-model-error-dismiss").assertIsDisplayed()
    }

    @Test
    fun `no bridge for a session that cannot be bridged`() {
        show(record(), canBridge = false, offerBridge = false)
        compose.onNodeWithText("MODEL ERROR — overloaded_error").assertIsDisplayed()
        compose.onNodeWithText("(transient)").assertIsDisplayed()
        compose.onNodeWithTag("chat-model-error-bridge").assertDoesNotExist()
        compose.onNodeWithTag("chat-model-error-dismiss").assertIsDisplayed()
    }

    @Test
    fun `nothing at all once acknowledged, or without a record`() {
        show(record(acknowledgedAt = 9))
        compose.onNodeWithTag("chat-model-error-banner").assertDoesNotExist()
    }

    @Test
    fun `nothing at all without a record`() {
        show(null)
        compose.onNodeWithTag("chat-model-error-banner").assertDoesNotExist()
    }
}
