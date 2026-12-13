@file:OptIn(kotlinx.coroutines.ExperimentalCoroutinesApi::class)

package app.hapi.companion.feature.newsession

import app.hapi.data.api.ApiError
import app.hapi.protocol.wire.LocalImportError
import app.hapi.protocol.wire.LocalImportFlavor
import app.hapi.protocol.wire.LocalImportRequest
import app.hapi.protocol.wire.LocalImportResponse
import app.hapi.protocol.wire.LocalImportResult
import app.hapi.protocol.wire.LocalSessionItem
import app.hapi.protocol.wire.LocalSessionsResponse
import app.hapi.protocol.wire.ReopenSessionResponse
import kotlin.test.Test
import org.junit.Rule
import org.junit.rules.Timeout
import kotlin.test.assertContentEquals
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.withContext
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.JsonPrimitive

/**
 * The generic history import (web `useLocalSessionImport`, `LocalSessionImportDialog.tsx`, and the Claude /
 * Cursor / OpenCode / DSH branches of `NewSession/index.tsx`) as the app's one controller keeps to it.
 */
class LocalImportControllerTest {
    /** A test whose answer never comes must fail, not hang the suite (2026-12-04: one did, for 19 minutes). */
    @get:Rule val watchdog: Timeout = Timeout.seconds(30)


    private class Gateway : LocalImportGateway {
        val listCalls = mutableListOf<Triple<LocalImportFlavor, String?, String?>>()
        val importCalls = mutableListOf<Pair<LocalImportFlavor, LocalImportRequest>>()
        val reopenCalls = mutableListOf<String>()
        var listResult: LocalSessionsResponse = LocalSessionsResponse(success = true, sessions = emptyList())
        var listThrows: Exception? = null
        var listWait: CompletableDeferred<Unit>? = null
        /** When set, the first call's answer waits for it even past a cancellation — an answer that arrives late. */
        var firstAnswerHeld: CompletableDeferred<Unit>? = null
        private var listCallsSoFar = 0
        var importResult: LocalImportResponse = LocalImportResponse(success = true)
        var importThrows: Exception? = null
        var importWait: CompletableDeferred<Unit>? = null
        var reopenResult = ReopenSessionResponse(sessionId = "hapi-reopened", resumed = true)

        override suspend fun localSessions(flavor: LocalImportFlavor, cwd: String?, machineId: String?): LocalSessionsResponse {
            listCalls.add(Triple(flavor, cwd, machineId))
            if (listCallsSoFar++ == 0) firstAnswerHeld?.let { withContext(NonCancellable) { it.await() } }
            listWait?.await()
            listThrows?.let { throw it }
            return listResult
        }

        override suspend fun importLocalSessions(flavor: LocalImportFlavor, request: LocalImportRequest): LocalImportResponse {
            importCalls.add(flavor to request)
            importWait?.await()
            importThrows?.let { throw it }
            return importResult
        }

        override suspend fun reopenSession(sessionId: String): ReopenSessionResponse {
            reopenCalls.add(sessionId)
            return reopenResult
        }
    }

    private class Rig(flavor: LocalImportFlavor, scope: TestScope) {
        val gateway = Gateway()
        val adopted = mutableListOf<String>()
        var refreshes = 0
        val said = mutableListOf<LocalImportNotice>()
        val controller = LocalImportController(
            scope = scope,
            flavor = flavor,
            gateway = gateway,
            strings = when (flavor) {
                LocalImportFlavor.Claude -> LocalImportStrings.claude()
                LocalImportFlavor.Cursor -> LocalImportStrings.cursor()
                LocalImportFlavor.Opencode -> LocalImportStrings.opencode()
                LocalImportFlavor.Dsh -> LocalImportStrings.dsh()
            },
            applyDirectory = { adopted.add(it) },
            refreshSessions = { refreshes++ },
            say = { said.add(it) },
        )
    }

    private fun session(
        id: String,
        cwd: String? = "/data/github/hapi",
        hapiSessionId: String? = null,
        importState: String? = null,
    ): LocalSessionItem = LocalSessionItem(
        id = id,
        title = "Session $id",
        lastUserMessage = "message $id",
        cwd = cwd,
        file = "/store/$id.jsonl",
        modifiedAt = 1_700_000_000_000,
        messageCount = 3,
        hapiSessionId = hapiSessionId,
        importState = importState,
    )

    private fun result(
        id: String,
        hapiSessionId: String? = "hapi-$id",
        action: String = "created",
        error: LocalImportError? = null,
    ) = LocalImportResult(sessionId = id, claudeSessionId = id, cursorSessionId = id, opencodeSessionId = id, dshSessionId = id, hapiSessionId = hapiSessionId, action = action, error = error)

    // ---------------------------------------------------------------- the scan --

    @Test
    fun `the list is asked for with the form's trimmed directory and machine, once the picker opens`() = runTest {
        val rig = Rig(LocalImportFlavor.Claude, this)
        rig.gateway.listResult = LocalSessionsResponse(success = true, sessions = listOf(session("a"), session("b")), machineId = "m-echo")
        assertFalse(rig.controller.state.value.loading, "nothing is asked for before the picker opens (web `auto: false`)")
        assertTrue(rig.gateway.listCalls.isEmpty())

        rig.controller.openDialog("  /repo  ", "m1")
        assertTrue(rig.controller.state.value.open)
        advanceUntilIdle()

        val call = rig.gateway.listCalls.single()
        assertEquals(LocalImportFlavor.Claude, call.first)
        assertEquals("/repo", call.second, "the form's directory, trimmed")
        assertEquals("m1", call.third)
        val state = rig.controller.state.value
        assertFalse(state.loading)
        assertEquals(listOf("a", "b"), state.sessions.map { it.id })
        assertEquals("m-echo", state.machineId, "the machine the answer names")
        assertNull(state.error)
    }

    @Test
    fun `a soft failure is the scan's error with an empty list`() = runTest {
        val rig = Rig(LocalImportFlavor.Dsh, this)
        rig.gateway.listResult = LocalSessionsResponse(success = false, sessions = emptyList(), error = "No online machine available for DSH history import", machineId = "m1")
        rig.controller.openDialog("/repo", "m1")
        advanceUntilIdle()
        val state = rig.controller.state.value
        assertEquals("No online machine available for DSH history import", state.error)
        assertEquals(emptyList(), state.sessions)
        assertEquals("m1", state.machineId)
        assertFalse(state.loading)
    }

    @Test
    fun `a hard failure is said in the hub's words`() = runTest {
        val rig = Rig(LocalImportFlavor.Cursor, this)
        rig.gateway.listThrows = ApiError.from(503, "{\"success\":false,\"error\":\"Cursor runner does not support local history import\",\"sessions\":[]}")
        rig.controller.openDialog("/repo", "m1")
        advanceUntilIdle()
        assertEquals("Cursor runner does not support local history import", rig.controller.state.value.error)
        assertFalse(rig.controller.state.value.loading)
    }

    @Test
    fun `an answer that is no longer the latest never touches state`() = runTest {
        val rig = Rig(LocalImportFlavor.Opencode, this)
        rig.gateway.firstAnswerHeld = CompletableDeferred()
        rig.controller.openDialog("/first", "m1")
        assertTrue(rig.controller.state.value.loading)
        // The first scan is on its way now — held by the gateway.
        advanceUntilIdle()
        assertEquals(1, rig.gateway.listCalls.size)
        rig.controller.close()
        rig.gateway.listResult = LocalSessionsResponse(success = true, sessions = listOf(session("new")), machineId = "m1")
        rig.controller.openDialog("/second", "m1")
        advanceUntilIdle()
        assertEquals(listOf("new"), rig.controller.state.value.sessions.map { it.id })

        // The first answer arrives now, after the second one: dropped.
        rig.gateway.listResult = LocalSessionsResponse(success = false, sessions = listOf(session("stale")), error = "stale")
        rig.gateway.firstAnswerHeld!!.complete(Unit)
        advanceUntilIdle()
        val state = rig.controller.state.value
        assertEquals(listOf("new"), state.sessions.map { it.id })
        assertNull(state.error)
        assertFalse(state.loading)
        assertContentEquals(listOf("/first", "/second"), rig.gateway.listCalls.map { it.second })
    }

    @Test
    fun `a blank directory sends no cwd`() = runTest {
        val rig = Rig(LocalImportFlavor.Claude, this)
        rig.controller.openDialog("   ", "m1")
        advanceUntilIdle()
        assertEquals(Triple<LocalImportFlavor, String?, String?>(LocalImportFlavor.Claude, null, "m1"), rig.gateway.listCalls.single())
    }

    // ------------------------------------------------------ the dialog's state --

    @Test
    fun `opening starts from the strip's choice, every directory and no query`() = runTest {
        val rig = Rig(LocalImportFlavor.Claude, this)
        rig.gateway.listResult = LocalSessionsResponse(
            success = true,
            sessions = listOf(session("a"), session("b", cwd = "/data/github/notes")),
            machineId = "m1",
        )
        // The strip's choice from an earlier opening.
        rig.controller.openDialog("/data/github/hapi", "m1")
        advanceUntilIdle()
        rig.controller.toggle("a")
        rig.controller.setQuery("old")
        rig.controller.setDirectory("/data/github/notes")
        rig.controller.close()

        rig.controller.openDialog("/data/github/hapi", "m1")
        assertEquals(emptySet(), rig.controller.state.value.dialogSelection, "nothing is chosen on the strip yet")
        assertEquals(LocalImportLogic.ALL_DIRECTORIES, rig.controller.state.value.directory)
        assertEquals("", rig.controller.state.value.query)
    }

    @Test
    fun `the filter becomes the form's directory once the scan settles, when that has sessions`() = runTest {
        val rig = Rig(LocalImportFlavor.Claude, this)
        rig.gateway.listResult = LocalSessionsResponse(
            success = true,
            sessions = listOf(session("a", cwd = "/data/github/hapi"), session("b", cwd = "/data/github/notes")),
            machineId = "m1",
        )
        rig.controller.openDialog("/data/github/hapi", "m1")
        advanceUntilIdle()
        assertEquals("/data/github/hapi", rig.controller.state.value.directory)
        assertEquals(listOf("a"), LocalImportLogic.filterSessions(rig.controller.state.value.sessions, rig.controller.state.value.directory, "").map { it.id })
    }

    @Test
    fun `the filter stays on every directory when the form's directory has no sessions`() = runTest {
        val rig = Rig(LocalImportFlavor.Claude, this)
        rig.gateway.listResult = LocalSessionsResponse(success = true, sessions = listOf(session("a", cwd = "/elsewhere")), machineId = "m1")
        rig.controller.openDialog("/data/github/hapi", "m1")
        advanceUntilIdle()
        assertEquals(LocalImportLogic.ALL_DIRECTORIES, rig.controller.state.value.directory)
    }

    @Test
    fun `a filter the user picked is not replaced when the scan settles`() = runTest {
        val rig = Rig(LocalImportFlavor.Claude, this)
        rig.gateway.listWait = CompletableDeferred()
        rig.gateway.listResult = LocalSessionsResponse(success = true, sessions = listOf(session("a")), machineId = "m1")
        rig.controller.openDialog("/data/github/hapi", "m1")
        assertTrue(rig.controller.state.value.loading)
        rig.controller.setDirectory("/data/github/hapi")
        rig.gateway.listWait!!.complete(Unit)
        advanceUntilIdle()
        assertEquals("/data/github/hapi", rig.controller.state.value.directory, "the user's own pick")
    }

    @Test
    fun `the checkboxes, select all and clear all`() = runTest {
        val rig = Rig(LocalImportFlavor.Claude, this)
        rig.gateway.listResult = LocalSessionsResponse(success = true, sessions = listOf(session("a"), session("b")), machineId = "m1")
        rig.controller.openDialog("/repo", "m1")
        advanceUntilIdle()
        rig.controller.toggle("a")
        assertEquals(setOf("a"), rig.controller.state.value.dialogSelection)
        rig.controller.toggle("a")
        assertEquals(emptySet(), rig.controller.state.value.dialogSelection)
        rig.controller.selectAll()
        assertEquals(linkedSetOf("a", "b"), rig.controller.state.value.dialogSelection)
        rig.controller.setQuery("Session b")
        rig.controller.selectAll()
        assertEquals(setOf("b"), rig.controller.state.value.dialogSelection, "select all checks the filtered rows, replacing what was checked")
        rig.controller.clearSelection()
        assertEquals(emptySet(), rig.controller.state.value.dialogSelection)
    }

    @Test
    fun `nothing is toggled while a scan or an import runs`() = runTest {
        val rig = Rig(LocalImportFlavor.Claude, this)
        rig.gateway.listWait = CompletableDeferred()
        rig.controller.openDialog("/repo", "m1")
        rig.controller.toggle("a")
        rig.controller.selectAll()
        assertEquals(emptySet(), rig.controller.state.value.dialogSelection)
        rig.gateway.listWait!!.complete(Unit)
        advanceUntilIdle()
    }

    // --------------------------------------------------------- the two imports --

    @Test
    fun `confirming one row chooses it on the strip, adopts its directory and closes`() = runTest {
        val rig = Rig(LocalImportFlavor.Claude, this)
        rig.gateway.listResult = LocalSessionsResponse(success = true, sessions = listOf(session("a"), session("b")), machineId = "m1")
        rig.controller.openDialog("/repo", "m1")
        advanceUntilIdle()
        rig.controller.toggle("a")
        rig.controller.confirm()
        val state = rig.controller.state.value
        assertFalse(state.open)
        assertEquals("a", state.selectedSessionId)
        assertEquals("Session a", state.selectedSession?.title)
        assertEquals(listOf("/data/github/hapi"), rig.adopted)
        assertTrue(rig.gateway.importCalls.isEmpty(), "nothing is imported yet: Create imports it")
    }

    @Test
    fun `confirming one row that is no longer listed leaves the dialog open`() = runTest {
        val rig = Rig(LocalImportFlavor.Claude, this)
        rig.controller.openDialog("/repo", "m1")
        advanceUntilIdle()
        rig.controller.toggle("gone")
        rig.controller.confirm()
        assertTrue(rig.controller.state.value.open)
        assertNull(rig.controller.state.value.selectedSessionId)
    }

    @Test
    fun `confirming nothing does nothing`() = runTest {
        val rig = Rig(LocalImportFlavor.Claude, this)
        rig.controller.openDialog("/repo", "m1")
        advanceUntilIdle()
        rig.controller.confirm()
        assertTrue(rig.controller.state.value.open)
        assertTrue(rig.gateway.importCalls.isEmpty())
    }

    @Test
    fun `confirming many rows imports them all, says so, refreshes and closes`() = runTest {
        val rig = Rig(LocalImportFlavor.Claude, this)
        rig.gateway.listResult = LocalSessionsResponse(success = true, sessions = listOf(session("a"), session("b")), machineId = "m-echo")
        rig.controller.openDialog("  /repo  ", "m1")
        advanceUntilIdle()
        rig.controller.selectAll()
        rig.gateway.importResult = LocalImportResponse(
            success = true,
            results = listOf(result("a"), result("b", action = "updated", hapiSessionId = "hapi-b", error = null).copy(appended = 4)),
            machineId = "m-echo",
        )
        rig.controller.confirm()
        advanceUntilIdle()

        val (flavor, request) = rig.gateway.importCalls.single()
        assertEquals(LocalImportFlavor.Claude, flavor)
        assertEquals(listOf("a", "b"), request.sessionIds)
        assertEquals(JsonPrimitive("/repo"), request.toJsonObject()["cwd"])
        assertEquals("m-echo", request.machineId, "the listing machine")
        assertEquals(1, rig.refreshes)
        assertEquals(listOf(LocalImportNotice("Claude sessions imported", "Imported 2 Claude sessions.")), rig.said)
        val state = rig.controller.state.value
        assertFalse(state.open, "no failure: the dialog closes")
        assertNull(state.selectedSessionId)
        assertFalse(state.importing)
        assertNull(state.notice)
        assertEquals(2, rig.gateway.listCalls.size, "the list is asked for again")
    }

    @Test
    fun `Cursor's rows count only when created`() = runTest {
        val rig = Rig(LocalImportFlavor.Cursor, this)
        rig.controller.openDialog("/repo", "m1")
        advanceUntilIdle()
        rig.controller.bulkImport(listOf("a", "b"))
        rig.gateway.importResult = LocalImportResponse(
            results = listOf(result("a", action = "updated").copy(appended = 2), result("b", action = "created")),
        )
        rig.controller.bulkImport(listOf("a", "b"))
        advanceUntilIdle()
        // The first call saw the default (empty) answer: nothing imported, nothing failed — the dialog closes silently.
        // The second: `a` was only updated (not counted for Cursor), `b` created.
        assertEquals(listOf(LocalImportNotice("Cursor sessions imported", "Imported 1 Cursor sessions.")), rig.said)
        assertFalse(rig.controller.state.value.open)
    }

    @Test
    fun `a batch that made nothing and failed nothing closes without a word`() = runTest {
        val rig = Rig(LocalImportFlavor.Claude, this)
        rig.gateway.listResult = LocalSessionsResponse(success = true, sessions = listOf(session("a"), session("b")), machineId = "m1")
        rig.controller.openDialog("/repo", "m1")
        advanceUntilIdle()
        rig.controller.selectAll()
        rig.gateway.importResult = LocalImportResponse(
            results = listOf(result("a", action = "unchanged"), result("b", hapiSessionId = "hapi-b", action = "unchanged")),
        )
        rig.controller.confirm()
        advanceUntilIdle()
        assertTrue(rig.said.isEmpty())
        assertFalse(rig.controller.state.value.open)
        assertEquals(0, rig.refreshes, "the list is not asked for again when nothing came in")
        assertNull(rig.controller.state.value.selectedSessionId)
    }

    @Test
    fun `a row that failed keeps the dialog open and says which`() = runTest {
        val rig = Rig(LocalImportFlavor.Claude, this)
        rig.controller.openDialog("/repo", "m1")
        advanceUntilIdle()
        rig.controller.toggle("a")
        rig.controller.toggle("b")
        rig.gateway.importResult = LocalImportResponse(
            success = false,
            results = listOf(result("a"), result("b", hapiSessionId = null, error = LocalImportError(code = "session_active", message = "busy"))),
        )
        rig.controller.confirm()
        advanceUntilIdle()

        val notice = LocalImportNotice("Claude import failed", "1 sessions failed: Stop the active Hapi Claude session before importing newer native history.")
        assertEquals(listOf(LocalImportNotice("Claude sessions imported", "Imported 1 Claude sessions."), notice), rig.said)
        val state = rig.controller.state.value
        assertTrue(state.open, "the dialog stays open")
        assertEquals(notice.body, state.notice, "said in the dialog too: the app's toasts are under it")
        assertEquals(1, rig.refreshes)
        assertEquals(setOf("a", "b"), state.dialogSelection, "the checkboxes are kept for another try")
    }

    @Test
    fun `a thrown failure is said and keeps the dialog open`() = runTest {
        val rig = Rig(LocalImportFlavor.Opencode, this)
        rig.controller.openDialog("/repo", "m1")
        advanceUntilIdle()
        rig.controller.toggle("a")
        rig.controller.toggle("b")
        rig.gateway.importThrows = ApiError.from(503, "{\"success\":false,\"error\":\"No online machine available for OpenCode history import\",\"results\":[]}")
        rig.controller.confirm()
        advanceUntilIdle()
        // The hub's own sentence out of the body, as the web's `apiErrorMessage` reads it.
        assertEquals(listOf(LocalImportNotice("OpenCode import failed", "No online machine available for OpenCode history import")), rig.said)
        assertTrue(rig.controller.state.value.open)
        assertFalse(rig.controller.state.value.importing)
    }

    @Test
    fun `the import of a Create sends the request, and reopens what it made`() = runTest {
        val rig = Rig(LocalImportFlavor.Dsh, this)
        rig.gateway.importResult = LocalImportResponse(results = listOf(result("d1", hapiSessionId = "hapi-d1", action = "created")))
        val outcome = rig.controller.importAtCreate(LocalImportRequest(sessionIds = listOf("d1"), cwd = "/repo", machineId = "m1"))
        assertEquals(LocalImportAtCreateResult.Imported("hapi-reopened"), outcome)
        assertEquals(listOf("hapi-d1"), rig.gateway.reopenCalls)
        assertFalse(rig.controller.state.value.importingAtCreate)
    }

    @Test
    fun `a row that failed at Create is said in the flavor's words`() = runTest {
        val rig = Rig(LocalImportFlavor.Dsh, this)
        rig.gateway.importResult = LocalImportResponse(results = listOf(result("d1", hapiSessionId = null, error = LocalImportError(code = "transcript_too_large", message = "  25 MB over  "))))
        val outcome = rig.controller.importAtCreate(LocalImportRequest(sessionIds = listOf("d1")))
        assertEquals(LocalImportAtCreateResult.Failed("This DSH session is too large to import in one go (25 MB over)."), outcome)
        assertTrue(rig.gateway.reopenCalls.isEmpty())
    }

    @Test
    fun `a row that made nothing is the envelope's error, else the flavor's`() = runTest {
        val rig = Rig(LocalImportFlavor.Cursor, this)
        rig.gateway.importResult = LocalImportResponse(success = false, results = emptyList(), error = "No Cursor sessions selected")
        assertEquals(LocalImportAtCreateResult.Failed("No Cursor sessions selected"), rig.controller.importAtCreate(LocalImportRequest(sessionIds = listOf("c1"))))
        rig.gateway.importResult = LocalImportResponse(success = true, results = emptyList())
        assertEquals(LocalImportAtCreateResult.Failed("Failed to import Cursor history."), rig.controller.importAtCreate(LocalImportRequest(sessionIds = listOf("c1"))))
    }

    // ------------------------------------------------------------- the resets --

    @Test
    fun `a strip choice survives a scan while its session is listed, and goes when it is not`() = runTest {
        val rig = Rig(LocalImportFlavor.Claude, this)
        rig.gateway.listResult = LocalSessionsResponse(success = true, sessions = listOf(session("a"), session("b")), machineId = "m1")
        rig.controller.openDialog("/repo", "m1")
        advanceUntilIdle()
        rig.controller.toggle("a")
        rig.controller.confirm()
        rig.controller.openDialog("/repo", "m1")
        advanceUntilIdle()
        assertEquals("a", rig.controller.state.value.selectedSessionId)
        rig.controller.close()
        rig.gateway.listResult = LocalSessionsResponse(success = true, sessions = listOf(session("b")), machineId = "m1")
        rig.controller.openDialog("/repo", "m1")
        advanceUntilIdle()
        assertNull(rig.controller.state.value.selectedSessionId)
    }

    @Test
    fun `switching the agent away closes the dialog and clears everything`() = runTest {
        val rig = Rig(LocalImportFlavor.Claude, this)
        rig.gateway.listResult = LocalSessionsResponse(success = true, sessions = listOf(session("a")), machineId = "m1")
        rig.controller.openDialog("/repo", "m1")
        advanceUntilIdle()
        rig.controller.resetForAgentChange()
        val state = rig.controller.state.value
        assertFalse(state.open)
        assertEquals(emptyList(), state.sessions)
        assertNull(state.machineId)
        assertNull(state.selectedSessionId)
    }

    @Test
    fun `a machine change drops what the other machine listed`() = runTest {
        val rig = Rig(LocalImportFlavor.Claude, this)
        rig.gateway.listWait = CompletableDeferred()
        rig.controller.openDialog("/repo", "m1")
        assertTrue(rig.controller.state.value.loading)
        rig.controller.resetForContextChange()
        assertFalse(rig.controller.state.value.loading, "an answer on its way is dropped at once")
        assertNull(rig.controller.state.value.machineId)
    }

    // -------------------------------------------------------- the flavor's words --

    @Test
    fun `each flavor says a failure in its own words`() {
        assertEquals("The local Claude transcript changed after the previous import. Review the session before continuing.", LocalImportStrings.claude().formatError("transcript_diverged", "raw"))
        assertEquals("raw", LocalImportStrings.claude().formatError("something_else", " raw "))
        assertEquals("Failed to import Claude history.", LocalImportStrings.claude().formatError("something_else", "  "))
        // Cursor: its codes have sentences; the shared three pass the message through.
        assertEquals("The Cursor store looks corrupted and was not imported.", LocalImportStrings.cursor().formatError("corrupted_store", "raw"))
        assertEquals("raw", LocalImportStrings.cursor().formatError("transcript_diverged", "raw"))
        assertEquals("Failed to import Cursor history.", LocalImportStrings.cursor().formatError(null, null))
        assertEquals("The DSH session log could not be read (EACCES).", LocalImportStrings.dsh().formatError("transcript_unreadable", "EACCES"))
        assertEquals("Stop the running Hapi DSH session first, then import the new native history.", LocalImportStrings.dsh().formatError("session_active", null))
        assertEquals("This OpenCode session is already imported into HAPI and has no new messages to add.", LocalImportStrings.opencode().formatError("already_in_hapi", null))
    }
}
