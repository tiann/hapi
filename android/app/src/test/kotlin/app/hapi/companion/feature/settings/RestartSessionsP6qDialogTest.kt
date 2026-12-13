package app.hapi.companion.feature.settings

import androidx.compose.material3.Surface
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import app.hapi.companion.ui.theme.HapiTheme
import app.hapi.protocol.wire.SessionRestartOutcomes
import app.hapi.protocol.wire.SessionRestartResponse
import app.hapi.protocol.wire.SessionRestartRun
import app.hapi.protocol.wire.SessionRestartRunResult
import app.hapi.protocol.wire.SessionRestartRunStates
import app.hapi.protocol.wire.SessionRestartStatuses
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode
import kotlin.test.assertEquals
import kotlin.test.assertTrue

/**
 * P6q B and C in the dialogs themselves (web `RestartSessionDialog.tsx` and
 * `RestartSessionsDialog.tsx`):
 *
 * - one session: the question names the session, the confirm asks, a refusal
 *   the hub threw (429 `restart_too_soon`) is said under it in this app's words,
 *   and an answer of `skipped` is said like a row of a run rather than as an
 *   error;
 * - a run: a page that lost track of it offers "Keep watching" instead of a
 *   Cancel it can no longer trust, and says why in words that are about the page
 *   and not about the hub's internals.
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "en")
class RestartSessionsP6qDialogTest {
    @get:Rule val compose = createComposeRule()

    private var confirms = 0
    private var dismisses = 0
    private var resumes = 0

    private fun mountSingle(state: SingleRestartState) {
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                Surface {
                    RestartSessionDialog(
                        state = state,
                        sessionName = "Refactor the parser",
                        onConfirm = { confirms += 1 },
                        onDismiss = { dismisses += 1 },
                    )
                }
            }
        }
        compose.waitForIdle()
    }

    @Test
    fun `the question names the session and asks the hub on its confirm`() {
        mountSingle(SingleRestartState(stage = SingleRestartStage.CONFIRM, sessionId = "s1"))

        compose.onNodeWithText("Restart this session?").assertExists()
        compose.onNodeWithText(
            "The process of \"Refactor the parser\" is ended and the session opened again on the build its machine's runner starts now. A turn under way goes with it.",
        ).assertExists()
        compose.onNodeWithTag("restart-one-confirm").performClick()
        compose.waitForIdle()
        assertEquals(1, confirms)
    }

    @Test
    fun `nothing is drawn while nothing is open`() {
        mountSingle(SingleRestartState())

        compose.onNodeWithText("Restart this session?").assertDoesNotExist()
    }

    @Test
    fun `a restart refused too soon says what to do, and the question stays open`() {
        // 429: the hub's `restart_too_soon`. Not an error toast, not a bare code: the sentence is the waiting itself.
        mountSingle(
            SingleRestartState(
                stage = SingleRestartStage.CONFIRM,
                sessionId = "s1",
                error = RestartRefusal(code = "restart_too_soon", status = 429),
            ),
        )

        compose.onNodeWithTag("restart-one-error").assertExists()
        compose.onNodeWithText("It was restarted too recently; try again in a moment").assertExists()
        // The confirm is still there to ask again with.
        compose.onNodeWithText("Restart").assertExists()
    }

    @Test
    fun `a session the hub left alone is said in the run's words, not as an error`() {
        mountSingle(
            SingleRestartState(
                stage = SingleRestartStage.SETTLED,
                sessionId = "s1",
                outcome = SessionRestartResponse(ok = false, outcome = SessionRestartOutcomes.SKIPPED, code = "busy_turn"),
            ),
        )

        compose.onNodeWithTag("restart-one-outcome").assertExists()
        compose.onNodeWithText("A turn is in flight in it").assertExists()
        compose.onNodeWithTag("restart-one-error").assertDoesNotExist()
    }

    @Test
    fun `a restart that happened is said, and its confirm is spent`() {
        mountSingle(
            SingleRestartState(
                stage = SingleRestartStage.SETTLED,
                sessionId = "s1",
                outcome = SessionRestartResponse(ok = true, outcome = SessionRestartOutcomes.RESTARTED, afterHostPid = 15_362),
            ),
        )

        compose.onNodeWithText("Restarted").assertExists()
        compose.onNodeWithTag("restart-one-confirm").assertIsNotEnabled()
    }

    @Test
    fun `a run of every session going says why the restart is not asked`() {
        mountSingle(SingleRestartState(stage = SingleRestartStage.CONFIRM, sessionId = "s1", busy = true))

        compose.onNodeWithTag("restart-one-busy").assertExists()
        compose.onNodeWithTag("restart-one-confirm").assertIsNotEnabled()
    }

    @Test
    fun `a run the page lost offers the way back in, and not a cancel it cannot trust`() {
        val run = SessionRestartRun(
            runId = "run-1",
            state = SessionRestartRunStates.RUNNING,
            total = 4,
            done = 2,
            results = listOf(
                SessionRestartRunResult(sessionId = "s1", status = SessionRestartStatuses.RESTARTED),
                SessionRestartRunResult(sessionId = "s2", status = SessionRestartStatuses.QUEUED),
            ),
        )
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                Surface {
                    RestartSessionsDialog(
                        state = RestartSessionsState(
                            stage = RestartStage.RUNNING,
                            run = run,
                            error = RestartFailure.WATCH,
                            refusal = RestartRefusal(status = 401),
                        ),
                        onlineCount = 4,
                        onStart = {},
                        onCancel = {},
                        onRetryFailed = {},
                        onResumeWatching = { resumes += 1 },
                        onDismiss = {},
                    )
                }
            }
        }
        compose.waitForIdle()

        // The refusal's status has words of its own (401: signed out), not the bare code and not a generic failure.
        compose.onNodeWithText("You are signed out; sign in again.").assertExists()
        compose.onNodeWithTag("restart-keep-watching").performClick()
        compose.waitForIdle()
        assertEquals(1, resumes)
        compose.onNodeWithTag("restart-cancel").assertDoesNotExist()
    }

    @Test
    fun `a page that lost the run for no good reason says so, and still offers to watch`() {
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                Surface {
                    RestartSessionsDialog(
                        state = RestartSessionsState(
                            stage = RestartStage.RUNNING,
                            run = SessionRestartRun(runId = "run-1", state = SessionRestartRunStates.RUNNING, total = 2, done = 0),
                            error = RestartFailure.WATCH,
                            refusal = RestartRefusal(),
                        ),
                        onlineCount = 2,
                        onStart = {},
                        onCancel = {},
                        onRetryFailed = {},
                        onResumeWatching = { resumes += 1 },
                        onDismiss = {},
                    )
                }
            }
        }
        compose.waitForIdle()

        compose.onNodeWithText("Lost track of this run; it goes on in the hub.").assertExists()
        compose.onNodeWithTag("restart-keep-watching").assertExists()
        assertTrue(resumes == 0)
    }
}
