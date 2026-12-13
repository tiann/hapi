package app.hapi.companion.feature.terminal

import android.app.Application
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.semantics.getOrNull
import androidx.compose.ui.test.assertCountEquals
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onAllNodesWithTag
import androidx.compose.ui.test.onNodeWithTag
import androidx.test.core.app.ApplicationProvider
import app.hapi.companion.R
import app.hapi.companion.ui.theme.HapiTheme
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull
import kotlin.test.assertTrue
import org.junit.Rule
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/**
 * P6y on the terminal's connection dot — web `ConnectionIndicator` in
 * `terminal.tsx`: `role="status"`, its label as `aria-label`, and a state that
 * changes on its own. The native twin is a *polite* live region whose one
 * sentence is the label that is current: a change is announced once, and the
 * dot never carries a second sentence saying the same thing another way.
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "en-rUS-w412dp-h900dp", application = Application::class)
class TerminalStatusDotTest {
    @get:Rule val compose = createComposeRule()

    private val app: Application get() = ApplicationProvider.getApplicationContext()

    private fun word(id: Int): String = app.getString(id)

    private fun meter(status: TerminalStatus) {
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                StatusDot(status)
            }
        }
        compose.waitForIdle()
    }

    /** The one sentence the dot speaks: its content description, and nothing beside it. */
    private fun spoken(): List<String> {
        val config = compose.onNodeWithTag(TERMINAL_STATUS_DOT_TAG).fetchSemanticsNode().config
        assertNull(config.getOrNull(SemanticsProperties.StateDescription), "a second sentence would be read as well")
        return config[SemanticsProperties.ContentDescription]
    }

    @Test
    fun `a connected dot is a polite live region with one sentence`() {
        meter(TerminalStatus.Connected)
        compose.onNodeWithTag(TERMINAL_STATUS_DOT_TAG).assertIsDisplayed()

        val config = compose.onNodeWithTag(TERMINAL_STATUS_DOT_TAG).fetchSemanticsNode().config
        assertEquals(LiveRegionMode.Polite, config[SemanticsProperties.LiveRegion])
        assertEquals(listOf(word(R.string.terminal_status_connected)), spoken())
        // One node, one sentence: a copy of the dot elsewhere would be a second thing saying the state.
        compose.onAllNodesWithTag(TERMINAL_STATUS_DOT_TAG).assertCountEquals(1)
    }

    @Test
    fun `the three states have words of their own`() {
        val words = listOf(
            word(R.string.terminal_status_connected),
            word(R.string.terminal_status_connecting),
            word(R.string.terminal_status_offline),
        )
        assertEquals(words.size, words.toSet().size, "one word per state: $words")
        assertTrue(words.none { it.isBlank() })
    }

    @Test
    fun `connecting says connecting`() {
        meter(TerminalStatus.Connecting)
        assertEquals(listOf(word(R.string.terminal_status_connecting)), spoken())
    }

    @Test
    fun `a failed connection is the offline dot, and the banner keeps the reason`() {
        meter(TerminalStatus.Error("the machine went away"))
        // The dot does not repeat the banner's sentence: it says the state, once, and the banner says why.
        assertEquals(listOf(word(R.string.terminal_status_offline)), spoken())
    }
}
