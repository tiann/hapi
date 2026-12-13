package app.hapi.companion.feature.chat

import android.content.Context
import android.content.Intent
import androidx.compose.material3.Surface
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.activity.ComponentActivity
import androidx.test.core.app.ApplicationProvider
import app.hapi.companion.ui.markdown.MarkdownLinkHandler
import app.hapi.companion.ui.theme.HapiTheme
import app.hapi.protocol.markdown.HrefDecision
import app.hapi.protocol.markdown.HrefPolicy
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertIs
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlinx.coroutines.runBlocking
import org.junit.Rule
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/**
 * "Always allow <scheme>:" in the chat's link confirmation (web
 * `markdown-text.tsx`'s `useAllowedSchemes`): the chosen scheme stands in for
 * the confirmation from then on, and for nothing else.
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "en-rUS-w412dp-h915dp-xxhdpi")
class ChatLinkAlwaysAllowTest {
    @get:Rule val compose = createAndroidComposeRule<ComponentActivity>()

    private lateinit var handler: MarkdownLinkHandler
    private val store = MemoryAllowedLinkSchemes(emptySet())

    private fun setUp() {
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false, oled = false) {
                Surface { handler = rememberChatLinkHandler(allowedSchemes = store) }
            }
        }
        compose.waitForIdle()
    }

    /** What the handler does with a link, as the markdown renderer hands it over. */
    private fun open(url: String) {
        val decision = HrefPolicy.classify(url)
        compose.runOnUiThread { handler.onUrl(url, decision) }
        compose.waitForIdle()
    }

    private fun startedActivity(): Intent? = Shadows.shadowOf(compose.activity).nextStartedActivity

    @Test
    fun `a custom scheme asks first, and always allow remembers it and opens the link`() {
        setUp()

        open("vscode://file/x/repo/a.ts")
        compose.onNodeWithText("Open link?").assertIsDisplayed()
        compose.onNodeWithText("This link uses a custom URI scheme. Make sure you trust this link before opening it.").assertIsDisplayed()
        compose.onNodeWithTag("chat-link-url").assertIsDisplayed()
        compose.onNodeWithTag("chat-link-always-allow").assertIsDisplayed()
        compose.onNodeWithText("Always allow vscode:").assertIsDisplayed()
        assertNull(startedActivity(), "nothing opens before a word is chosen")

        compose.onNodeWithTag("chat-link-always-allow").performClick()
        compose.waitForIdle()
        assertEquals("vscode", startedActivity()?.data?.scheme)
        compose.runOnIdle { assertEquals(setOf("vscode"), (store.allowed as kotlinx.coroutines.flow.StateFlow<Set<String>>).value) }

        // The same scheme from then on opens without a word.
        open("vscode://file/x/repo/b.ts")
        compose.onNodeWithTag("chat-link-always-allow").assertDoesNotExist()
        compose.onNodeWithText("Open link?").assertDoesNotExist()
        assertEquals("vscode", startedActivity()?.data?.scheme)
    }

    @Test
    fun `open alone opens the link and remembers nothing`() {
        setUp()

        open("cursor://x")
        compose.onNodeWithTag("chat-link-open").performClick()
        compose.waitForIdle()
        assertEquals("cursor", startedActivity()?.data?.scheme)
        compose.runOnIdle { assertTrue((store.allowed as kotlinx.coroutines.flow.StateFlow<Set<String>>).value.isEmpty()) }

        // Cancel closes without opening.
        open("cursor://y")
        compose.onNodeWithTag("chat-link-cancel").performClick()
        compose.waitForIdle()
        assertNull(startedActivity())
    }

    @Test
    fun `a stored scheme never opens a deny-listed link and never bypasses the web's safe links`() {
        runBlocking { store.allow("javascript") }
        runBlocking { store.allow("VSCode") }
        compose.runOnIdle { assertEquals(setOf("vscode"), (store.allowed as kotlinx.coroutines.flow.StateFlow<Set<String>>).value) }
        setUp()

        // Blocked before the set is read: inert, no dialog, no activity.
        open("javascript:alert(1)")
        compose.onNodeWithText("Open link?").assertDoesNotExist()
        assertNull(startedActivity())
        assertIs<HrefDecision.Blocked>(HrefPolicy.classify("javascript:alert(1)"))

        // A scheme that was chosen while this handler was not looking is read as it lands.
        compose.runOnIdle { runBlocking { store.allow("slack") } }
        compose.waitForIdle()
        open("slack://channel")
        compose.onNodeWithText("Open link?").assertDoesNotExist()
        assertEquals("slack", startedActivity()?.data?.scheme)
    }
}
