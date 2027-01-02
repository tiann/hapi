package app.hapi.companion.feature.chat.composer

import androidx.compose.material3.Surface
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.assertIsOff
import androidx.compose.ui.test.assertIsOn
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import app.hapi.companion.feature.chat.ComposerUiState
import app.hapi.companion.feature.chat.scratchlistSendRouting
import app.hapi.companion.ui.theme.HapiTheme
import app.hapi.protocol.wire.SkillSummary
import org.junit.Assert.assertEquals
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/**
 * The composer's scratchlist mode toggle against web `ScratchlistToggleButton`
 * (`ComposerButtons.tsx`): `aria-pressed` and the flip read the raw
 * `scratchlistMode`, never the send routing — with a pending schedule the
 * routing is off (Send delivers the scheduled message) while the mode stays
 * on, and the toggle must both show that and be able to switch it off.
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "en-w412dp-h915dp-xxhdpi")
class ChatComposerScratchlistToggleTest {
    @get:Rule val compose = createComposeRule()

    private val label = "Scratchlist — park notes & drafts"
    private var toggles = 0

    private fun mount(
        scratchlistMode: Boolean,
        pendingSchedule: PendingSchedule?,
        text: String = "",
        isRestoringAttachments: Boolean = false,
        skillSuggestions: List<SkillSuggestion> = emptyList(),
        onSkillSelected: (SkillSuggestion) -> Unit = {},
    ) {
        compose.setContent {
            HapiTheme {
                Surface {
                    ChatComposer(
                        state = ComposerUiState(
                            text = text,
                            isSending = false,
                            canSteer = false,
                            scratchlistMode = scratchlistMode,
                            routesToScratchlist = scratchlistSendRouting(scratchlistMode, pendingSchedule != null),
                            isRestoringAttachments = isRestoringAttachments,
                        ),
                        onTextChange = { _, _, _ -> },
                        onSend = {},
                        onSendSteer = {},
                        onAbort = {},
                        skillSuggestions = skillSuggestions,
                        onSkillSelected = onSkillSelected,
                        pendingSchedule = pendingSchedule,
                        onScheduleSelected = {},
                        onClearSchedule = {},
                        scratchlistCount = 3,
                        onToggleScratchlist = { toggles++ },
                    )
                }
            }
        }
    }

    @Test
    fun `the toggle shows the mode itself while a pending schedule keeps Send a chat message`() {
        mount(scratchlistMode = true, pendingSchedule = PendingSchedule(1_761_000_000_000))
        val toggle = compose.onNodeWithContentDescription(label)
        toggle.assertIsDisplayed()
        toggle.assertIsOn()

        toggle.performClick()
        assertEquals(1, toggles)
    }

    @Test
    fun `the toggle is off outside scratchlist mode and still reports the tap`() {
        mount(scratchlistMode = false, pendingSchedule = null)
        // The resting composer is one row; focusing the field expands the tool row.
        compose.onNodeWithTag("chat-composer-input").performClick()
        val toggle = compose.onNodeWithContentDescription(label)
        toggle.assertIsOff()

        toggle.performClick()
        assertEquals(1, toggles)
    }

    @Test
    fun `scratchlist mode stays expanded without focus or a schedule so the toggle stays reachable`() {
        mount(scratchlistMode = true, pendingSchedule = null, text = "")
        compose.onNodeWithText("held — not sent").assertIsDisplayed()
        val toggle = compose.onNodeWithContentDescription(label)
        toggle.assertIsDisplayed()
        toggle.assertIsOn()

        toggle.performClick()
        assertEquals(1, toggles)
    }

    @Test
    fun `skill autocomplete coexists with the scratchlist banner and toggle`() {
        val text = "Check \$rev"
        val token = requireNotNull(SkillSuggestions.token(text, text.length, text.length))
        val suggestion = SkillSuggestion(SkillSummary("review", "Review changes"), token, opening = 1)
        var selected: SkillSuggestion? = null

        mount(
            scratchlistMode = true,
            pendingSchedule = null,
            text = text,
            skillSuggestions = listOf(suggestion),
            onSkillSelected = { selected = it },
        )

        compose.onNodeWithText("held — not sent").assertIsDisplayed()
        compose.onNodeWithText("\$review").assertIsDisplayed()
        compose.onNodeWithContentDescription(label).assertIsOn()
        compose.onNodeWithContentDescription("Send to scratchlist").assertIsDisplayed()

        compose.onNodeWithText("\$review").performClick()
        assertEquals(suggestion, selected)
    }

    @Test
    fun `restoring promoted attachments disables send and the schedule clock`() {
        mount(
            scratchlistMode = false,
            pendingSchedule = null,
            text = "Promoted draft",
            isRestoringAttachments = true,
        )
        compose.onNodeWithContentDescription("Send").assertIsNotEnabled()
        compose.onNodeWithContentDescription("Schedule send").assertIsNotEnabled()
    }
}
