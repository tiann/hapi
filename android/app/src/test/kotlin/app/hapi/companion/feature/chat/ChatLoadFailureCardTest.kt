package app.hapi.companion.feature.chat

import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.material3.Surface
import androidx.compose.ui.Modifier
import androidx.compose.ui.test.assertHasNoClickAction
import androidx.compose.ui.test.assertIsEnabled
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import app.hapi.companion.ui.theme.HapiTheme
import kotlin.test.assertEquals
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/**
 * The failure state's one action, in both of its words (web
 * `MessageLoadFailure`, `HappyThread.tsx`): a settled failure offers Retry and
 * asks again; a retry already out says so and does nothing while it runs, so
 * a second tap cannot put a third sync behind the second.
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "en-rUS-w412dp-h915dp-xxhdpi")
class ChatLoadFailureCardTest {
    @get:Rule val compose = createComposeRule()

    private fun mount(retrying: Boolean, onRetry: () -> Unit) {
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                Surface(Modifier.fillMaxSize()) { LoadFailed(retrying = retrying, onRetry = onRetry) }
            }
        }
        compose.waitForIdle()
    }

    @Test
    fun `a settled failure offers Retry, and a tap asks again`() {
        var asked = 0
        mount(retrying = false) { asked += 1 }

        compose.onNodeWithText("Couldn’t load this session").assertExists()
        compose.onNodeWithText("Retry").assertExists()
        compose.onNodeWithTag("chat-load-failed-retry").assertIsEnabled()
        compose.onNodeWithTag("chat-load-failed-retry").performClick()
        compose.waitForIdle()
        assertEquals(1, asked, "the button's one job")
    }

    @Test
    fun `a retry already out says so and cannot be tapped again`() {
        var asked = 0
        mount(retrying = true) { asked += 1 }

        compose.onNodeWithText("Retrying…").assertExists()
        compose.onNodeWithTag("chat-load-failed-retry").assertIsNotEnabled()
        assertEquals(0, asked)
    }
}
