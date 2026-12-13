package app.hapi.companion.feature.sessions

import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.ui.Modifier
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsOff
import androidx.compose.ui.test.assertIsOn
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onAllNodesWithTag
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.performClick
import app.hapi.companion.ui.theme.HapiTheme
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.runBlocking
import org.junit.Rule
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/**
 * P6l: the rename dialog's title padlock carries the session-title-lock
 * first-sighting (web `useFue('session-title-lock')` — a dot on the padlock,
 * then one explainer once it is first used, dismissed for good). The lock
 * itself flips on that first tap, as on the web; nothing about the title is
 * saved until Save.
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "en-rUS-w412dp-h915dp-xxhdpi")
class RenameTitleLockFueTest {
    @get:Rule val compose = createComposeRule()

    private lateinit var fue: InMemoryFuePrefs
    private var dismissed = 0

    private fun mount(acknowledged: Set<FueFeature> = emptySet()) {
        fue = InMemoryFuePrefs(acknowledged)
        dismissed = 0
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                Surface(Modifier.fillMaxSize(), color = MaterialTheme.colorScheme.background) {
                    Box(Modifier.fillMaxSize())
                    RenameSessionDialog(
                        initialName = "Session",
                        onConfirm = { _, _ -> },
                        onLockChange = {},
                        onDismiss = { dismissed++ },
                        fuePrefs = fue,
                    )
                }
            }
        }
        compose.waitForIdle()
    }

    private fun anyTag(tag: String): Boolean =
        compose.onAllNodesWithTag(tag, useUnmergedTree = true)
            .fetchSemanticsNodes(atLeastOneRootRequired = false).isNotEmpty()

    @Test
    fun `an unseen padlock wears the dot and explains itself on first use`() {
        mount()

        assertTrue(anyTag("fue-dot"), "the padlock's first-sighting badge is drawn")
        assertFalse(anyTag("fue-callout-title-lock"), "no explainer before the first use")

        compose.onNodeWithTag("rename-session-lock").performClick()
        compose.waitForIdle()

        // The lock flips, and the explainer is up (web: the tap engages; the
        // lock state is the dialog's own).
        compose.onNodeWithTag("rename-session-lock").assertIsOn()
        assertTrue(anyTag("fue-callout-title-lock"), "the explainer opens on the first use")
        assertTrue(runBlocking { fue.acknowledged.first() }.isEmpty(), "engaging writes nothing")
        assertEquals(0, dismissed)
    }

    @Test
    fun `got it acknowledges for good`() {
        mount()
        compose.onNodeWithTag("rename-session-lock").performClick()
        compose.waitForIdle()

        compose.onNodeWithTag("fue-got-it").performClick()
        compose.waitForIdle()

        assertEquals(setOf(FueFeature.SESSION_TITLE_LOCK), runBlocking { fue.acknowledged.first() })
        assertFalse(anyTag("fue-callout-title-lock"))
        assertFalse(anyTag("fue-dot"))
        compose.onNodeWithTag("rename-session-lock").assertIsDisplayed()
        // Dismissing the explainer is not dismissing the dialog.
        assertEquals(0, dismissed)
    }

    @Test
    fun `an acknowledged padlock stays bare`() {
        mount(setOf(FueFeature.SESSION_TITLE_LOCK))

        assertFalse(anyTag("fue-dot"))
        compose.onNodeWithTag("rename-session-lock").performClick()
        compose.waitForIdle()
        assertFalse(anyTag("fue-callout-title-lock"))
        // The lock is a lock: it still flips without being explained.
        compose.onNodeWithTag("rename-session-lock").assertIsOn()
    }

    @Test
    fun `an already-locked title starts engaged`() {
        fue = InMemoryFuePrefs()
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                Surface(Modifier.fillMaxSize(), color = MaterialTheme.colorScheme.background) {
                    Box(Modifier.fillMaxSize())
                    RenameSessionDialog(
                        initialName = "Session",
                        initialTitleLocked = true,
                        onConfirm = { _, _ -> },
                        onLockChange = {},
                        onDismiss = {},
                        fuePrefs = fue,
                    )
                }
            }
        }
        compose.waitForIdle()

        compose.onNodeWithTag("rename-session-lock").assertIsOn()
        assertTrue(anyTag("fue-dot"))
    }
}
