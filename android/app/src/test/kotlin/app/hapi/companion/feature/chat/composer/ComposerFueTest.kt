package app.hapi.companion.feature.chat.composer

import androidx.compose.material3.Surface
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.setValue
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onAllNodesWithTag
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.performClick
import app.hapi.companion.feature.chat.ComposerUiState
import app.hapi.companion.feature.chat.LocalChatSettings
import app.hapi.companion.feature.sessions.FueFeature
import app.hapi.companion.feature.sessions.InMemoryFuePrefs
import app.hapi.companion.feature.settings.ChatSettings
import app.hapi.companion.feature.settings.ComposerToolbarLayout
import app.hapi.companion.ui.theme.HapiTheme
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.runBlocking
import org.junit.Rule
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/**
 * P6l: the composer's first-sightings (web `useFue`). Three badges — the
 * `@`-mention explainer the field opens with, the scratchlist switch and the
 * terminal entry — and the scratchlist's rule that its dot and its entry
 * counter share one corner and never show together: the operator is being
 * introduced to the feature *or* told how many drafts are stashed.
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "w412dp-h915dp-xxhdpi")
class ComposerFueTest {
    @get:Rule val compose = createComposeRule()

    private var composerState by mutableStateOf(ComposerUiState(text = "Draft", isSending = false, canSteer = false))
    private var toggled = 0
    private var opened = 0

    private fun mount(fue: InMemoryFuePrefs, scratchlistCount: Int = 0) {
        toggled = 0
        opened = 0
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                CompositionLocalProvider(
                    LocalChatSettings provides ChatSettings(composerToolbarLayout = ComposerToolbarLayout.DEFAULT),
                ) {
                    Surface {
                        ChatComposer(
                            state = composerState,
                            onTextChange = {},
                            onSend = {},
                            onSendSteer = {},
                            onAbort = {},
                            onAddAttachment = {},
                            onOpenSettings = {},
                            onOpenTerminal = { opened += 1 },
                            onToggleScratchlist = { toggled += 1 },
                            scratchlistCount = scratchlistCount,
                            fuePrefs = fue,
                        )
                    }
                }
            }
        }
        compose.waitForIdle()
    }

    private fun anyTag(tag: String): Boolean =
        compose.onAllNodesWithTag(tag).fetchSemanticsNodes(atLeastOneRootRequired = false).isNotEmpty()

    private fun anyText(text: String): Boolean =
        compose.onAllNodesWithText(text).fetchSemanticsNodes(atLeastOneRootRequired = false).isNotEmpty()

    /** Every other badge acknowledged: the test is about one feature, not the tour. */
    private fun only(vararg acknowledged: FueFeature): InMemoryFuePrefs =
        InMemoryFuePrefs(FueFeature.entries.toSet() - acknowledged.toSet())

    @Test
    fun `the scratchlist dot takes the corner while the counter waits`() {
        mount(only(FueFeature.SCRATCHLIST_TOGGLE), scratchlistCount = 42)

        // Unseen: the onboarding dot, and the count is suppressed — the two are
        // mutually exclusive, the dot winning until it is acknowledged.
        assertTrue(anyTag("fue-dot"), "the scratchlist badge is drawn")
        assertTrue(!anyText("42"), "the counter is suppressed while the badge shows")
    }

    @Test
    fun `an acknowledged scratchlist shows its counter instead of the dot`() {
        mount(only(), scratchlistCount = 42)

        assertTrue(anyText("42"), "the counter is drawn once the feature is acknowledged")
    }

    @Test
    fun `the scratchlist toggle still flips the mode on the first touch`() {
        mount(only(FueFeature.SCRATCHLIST_TOGGLE), scratchlistCount = 0)

        compose.onNodeWithTag("composer-scratchlist").performClick()
        compose.waitForIdle()
        assertEquals(1, toggled)
    }

    @Test
    fun `the terminal entry explains itself before it navigates`() {
        mount(only(FueFeature.COMPOSER_TERMINAL_TO_AGENT))

        // First tap: the explainer only — navigating away would unmount it before
        // it could be read (web `TerminalButton`).
        compose.onNodeWithTag("composer-terminal").performClick()
        compose.waitForIdle()
        assertEquals(0, opened)
        assertTrue(anyTag("fue-callout-composer-terminal"), "the terminal explainer is up")

        // "Got it" acknowledges and performs the navigation the operator wanted.
        compose.onNodeWithTag("fue-got-it").performClick()
        compose.waitForIdle()
        assertEquals(1, opened)
        assertTrue(!anyTag("fue-callout-composer-terminal"))
    }

    @Test
    fun `an acknowledged terminal entry opens on the first tap`() {
        mount(only())

        compose.onNodeWithTag("composer-terminal").performClick()
        compose.waitForIdle()
        assertEquals(1, opened)
        assertTrue(!anyTag("fue-callout-composer-terminal"))
    }

    @Test
    fun `the mention explainer opens with the composer and never comes back`() {
        val fue = only(FueFeature.RICH_COMPOSER_MENTIONS)
        mount(fue)
        assertTrue(anyTag("fue-callout-rich-mentions"), "the @-mention explainer opens with the field")

        compose.onNodeWithTag("fue-got-it").performClick()
        compose.waitForIdle()
        assertEquals(FueFeature.entries.toSet(), runBlocking { fue.acknowledged.first() })
        assertTrue(!anyTag("fue-callout-rich-mentions"))
    }
}
