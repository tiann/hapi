@file:OptIn(kotlinx.coroutines.ExperimentalCoroutinesApi::class)

package app.hapi.companion.feature.files

import app.hapi.protocol.wire.SessionSummary
import app.hapi.protocol.wire.SessionSummaryMetadata
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.runTest

/**
 * P6w: a page that hangs off one session follows the conversation when the hub
 * hands it to a newer id (`metadata.supersededBySessionId` — a resume, a reopen,
 * a merge). Only a supersession that appears *while the page is open* moves it
 * (web `SessionDetailRoute`'s `observedSessionRef`), and it is reported once.
 *
 * The three routes are the same view-model seam: the files browser, the file
 * viewer, and — in `feature/terminal`'s own test — the terminal.
 */
class SessionFollowTest {

    private fun summary(id: String, supersededBy: String? = null) = SessionSummary(
        id = id,
        metadata = SessionSummaryMetadata(path = "/repo/$id", supersededBySessionId = supersededBy),
    )

    // ------------------------------------------------------------- the rule --

    @Test
    fun `an id the session already carried is not followed, one that appears is`() {
        // Opened on a session the hub had already superseded: the reader came
        // here by name, so the page stays.
        val alreadySuperseded = SessionFollow("s1")
        assertNull(alreadySuperseded.observe("s2"))
        assertNull(alreadySuperseded.observe("s2"))
        assertNull(alreadySuperseded.target)

        // Opened before it was superseded: the transition moves the page, once.
        val following = SessionFollow("s1")
        assertNull(following.observe(null))
        assertEquals("s2", following.observe("s2"))
        assertEquals("s2", following.target)
        // A replacement never chases a replacement.
        assertNull(following.observe("s3"))
        assertEquals("s2", following.target)

        // A page that has not looked at the session yet does not follow either.
        assertNull(SessionFollow("s1").observe("s2"))
    }

    // ------------------------------------------------------- the files page --

    @Test
    fun `the files page follows a session superseded after it opened`() = runTest {
        val sessions = MutableStateFlow(listOf(summary("s1")))
        val viewModel = buildFilesViewModel(sessions)
        viewModel.start()
        advanceUntilIdle()
        assertNull(viewModel.followTarget.value)

        sessions.value = listOf(summary("s1", supersededBy = "s2"))
        advanceUntilIdle()

        assertEquals("s2", viewModel.followTarget.value)
    }

    @Test
    fun `the files page stays on a session that was already superseded when it opened`() = runTest {
        val sessions = MutableStateFlow(listOf(summary("s1", supersededBy = "s2")))
        val viewModel = buildFilesViewModel(sessions)
        viewModel.start()
        advanceUntilIdle()

        assertNull(viewModel.followTarget.value)
    }

    @Test
    fun `a list that has not answered yet is not an observation`() = runTest {
        // The page opened from a restored stack: the list is still empty when it
        // looks, and the first row it gets is the session it was opened on — one
        // the hub had already superseded. That row is the baseline, not a move.
        val sessions = MutableStateFlow(emptyList<SessionSummary>())
        val viewModel = buildFilesViewModel(sessions)
        viewModel.start()
        advanceUntilIdle()
        assertNull(viewModel.followTarget.value)

        sessions.value = listOf(summary("s1", supersededBy = "s2"))
        advanceUntilIdle()

        assertNull(viewModel.followTarget.value)
    }

    // ------------------------------------------------------ the file viewer --

    @Test
    fun `the file viewer follows the session whose workspace the file is read from`() = runTest {
        val sessions = MutableStateFlow(listOf(summary("s1")))
        val viewModel = buildFileViewerViewModel(sessions)
        viewModel.start()
        advanceUntilIdle()
        assertNull(viewModel.followTarget.value)

        sessions.value = listOf(summary("s1", supersededBy = "s9"))
        advanceUntilIdle()

        assertEquals("s9", viewModel.followTarget.value)
    }

    @Test
    fun `the file viewer opened on a superseded session keeps reading through it`() = runTest {
        val sessions = MutableStateFlow(listOf(summary("s1", supersededBy = "s9")))
        val viewModel = buildFileViewerViewModel(sessions)
        viewModel.start()
        advanceUntilIdle()

        assertNull(viewModel.followTarget.value)
    }

    // --------------------------------------------------------------- builders --

    private fun TestScope.buildFilesViewModel(sessions: MutableStateFlow<List<SessionSummary>>): FilesViewModel =
        FilesViewModel(
            sessionId = "s1",
            gateway = FakeFilesGateway(),
            scope = CoroutineScope(SupervisorJob() + StandardTestDispatcher(testScheduler)),
            sessions = sessions,
        )

    private fun TestScope.buildFileViewerViewModel(sessions: MutableStateFlow<List<SessionSummary>>): FileViewerViewModel {
        val dispatcher = StandardTestDispatcher(testScheduler)
        return FileViewerViewModel(
            sessionId = "s1",
            path = "src/app.ts",
            initialStaged = null,
            initialMode = ViewerMode.FILE,
            focusLine = null,
            gateway = FakeFilesGateway(),
            scope = CoroutineScope(SupervisorJob() + dispatcher),
            sessions = sessions,
            computeDispatcher = dispatcher,
        )
    }
}
