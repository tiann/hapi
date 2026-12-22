package app.hapi.companion.feature.sessions

import android.content.Context
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.test.core.app.ApplicationProvider
import app.hapi.companion.R
import app.hapi.companion.ui.theme.HapiTheme
import app.hapi.protocol.wire.SessionSummary
import app.hapi.protocol.wire.SessionSummaryMetadata
import kotlin.test.assertEquals
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/**
 * Long-press sheet gating (web `SessionActionMenu`): Archive follows `canArchive`
 * (connected, or a CLI still owns the row by lifecycle); Reopen and Delete follow
 * `!sessionActive` on their own.
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "en-w411dp-h890dp-xxhdpi")
class SessionActionsSheetTest {
    @get:Rule val compose = createComposeRule()

    private val context: Context = ApplicationProvider.getApplicationContext()
    private fun label(id: Int): String = context.getString(id)

    private val calls = mutableListOf<String>()
    private var dismissed = 0

    private fun row(active: Boolean, unread: Boolean = false, lifecycleState: String? = null): SessionRowUi = SessionRowUi(
        summary = SessionSummary(
            id = "s1",
            active = active,
            activeAt = 0,
            updatedAt = 0,
            hasConversationContent = true,
            metadata = lifecycleState?.let { SessionSummaryMetadata(path = "/repo", lifecycleState = it) },
        ),
        title = "Fixture sweep",
        subtitle = null,
        meta = null,
        flavor = "claude",
        unread = unread,
    )

    private fun mount(row: SessionRowUi) {
        compose.setContent {
            HapiTheme {
                SessionActionsSheet(
                    row = row,
                    onDismiss = { dismissed++ },
                    onSetPinMode = { calls += "pin:${it.wire}" },
                    onCopyReference = { calls += "copy:${row.id}" },
                    onArchive = { calls += "archive:${row.id}" },
                    onRename = { calls += "rename:${row.id}" },
                    onReopen = { calls += "reopen:${row.id}" },
                    onDelete = { calls += "delete:${row.id}" },
                    onMarkRead = { calls += "read:${row.id}" },
                )
            }
        }
        compose.waitForIdle()
    }

    @Test
    fun `a live session offers Archive and never Reopen or Delete`() {
        mount(row(active = true))
        compose.onNodeWithText(label(R.string.sessions_action_archive)).assertExists()
        compose.onNodeWithText(label(R.string.sessions_action_reopen)).assertDoesNotExist()
        compose.onNodeWithText(label(R.string.sessions_action_delete)).assertDoesNotExist()
    }

    @Test
    fun `an inactive session offers Reopen and Delete but not Archive`() {
        mount(row(active = false))
        compose.onNodeWithText(label(R.string.sessions_action_reopen)).assertExists()
        compose.onNodeWithText(label(R.string.sessions_action_delete)).assertExists()
        compose.onNodeWithText(label(R.string.sessions_action_archive)).assertDoesNotExist()
    }

    @Test
    fun `an inactive session whose agent is still running offers Archive beside Reopen and Delete`() {
        // Web `SessionList.tsx` canArchive = s.active || isLiveLifecycleState(lifecycleState),
        // while Reopen/Delete follow !sessionActive on their own; the hub's
        // POST /sessions/:id/archive takes these split-brain rows on purpose
        // (tiann/hapi#916, #1820). The row lost its socket but a CLI still owns it.
        mount(row(active = false, lifecycleState = "running"))
        compose.onNodeWithText(label(R.string.sessions_action_archive)).assertExists()
        compose.onNodeWithText(label(R.string.sessions_action_reopen)).assertExists()
        compose.onNodeWithText(label(R.string.sessions_action_delete)).assertExists()
    }

    @Test
    fun `an inactive session whose agent is idle offers Archive beside Reopen and Delete`() {
        // `idle` is a live lifecycle too (tiann/hapi#1820).
        mount(row(active = false, lifecycleState = "idle"))
        compose.onNodeWithText(label(R.string.sessions_action_archive)).assertExists()
        compose.onNodeWithText(label(R.string.sessions_action_reopen)).assertExists()
        compose.onNodeWithText(label(R.string.sessions_action_delete)).assertExists()
    }

    @Test
    fun `an archived inactive session offers no Archive`() {
        mount(row(active = false, lifecycleState = "archived"))
        compose.onNodeWithText(label(R.string.sessions_action_archive)).assertDoesNotExist()
        compose.onNodeWithText(label(R.string.sessions_action_reopen)).assertExists()
        compose.onNodeWithText(label(R.string.sessions_action_delete)).assertExists()
    }

    @Test
    fun `archive routes to its own callback and leaves closing to the caller`() {
        mount(row(active = true))
        compose.onNodeWithText(label(R.string.sessions_action_archive)).performClick()
        compose.waitForIdle()
        assertEquals(listOf("archive:s1"), calls)
        // The screen closes the sheet after wiring its action (B-M3ce pattern).
        assertEquals(0, dismissed)
    }

    @Test
    fun `copy reference hands the row to the caller and leaves closing to the caller`() {
        mount(row(active = false))
        compose.onNodeWithText(label(R.string.sessions_action_copy_reference)).performClick()
        compose.waitForIdle()
        assertEquals(listOf("copy:s1"), calls)
        assertEquals(0, dismissed)
    }

    @Test
    fun `mark read is offered on an unread row`() {
        mount(row(active = false, unread = true))
        compose.onNodeWithText(label(R.string.sessions_action_mark_read)).assertExists()
    }

    @Test
    fun `mark read is absent on a read row`() {
        mount(row(active = false, unread = false))
        compose.onNodeWithText(label(R.string.sessions_action_mark_read)).assertDoesNotExist()
    }
}
