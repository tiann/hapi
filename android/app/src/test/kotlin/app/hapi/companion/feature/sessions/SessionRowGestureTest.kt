package app.hapi.companion.feature.sessions

import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.material3.Surface
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.longClick
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performSemanticsAction
import androidx.compose.ui.test.performTouchInput
import androidx.compose.ui.test.swipe
import androidx.compose.ui.unit.dp
import app.hapi.companion.ui.theme.HapiTheme
import app.hapi.protocol.wire.SessionSummary
import kotlin.test.assertEquals
import kotlin.test.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/**
 * What a finger does to a session row, now that the row is not a card to be
 * brushed aside: a tap opens the conversation, a long press opens the web's
 * action menu, and a drag — sideways, wherever the row is — opens nothing and
 * acts on nothing. The list still scrolls under a vertical drag.
 *
 * (The actions themselves — pin, archive, reopen, delete — are the long-press
 * menu's, and are covered by the tests that drive [SessionListScreen].)
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "w412dp-h915dp-xxhdpi")
class SessionRowGestureTest {
    @get:Rule val compose = createComposeRule()

    private fun row(id: String) = SessionRowUi(
        summary = SessionSummary(id = id, active = true),
        title = "Row $id",
        projectLabel = "repo/app",
        worktreeLabel = null,
        flavor = "claude",
        unread = false,
    )

    /** The list with [rows] above the directories, keeping count of what was opened and long-pressed. */
    private fun mount(rows: List<SessionRowUi>, opened: MutableList<String>, longPressed: MutableList<String>) {
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                Surface(Modifier.fillMaxSize()) {
                    SessionRows(
                        sections = listOf(SessionSectionUi(SessionSectionKind.PINNED, rows)),
                        previewLimit = 8,
                        detailedStatus = false,
                        nowMs = 0L,
                        onOpen = { id, _ -> opened += id },
                        onLongPress = { row, _: Offset -> longPressed += row.id },
                        onToggleGroup = {},
                    )
                }
            }
        }
        compose.waitForIdle()
    }

    @Test
    fun `a tap opens the conversation, a long press the action menu`() {
        val opened = ArrayList<String>()
        val longPressed = ArrayList<String>()
        mount(listOf(row("live")), opened, longPressed)

        compose.onNodeWithTag("session-row-live").performClick()
        compose.waitForIdle()
        assertEquals(listOf("live"), opened)

        compose.onNodeWithTag("session-row-live").performTouchInput { longClick() }
        compose.waitForIdle()
        assertEquals(listOf("live"), longPressed, "the long press is the way to act on a row")
        assertEquals(listOf("live"), opened, "and it is not also a tap")
    }

    @Test
    fun `a drag aside or back opens nothing and acts on nothing - the row has no swipe actions`() {
        val opened = ArrayList<String>()
        val longPressed = ArrayList<String>()
        mount(listOf(row("live"), row("gone")), opened, longPressed)

        compose.onNodeWithTag("session-row-live").performTouchInput { swipe(center, center + Offset(80.dp.toPx(), 0f), 250) }
        compose.waitForIdle()
        compose.onNodeWithTag("session-row-gone").performTouchInput { swipe(center, center - Offset(80.dp.toPx(), 0f), 250) }
        compose.waitForIdle()

        assertEquals(emptyList<String>(), opened, "a sideways drag is not a tap: nothing is opened")
        assertEquals(emptyList<String>(), longPressed, "and no menu either")
        compose.onNodeWithTag("session-row-live").assertExists("the row is still there, as it was")
        compose.onNodeWithTag("session-row-gone").assertExists()
    }

    @Test
    fun `a slow sideways drag opens no menu either - the movement cancels the press`() {
        val opened = ArrayList<String>()
        val longPressed = ArrayList<String>()
        mount(listOf(row("live")), opened, longPressed)

        // Slow enough that the long-press timeout passes while the finger is still down: the
        // sideways movement, consumed as it crosses the touch slop, is what keeps the menu shut.
        compose.onNodeWithTag("session-row-live").performTouchInput { swipe(center, center + Offset(80.dp.toPx(), 0f), 1_000) }
        compose.waitForIdle()
        assertEquals(emptyList<String>(), opened)
        assertEquals(emptyList<String>(), longPressed, "a finger that moved and then held opens no menu")
    }

    @Test
    fun `activating the row - a keyboard, TalkBack - opens it, even after a drag`() {
        val opened = ArrayList<String>()
        val longPressed = ArrayList<String>()
        mount(listOf(row("live")), opened, longPressed)

        compose.onNodeWithTag("session-row-live").performTouchInput { swipe(center, center + Offset(80.dp.toPx(), 0f), 250) }
        compose.waitForIdle()
        assertEquals(emptyList<String>(), opened, "the drag opened nothing")

        compose.onNodeWithTag("session-row-live").performSemanticsAction(SemanticsActions.OnClick)
        compose.waitForIdle()
        assertEquals(listOf("live"), opened, "the row's own click is as it ever was: activating it opens")
    }

    @Test
    fun `a row inside a directory opens by a tap only - not by a drag`() {
        val opened = ArrayList<String>()
        val rows = listOf(row("live"))
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                Surface(Modifier.fillMaxSize()) {
                    SessionRows(
                        sections = listOf(
                            SessionSectionUi(SessionSectionKind.DIRECTORY, rows, title = "code/row-states", key = "k", collapsed = false),
                        ),
                        previewLimit = 8,
                        detailedStatus = false,
                        nowMs = 0L,
                        onOpen = { id, _ -> opened += id },
                        onLongPress = { _, _: Offset -> },
                        onToggleGroup = {},
                    )
                }
            }
        }
        compose.waitForIdle()

        compose.onNodeWithTag("session-row-live").performTouchInput { swipe(center, center + Offset(80.dp.toPx(), 0f), 250) }
        compose.waitForIdle()
        assertEquals(emptyList<String>(), opened, "a drag on a row in a directory opens nothing either")

        compose.onNodeWithTag("session-row-live").performClick()
        compose.waitForIdle()
        assertEquals(listOf("live"), opened, "a deliberate tap does")
    }

    @Test
    fun `the list still scrolls by a vertical drag, and no row opens under it`() {
        val opened = ArrayList<String>()
        val longPressed = ArrayList<String>()
        // More rows than the screen holds, all in one tall item: a drag has somewhere to take the list.
        mount((0 until 40).map { row("row-%02d".format(it)) }, opened, longPressed)
        val far = compose.onNodeWithTag("session-row-row-10")
        val before = far.fetchSemanticsNode().positionInRoot.y

        // A row in sight, dragged up by most of the screen: the finger stays on the screen.
        compose.onNodeWithTag("session-row-row-15").performTouchInput { swipe(center, center - Offset(0f, 300.dp.toPx()), 250) }
        compose.waitForIdle()

        assertEquals(0, opened.size, "no row opens under the scrolling finger")
        assertEquals(0, longPressed.size)
        assertTrue(far.fetchSemanticsNode().positionInRoot.y < before, "the list scrolled under the finger")
    }
}
