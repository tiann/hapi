package app.hapi.companion.feature.scratchlist

import app.hapi.data.store.ScratchlistAttachmentDeleteResult
import app.hapi.data.store.ScratchlistCreateResult
import app.hapi.data.store.ScratchlistEntryOps
import app.hapi.data.store.ScratchlistMoveDirection
import app.hapi.data.store.ScratchlistSessionState
import app.hapi.data.store.ScratchlistUploadResult
import app.hapi.data.store.SessionScratchlist
import app.hapi.protocol.wire.ScratchlistAttachment
import app.hapi.protocol.wire.ScratchlistAttachmentLimits
import app.hapi.protocol.wire.ScratchlistEntry
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Job
import kotlinx.coroutines.async
import kotlinx.coroutines.cancel
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.runTest

/**
 * Minimal recording [SessionScratchlist] — the store seam is fully faked
 * (no MockWebServer in :app); [ScratchlistEntryOps.moveEntry] is reused so
 * the fake reorders exactly like production.
 */
private class RecordingScratchlist(entries: List<ScratchlistEntry>) : SessionScratchlist {
    val moves = mutableListOf<Triple<String, String, ScratchlistMoveDirection>>()
    val deleted = mutableListOf<String>()
    val updatedTexts = mutableListOf<Pair<String, String?>>()
    val sessionState = MutableStateFlow(ScratchlistSessionState(entries = entries, loaded = true))

    override fun state(sessionId: String): Flow<ScratchlistSessionState> = sessionState
    override fun currentState(sessionId: String): ScratchlistSessionState = sessionState.value
    override fun open(sessionId: String) = Unit
    override fun release(sessionId: String) = Unit
    override suspend fun refresh(sessionId: String) = Unit
    override suspend fun createEntry(
        sessionId: String,
        text: String,
        attachments: List<ScratchlistAttachment>,
    ): ScratchlistCreateResult = ScratchlistCreateResult.Failed(IllegalStateException("unused"))
    override suspend fun updateEntry(
        sessionId: String,
        entryId: String,
        text: String?,
        attachments: List<ScratchlistAttachment>?,
    ): Boolean {
        updatedTexts += entryId to text
        return true
    }
    /** When set, [deleteEntry] suspends here before recording — the hub DELETE in flight. */
    var deleteGate: CompletableDeferred<Unit>? = null

    /** Flips as soon as [deleteEntry] is entered (with or without a gate). */
    val deleteEntered = MutableStateFlow(false)

    override suspend fun deleteEntry(sessionId: String, entryId: String): Boolean {
        deleteEntered.value = true
        deleteGate?.await()
        deleted += entryId
        return true
    }
    override fun moveEntry(sessionId: String, entryId: String, direction: ScratchlistMoveDirection) {
        moves += Triple(sessionId, entryId, direction)
        sessionState.value = sessionState.value.copy(
            entries = ScratchlistEntryOps.moveEntry(sessionState.value.entries, entryId, direction)
        )
    }
    override suspend fun uploadAttachment(
        sessionId: String,
        filename: String,
        bytes: ByteArray,
        mimeType: String,
    ): ScratchlistUploadResult = ScratchlistUploadResult.Failed("unused")
    override suspend fun deleteAttachment(
        sessionId: String,
        attachmentId: String,
    ): ScratchlistAttachmentDeleteResult = ScratchlistAttachmentDeleteResult.Removed
    override suspend fun limits(sessionId: String) = ScratchlistAttachmentLimits.DEFAULT
}

class ScratchlistViewModelTest {

    private fun entry(id: String, text: String = "note") = ScratchlistEntry(
        entryId = id,
        text = text,
        createdAt = 1,
        updatedAt = 1,
    )

    private fun TestScope.viewModelWith(store: RecordingScratchlist): ScratchlistViewModel =
        ScratchlistViewModel(sessionId = "s1", store = store, scope = backgroundScope)

    @Test
    fun `move entry hands the local-only reorder to the store and the ui state follows`() =
        runTest {
            val store = RecordingScratchlist(listOf(entry("e1", "one"), entry("e2", "two")))
            val viewModel = viewModelWith(store)
            viewModel.start()

            viewModel.moveEntry("e2", ScratchlistMoveDirection.UP)

            assertEquals(listOf(Triple("s1", "e2", ScratchlistMoveDirection.UP)), store.moves)
            assertEquals(
                listOf("e2", "e1"),
                viewModel.uiState.first { it.entries.map(ScratchlistEntry::entryId) == listOf("e2", "e1") }
                    .entries.map { it.entryId },
            )
        }

    @Test
    fun `move entry on the first row up is a store no-op`() = runTest {
        val store = RecordingScratchlist(listOf(entry("e1", "one"), entry("e2", "two")))
        val viewModel = viewModelWith(store)
        viewModel.start()

        viewModel.moveEntry("e1", ScratchlistMoveDirection.UP)

        assertEquals(listOf(Triple("s1", "e1", ScratchlistMoveDirection.UP)), store.moves)
        assertEquals(
            listOf("e1", "e2"),
            viewModel.uiState.first { it.entries.isNotEmpty() }.entries.map { it.entryId },
        )
    }

    @Test
    fun `delete entry closes an open editor for that entry`() = runTest {
        val store = RecordingScratchlist(listOf(entry("e1", "long enough")))
        val viewModel = viewModelWith(store)
        viewModel.start()
        advanceUntilIdle()

        viewModel.openEditor(store.currentState("s1").entries.single())
        assertTrue(viewModel.editor.value?.entryId == "e1")

        viewModel.deleteEntry("e1")
        advanceUntilIdle()

        assertEquals(null, viewModel.editor.value)
    }

    // ----------------------------------------------- promote-to-queue (B18b) --

    @Test
    fun `promote to queue accepted deletes the entry and clears the busy flag`() = runTest {
        val store = RecordingScratchlist(listOf(entry("e1", "ship it")))
        val viewModel = viewModelWith(store)
        viewModel.start()
        advanceUntilIdle()

        viewModel.promoteToQueue(entry("e1", "ship it")) { true }
        // backgroundScope work only advances while the test body suspends.
        viewModel.busyPromoteEntryId.first { it == null }

        assertEquals(listOf("e1"), store.deleted)
        assertEquals(null, viewModel.busyPromoteEntryId.value)
    }

    @Test
    fun `promote to queue rejected keeps the entry and notifies`() = runTest {
        val store = RecordingScratchlist(listOf(entry("e1", "ship it")))
        val viewModel = viewModelWith(store)
        viewModel.start()
        advanceUntilIdle()
        val notice = backgroundScope.async(start = CoroutineStart.UNDISPATCHED) {
            viewModel.events.first { (it as? ScratchlistEvent.Notice)?.notice == ScratchlistNotice.PromoteToQueueFailed }
        }

        viewModel.promoteToQueue(entry("e1", "ship it")) { false }
        advanceUntilIdle()

        assertTrue(store.deleted.isEmpty(), "a rejected send never deletes the entry")
        assertEquals(ScratchlistNotice.PromoteToQueueFailed, (notice.await() as ScratchlistEvent.Notice).notice)
        assertEquals(null, viewModel.busyPromoteEntryId.value)
    }

    @Test
    fun `promote to queue marks the entry busy and blocks a second promote until settled`() = runTest {
        val store = RecordingScratchlist(listOf(entry("e1", "one"), entry("e2", "two")))
        val viewModel = viewModelWith(store)
        viewModel.start()
        advanceUntilIdle()
        val release = CompletableDeferred<Unit>()
        val sendEntered = CompletableDeferred<Unit>()
        var sendCalls = 0

        viewModel.promoteToQueue(entry("e1", "one")) {
            sendCalls++
            sendEntered.complete(Unit)
            release.await()
            true
        }
        sendEntered.await() // suspends the body so the promote coroutine runs

        assertEquals("e1", viewModel.busyPromoteEntryId.value)
        viewModel.promoteToQueue(entry("e2", "two")) { sendCalls++; true }
        assertEquals(1, sendCalls)

        release.complete(Unit)
        viewModel.busyPromoteEntryId.first { it == null }

        assertEquals(listOf("e1"), store.deleted)
        assertEquals(null, viewModel.busyPromoteEntryId.value)
    }

    @Test
    fun `promote to queue treats a throwing send as rejected`() = runTest {
        val store = RecordingScratchlist(listOf(entry("e1", "boom")))
        val viewModel = viewModelWith(store)
        viewModel.start()
        advanceUntilIdle()

        viewModel.promoteToQueue(entry("e1", "boom")) { throw RuntimeException("hub down") }
        viewModel.busyPromoteEntryId.first { it == null }

        assertTrue(store.deleted.isEmpty())
        assertEquals(null, viewModel.busyPromoteEntryId.value)
    }

    /**
     * Back press clears the holder and cancels this scope. Once the hub has
     * accepted the send, the entry delete must still reach the hub — the real
     * store drops the entry locally before the DELETE, so an aborted DELETE
     * leaves it on the hub, it reappears on the next scratchlist refresh, and
     * a second "Send to queue" delivers the text twice.
     */
    @Test
    fun `an accepted promote still deletes the entry when the holder scope dies mid-delete`() = runTest {
        val store = RecordingScratchlist(listOf(entry("e1", "ship it")))
        val deleteAnswered = CompletableDeferred<Unit>()
        store.deleteGate = deleteAnswered
        val holderScope = CoroutineScope(coroutineContext + Job())
        val viewModel = ScratchlistViewModel(sessionId = "s1", store = store, scope = holderScope)

        viewModel.promoteToQueue(entry("e1", "ship it")) { true }
        assertTrue(store.deleteEntered.first { it }, "the send was accepted and the DELETE is in flight")
        holderScope.cancel() // ScratchlistViewModelHolder.onCleared()
        deleteAnswered.complete(Unit) // the hub answers the DELETE normally
        advanceUntilIdle()

        assertEquals(listOf("e1"), store.deleted, "the accepted send's entry delete survives the cleared holder")
        assertEquals(null, viewModel.busyPromoteEntryId.value)
    }

    @Test
    fun `editing is frozen while the entry promote is in flight`() = runTest {
        val store = RecordingScratchlist(listOf(entry("e1", "one"), entry("e2", "two")))
        val viewModel = viewModelWith(store)
        viewModel.start()
        advanceUntilIdle()
        val entries = store.currentState("s1").entries
        // An editor opened before the promote started stays open — its save
        // must not land while the busy flag points at this entry (the UI
        // normally keeps the sheet above the cards; the guards hold either way).
        viewModel.openEditor(entries.first { it.entryId == "e1" })
        viewModel.setEditorText("edited while busy")
        val release = CompletableDeferred<Unit>()
        val sendEntered = CompletableDeferred<Unit>()

        viewModel.promoteToQueue(entry("e1", "one")) {
            sendEntered.complete(Unit)
            release.await()
            true
        }
        sendEntered.await()

        // Save against the busy entry is refused: the in-flight send holds
        // the original snapshot and the accepted-delete would drop the edits.
        viewModel.saveEditor()
        assertTrue(viewModel.editor.value?.entryId == "e1", "the editor stays open, unsaved")
        assertTrue(store.updatedTexts.isEmpty(), "no update may land for the busy entry")
        // A fresh open of the busy card is refused too, as are delete and reorder.
        viewModel.dismissEditor()
        viewModel.openEditor(entries.first { it.entryId == "e1" })
        assertEquals(null, viewModel.editor.value)
        viewModel.deleteEntry("e1")
        viewModel.moveEntry("e1", ScratchlistMoveDirection.DOWN)
        assertTrue(store.deleted.isEmpty(), "busy entry cannot be deleted directly mid-promote")
        assertEquals(listOf("e1", "e2"), store.currentState("s1").entries.map { it.entryId })

        // Once the promote settles, editing works again (e2 was never busy).
        release.complete(Unit)
        viewModel.busyPromoteEntryId.first { it == null }
        viewModel.openEditor(entries.first { it.entryId == "e2" })
        viewModel.setEditorText("safe edit")
        viewModel.saveEditor()
        testScheduler.runCurrent()
        advanceUntilIdle()
        assertEquals(listOf<Pair<String, String?>>("e2" to "safe edit"), store.updatedTexts)
    }
}
