package app.hapi.companion.feature.chat.composer

import androidx.activity.ComponentActivity
import androidx.compose.material3.Surface
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.semantics.getOrNull
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performTextInput
import app.hapi.companion.feature.chat.ComposerUiState
import app.hapi.companion.ui.theme.HapiTheme
import java.time.LocalDate
import java.time.ZoneId
import kotlin.test.Test
import kotlin.test.assertEquals
import org.junit.Rule
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/**
 * The scheduled send's "at a set time" tab on the clock panel, typed into the way a number pad does it — one digit at a
 * time, with no key for `-` or `:` — and what the panel's button then does. The composer is mounted as the instrumented
 * `ScheduleComposerTest` mounts it: in a window short enough that the panel is capped (289dp here), where its button was
 * below the fold until the cap's least was raised (2026-12-06).
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "w412dp-h915dp-xxhdpi")
class ScheduleSpecificFieldsTest {
    @get:Rule val compose = createAndroidComposeRule<ComponentActivity>()

    private val picks = mutableListOf<PendingSchedule>()

    private fun mount() {
        compose.setContent {
            HapiTheme {
                Surface {
                    ChatComposer(
                        state = ComposerUiState(text = "", isSending = false, canSteer = false),
                        onTextChange = {},
                        onSend = {},
                        onSendSteer = {},
                        onAbort = {},
                        attachments = emptyList(),
                        onAddAttachment = {},
                        pendingSchedule = null,
                        onScheduleSelected = { picks += it },
                        onClearSchedule = {},
                    )
                }
            }
        }
    }

    private fun openTheTab() {
        compose.onNodeWithTag("chat-composer-input").performClick()
        compose.onNodeWithContentDescription("Schedule send").performClick()
        compose.onNodeWithText("Specific").performClick()
    }

    /** Each character on its own, into the field as it stands after the one before. */
    private fun type(tag: String, keys: String) {
        keys.forEach { compose.onNodeWithTag(tag).performTextInput(it.toString()) }
    }

    private fun field(tag: String) = compose.onNodeWithTag(tag).fetchSemanticsNode().config.getOrNull(SemanticsProperties.EditableText)?.text

    @Test
    fun digitsTypedOneAtATimeGetTheirSeparatorsAndTheButtonSends() {
        mount()
        openTheTab()
        // Tomorrow, whatever day it is when this runs: the panel refuses a time that has gone by.
        val tomorrow = LocalDate.now().plusDays(1)
        compose.onNodeWithTag("schedule-date-input").performClick()
        type("schedule-date-input", tomorrow.toString().replace("-", ""))
        compose.onNodeWithTag("schedule-time-input").performClick()
        type("schedule-time-input", "1430")
        assertEquals(tomorrow.toString(), field("schedule-date-input"))
        assertEquals("14:30", field("schedule-time-input"))

        compose.onNodeWithTag("schedule-submit").assertIsDisplayed().performClick()
        compose.waitForIdle()

        // The pick is the typed wall time in the zone the test runs in, as the parser reads it.
        val expected = tomorrow.atTime(14, 30).atZone(ZoneId.systemDefault()).toInstant().toEpochMilli()
        assertEquals(listOf<PendingSchedule>(PendingSchedule.Absolute(expected)), picks)
        compose.onNodeWithText("Specific").assertDoesNotExist()
    }

    @Test
    fun aHalfTypedPairSaysSoUnderTheFieldsAndThePanelStays() {
        mount()
        openTheTab()
        compose.onNodeWithTag("schedule-date-input").performClick()
        type("schedule-date-input", "20261")
        compose.onNodeWithTag("schedule-time-input").performClick()
        type("schedule-time-input", "143")
        assertEquals("2026-1", field("schedule-date-input"))
        assertEquals("14:3", field("schedule-time-input"))

        compose.onNodeWithTag("schedule-submit").assertIsDisplayed().performClick()
        compose.waitForIdle()

        compose.onNodeWithText("Enter the full date and time (YYYY-MM-DD, HH:mm).").assertIsDisplayed()
        assertEquals(emptyList<PendingSchedule>(), picks)
        compose.onNodeWithText("Specific").assertIsDisplayed()
    }
}
