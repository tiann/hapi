package app.hapi.companion.feature.sessions

import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.ui.Modifier
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsEnabled
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import app.hapi.companion.ui.theme.HapiTheme
import app.hapi.data.api.ApiError
import kotlin.test.assertEquals
import kotlin.test.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/**
 * `DeleteSessionDialog` and the one 409 it must read (`DELETE /sessions/:id` →
 * `attached_job_running`).
 *
 * The refusal names the job that got in the way, and that is the whole answer:
 * the hub refuses over a row that is **live** by the read that produced it, so
 * nothing here offers to clear a record — the dialog used to open a second prompt
 * when the body said `canClearStale: true`, a branch no delete route of this hub
 * can reach (2026-12-11 audit, B). A pre-audit hub could still send it for a
 * zombie that held it; this dialog reads the refusal without acting on it.
 *
 * Everything else about the prompt (pending wording, disabled states, geometry)
 * is in `SessionOpsDialogsTest`.
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "en-rUS-w412dp-h915dp-xxhdpi")
class DeleteSessionDialogTest {
    @get:Rule val compose = createComposeRule()

    /** The sentence the red block says of an attached-job 409 (web `dialog.delete.attachedJobConflict`). */
    private val conflictSentence =
        "Not deleted: a background job of this session is still reporting. " +
            "Wait for it to finish, then delete the session again."

    private fun setContent(onConfirm: suspend () -> Unit, onDismiss: () -> Unit = {}) {
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                Surface(Modifier.fillMaxSize(), color = MaterialTheme.colorScheme.background) { Box(Modifier.fillMaxSize()) }
                DeleteSessionDialog(
                    sessionTitle = "fx: event-compact-summary",
                    onConfirm = onConfirm,
                    onDismiss = onDismiss,
                )
            }
        }
        compose.waitForIdle()
    }

    private fun attachedJobRefusal(extra: String): ApiError = ApiError(
        status = 409,
        code = "attached_job_running",
        body = """{"code":"attached_job_running",$extra"job":{"key":"import","label":"Nightly import","status":"running","runId":"run-7","heartbeatAt":2000,"startedAt":1000,"updatedAt":2000},"error":"Cannot delete a session while an attached job is running. Complete or clear it first."}""",
    )

    @Test
    fun `an attached job refusal is named, and nothing is offered to clear`() {
        var deletes = 0
        var dismissed = 0
        setContent(
            onConfirm = {
                deletes += 1
                if (deletes == 1) throw attachedJobRefusal("")
            },
            onDismiss = { dismissed++ },
        )

        compose.onNodeWithText("Delete").performClick()
        compose.waitForIdle()

        assertEquals(1, deletes)
        assertEquals(0, dismissed)
        compose.onNodeWithText(conflictSentence).assertIsDisplayed()
        // The dead branch: no second prompt, and no word about removing a job's record.
        compose.onNodeWithText("Remove stale job record").assertDoesNotExist()
        // The delete prompt is still the one open, ready to ask again.
        compose.onNodeWithText("Delete Session").assertIsDisplayed()
        compose.onNodeWithText("Delete").assertIsEnabled()

        compose.onNodeWithText("Delete").performClick()
        compose.waitForIdle()
        assertEquals(2, deletes)
        assertEquals(1, dismissed)
    }

    @Test
    fun `a canClearStale an older hub still sends opens no second prompt`() {
        // A pre-audit hub answered `canClearStale: true` for a `running` row whose heartbeat had
        // stopped — back when such a row was what held a delete. That field is gone from this
        // build's hub; a client that branched on it kept a prompt nobody could reach, and one that
        // reaches it here would ask the operator to remove a record of *live* work.
        var dismissed = 0
        setContent(
            onConfirm = { throw attachedJobRefusal(""""canClearStale":true,""") },
            onDismiss = { dismissed++ },
        )

        compose.onNodeWithText("Delete").performClick()
        compose.waitForIdle()

        compose.onNodeWithText(conflictSentence).assertIsDisplayed()
        compose.onNodeWithText("Remove stale job record").assertDoesNotExist()
        assertTrue(dismissed == 0, "the prompt stays open for another try")
    }

    @Test
    fun `a refusal body that cannot be read still says the conflict rather than a parse error`() {
        var dismissed = 0
        setContent(
            onConfirm = { throw ApiError(status = 409, code = "attached_job_running", body = "{not json") },
            onDismiss = { dismissed++ },
        )

        compose.onNodeWithText("Delete").performClick()
        compose.waitForIdle()

        compose.onNodeWithText(conflictSentence).assertIsDisplayed()
        assertEquals(0, dismissed)
    }
}
