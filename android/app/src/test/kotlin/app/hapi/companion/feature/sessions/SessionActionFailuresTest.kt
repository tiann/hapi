package app.hapi.companion.feature.sessions

import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.SemanticsNode
import androidx.compose.ui.test.assertCountEquals
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onAllNodesWithTag
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.DpRect
import androidx.compose.ui.unit.dp
import app.hapi.companion.ui.theme.HapiTheme
import kotlin.math.abs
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
 * The failure dialog of a session action (web `SessionActionErrorDialog` over
 * `sessionActionFailures.ts`): what it says, how it is laid out as the web's
 * `ConfirmDialog` (measured on it in the 12th batch, `PopupSpecimenTest`'s
 * delete dialog), and that failures are shown one after the other.
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "w412dp-h915dp-xxhdpi")
class SessionActionFailuresTest {
    @get:Rule val compose = createComposeRule()

    @Test
    fun `failures wait their turn, oldest first, and a close never skips the one behind`() {
        val failures = SessionActionFailures()
        assertNull(failures.current)
        val first = SessionActionFailure.Archive("s1", "Archive cleanup failed")
        val second = SessionActionFailure.Reopen("s2", null, neverAnswered = true)
        failures.report(first)
        failures.report(second)
        assertEquals(first, failures.current)
        assertEquals(2, failures.size)
        failures.dismiss()
        assertEquals(second, failures.current, "the next one is shown")
        failures.dismiss(first)
        assertEquals(second, failures.current, "closing one already closed changes nothing")
        failures.dismiss(second)
        assertNull(failures.current)
        assertEquals(0, failures.size)
    }

    @Test
    fun `the dialog says what the hub said, under the archive title, with the one word Close`() {
        var closed = 0
        show { SessionActionFailureDialog(SessionActionFailure.Archive("s1", "Archive cleanup failed"), onClose = { closed += 1 }) }

        val dialog = tag("hapi-dialog")
        val title = box("Archive could not be confirmed")
        val description = box("Archive cleanup failed")
        val close = tagButton("Close")
        assertClose(14.dp, dialog.left, "14px from the screen's edge")
        assertClose(398.dp, dialog.right, "as wide as the screen less 14px at either side")
        // `min-h-6 px-10 text-center`: centered.
        assertClose(206.dp, (title.left + title.right) / 2, "the title is centered")
        assertClose(16.dp, title.top - dialog.top, "the title 16px under the top")
        assertClose(24.dp, title.height(), "a 16/24 title")
        // The description: 14px under the title (`mt-2` over the header's 6), reading from the left.
        assertClose(54.dp, description.top - dialog.top, "16 + 24 + 8 + 6 under the top")
        assertClose(30.dp, description.left, "from the left edge of the content")
        // One button, at the end of the row: 16px under the description and 36px tall (its 20px label 8px into it), ending 16px inside the box.
        compose.onAllNodesWithTag("hapi-button").assertCountEquals(1)
        compose.onAllNodesWithText("Cancel").assertCountEquals(0)
        assertClose(16.dp + 8.dp, close.top - description.bottom, "the button 16px under the description")
        assertClose(16.dp + 24.dp + 14.dp + description.height() + 16.dp + 36.dp + 16.dp, dialog.height(), "the box wraps its description")
        assertClose(32.dp, dialog.right - close.right, "the label ends 16px inside its button, which ends 16px inside the box")

        compose.onNodeWithText("Close").performClick()
        assertEquals(1, closed)
        compose.onNodeWithTag("hapi-dialog-close").performClick()
        assertEquals(2, closed)
    }

    @Test
    fun `a request that never got through is said to be that, and nothing else is operation failed`() {
        show {
            SessionActionFailureDialog(SessionActionFailure.Reopen("s2", null, neverAnswered = true), onClose = {})
        }
        compose.onNodeWithText("Could not reopen session").assertIsDisplayed()
        compose.onNodeWithText("Could not reach the server. Check the connection and try again.").assertIsDisplayed()
        compose.onAllNodesWithText("Operation failed. Please try again.").assertCountEquals(0)
    }

    @Test
    fun `with nothing to say the dialog says the operation failed`() {
        show { SessionActionFailureDialog(SessionActionFailure.Reopen("s2", null), onClose = {}) }
        compose.onNodeWithText("Operation failed. Please try again.").assertIsDisplayed()
    }

    @Test
    fun `two failures are shown one after the other`() {
        val failures = SessionActionFailures()
        var closed = 0
        show {
            failures.current?.let { failure ->
                SessionActionFailureDialog(failure, onClose = {
                    closed += 1
                    failures.dismiss(failure)
                })
            }
        }
        compose.onAllNodesWithTag("hapi-dialog").assertCountEquals(0)

        failures.report(SessionActionFailure.Archive("s1", "Archive cleanup failed"))
        failures.report(SessionActionFailure.Reopen("s2", "Cannot reopen (missing: cursorSessionId)"))
        compose.onNodeWithText("Archive could not be confirmed").assertIsDisplayed()
        compose.onAllNodesWithText("Could not reopen session").assertCountEquals(0)

        compose.onNodeWithText("Close").performClick()
        compose.onNodeWithText("Could not reopen session").assertIsDisplayed()
        compose.onNodeWithText("Cannot reopen (missing: cursorSessionId)").assertIsDisplayed()
        compose.onAllNodesWithText("Archive could not be confirmed").assertCountEquals(0)

        compose.onNodeWithText("Close").performClick()
        compose.onAllNodesWithTag("hapi-dialog").assertCountEquals(0)
        assertEquals(2, closed)
    }

    private fun show(content: @Composable () -> Unit) {
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                Surface(Modifier.fillMaxSize(), color = MaterialTheme.colorScheme.background) {
                    Box(Modifier.fillMaxSize()) { content() }
                }
            }
        }
        compose.waitForIdle()
    }

    private fun assertClose(expected: Dp, actual: Dp, message: String? = null) {
        assertTrue(abs(expected.value - actual.value) <= 0.8f, "$message: expected $expected, was $actual")
    }

    private fun DpRect.height(): Dp = bottom - top

    private fun SemanticsNode.rect(): DpRect {
        val px = compose.density.density
        fun dp(v: Float) = Dp(v / px)
        val origin = positionInRoot
        return DpRect(dp(origin.x), dp(origin.y), dp(origin.x + size.width), dp(origin.y + size.height))
    }

    private fun tag(tag: String): DpRect = compose.onNodeWithTag(tag, useUnmergedTree = true).fetchSemanticsNode().rect()

    private fun tagButton(text: String): DpRect = compose.onNodeWithText(text, useUnmergedTree = true).fetchSemanticsNode().rect()

    private fun box(text: String): DpRect = compose.onNodeWithText(text, useUnmergedTree = true).fetchSemanticsNode().rect()
}
