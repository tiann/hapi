package app.hapi.companion.feature.chat

import app.hapi.data.api.ApiError
import app.hapi.protocol.wire.AgentState
import app.hapi.protocol.wire.ConversationHistoryCapabilities
import app.hapi.protocol.wire.Machine
import app.hapi.protocol.wire.MachineMetadata
import app.hapi.protocol.wire.DecryptedMessage
import app.hapi.protocol.wire.ForkConversationResponse
import app.hapi.protocol.wire.MessagesResponse
import app.hapi.protocol.wire.OptionalField
import app.hapi.protocol.wire.RewindConversationResponse
import app.hapi.protocol.wire.Session
import app.hapi.protocol.wire.SessionCapabilities
import app.hapi.protocol.wire.RunnerSkew
import app.hapi.protocol.wire.SessionMetadata
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlinx.coroutines.withTimeout
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonObject

/**
 * Conversation-history actions end to end at the ViewModel seam (batch 18 A):
 * the [ChatHistoryGate] projection through the real pipeline, the
 * confirm-dialog state machine, exact fork/rewind RPC payloads
 * (null-vs-localId), fork navigation via [ChatEvent.SessionSuperseded], the
 * rewind authoritative reload, and the rewind fallback / diverged error
 * classes. Reuses the [Harness] from [ChatViewModelTest] with a scripted
 * fork/rewind API.
 *
 * Timing convention (same as ChatViewModelInteractionTest): VM `scope.launch`
 * work only progresses while the test coroutine is suspended — assertions on
 * side effects wait via `first { }` / [withTimeout], never `runCurrent()`.
 */

private class HistoryApi : FakeMessagesApi() {
    val previewCalls = MutableStateFlow<List<Pair<String, String?>>>(emptyList())
    val forkCalls = MutableStateFlow<List<Pair<String, String?>>>(emptyList())
    val forkBoundaries = MutableStateFlow<List<app.hapi.protocol.wire.ForkBoundary?>>(emptyList())
    val forkLatestCompletedFlags = MutableStateFlow<List<Boolean?>>(emptyList())
    val rewindCalls = MutableStateFlow<List<Pair<String, String>>>(emptyList())
    val rewindBoundaries = MutableStateFlow<List<app.hapi.protocol.wire.ForkBoundary?>>(emptyList())
    var previewResponses: ArrayDeque<Result<app.hapi.protocol.wire.ForkPreviewResponse>> = ArrayDeque()
    /** Set to fail the next preview with a specific error (e.g. an old-hub 409 body). */
    var previewFailure: Exception? = null
    var previewGate: CompletableDeferred<Unit>? = null
    var forkResult: ForkConversationResponse = ForkConversationResponse(sessionId = "sess-fork")
    var forkFailure: Exception? = null
    /** One failure per call, in order, before [forkFailure] (which applies to every call). */
    val forkFailures: ArrayDeque<Exception?> = ArrayDeque()
    var forkGate: CompletableDeferred<Unit>? = null
    var rewindFailure: Exception? = null

    override suspend fun forkPreview(
        sessionId: String,
        intent: String,
        messageLocalId: String?,
    ): app.hapi.protocol.wire.ForkPreviewResponse {
        previewCalls.value = previewCalls.value + (intent to messageLocalId)
        previewGate?.await()
        previewFailure?.let { throw it }
        if (previewResponses.isNotEmpty()) {
            return previewResponses.removeFirst().getOrThrow()
        }
        throw ApiError(404)
    }

    override suspend fun forkConversation(
        sessionId: String,
        messageLocalId: String?,
        latestCompleted: Boolean?,
        boundary: app.hapi.protocol.wire.ForkBoundary?,
    ): ForkConversationResponse {
        forkCalls.value = forkCalls.value + (sessionId to messageLocalId)
        forkBoundaries.value = forkBoundaries.value + boundary
        forkLatestCompletedFlags.value = forkLatestCompletedFlags.value + latestCompleted
        forkGate?.await()
        forkFailures.removeFirstOrNull()?.let { throw it }
        forkFailure?.let { throw it }
        return forkResult
    }

    override suspend fun rewindConversation(
        sessionId: String,
        messageLocalId: String,
        boundary: app.hapi.protocol.wire.ForkBoundary?,
    ): RewindConversationResponse {
        rewindCalls.value = rewindCalls.value + (sessionId to messageLocalId)
        rewindBoundaries.value = rewindBoundaries.value + boundary
        rewindFailure?.let { throw it }
        return RewindConversationResponse(success = true)
    }
}

/** Invoked user row (`id != localId`, explicit `invokedAt`). */
private fun userRow(id: String, localId: String, at: Long): DecryptedMessage = DecryptedMessage(
    id = id,
    seq = at / 1_000,
    localId = localId,
    createdAt = at,
    invokedAt = OptionalField.Present(at),
    content = buildJsonObject {
        put("role", "user")
        putJsonObject("content") {
            put("type", "text")
            put("text", "prompt $id")
        }
    },
)

private fun historyDetail(
    thinking: Boolean = false,
    active: Boolean = true,
    capabilities: ConversationHistoryCapabilities? = ConversationHistoryCapabilities(
        forkCurrent = true,
        forkAtMessage = true,
        rewindToMessage = true,
    ),
    points: Map<String, Boolean>? = mapOf("u-local-1" to true, "u-local-2" to true),
    diverged: Boolean? = null,
    agentState: AgentState? = null,
    activeTurnStartedAt: Long? = null,
    flavor: String = "codex",
    codexSessionId: String? = null,
    machineId: String? = null,
    lifecycleState: String? = null,
    claudeRewind: JsonElement? = null,
): Session = Session(
    id = SESSION_ID,
    namespace = "default",
    seq = 3,
    createdAt = 1,
    updatedAt = 2,
    active = active,
    metadata = SessionMetadata(
        path = "/repo/app",
        host = "devbox",
        flavor = flavor,
        machineId = machineId,
        codexSessionId = codexSessionId,
        lifecycleState = lifecycleState,
        capabilities = SessionCapabilities(conversationHistory = capabilities),
        conversationHistoryPoints = points,
        conversationHistoryDiverged = diverged,
        claudeRewind = claudeRewind,
    ),
    metadataVersion = 1,
    agentState = agentState,
    agentStateVersion = 1,
    thinking = thinking,
    thinkingAt = 0,
    activeTurnStartedAt = activeTurnStartedAt,
)

private fun historyHarness(testScope: TestScope, api: HistoryApi, detail: Session): Harness {
    val harness = Harness(testScope, ScriptedTransport(listOf("ok")), api)
    harness.sessionStore.detailToLoad = detail
    return harness
}

private fun tailWithOneTurn(): MessagesResponse = MessagesResponse(
    listOf(userRow("u1", "u-local-1", 1_000), agentMessage("a1", 2, 2_000, "done")),
    page("latest", hasMore = false),
)

@OptIn(kotlinx.coroutines.ExperimentalCoroutinesApi::class)
class ChatViewModelConversationHistoryTest {

    /** Starts the harness and waits until the scripted turn is rendered. */
    private suspend fun Harness.startWithTurn() {
        api.tailResponses += tailWithOneTurn()
        viewModel.start()
        viewModel.uiState.first { it.blocks.isNotEmpty() }
    }

    /** Collects VM events into [events] while the caller suspends. */
    private fun Harness.recordEvents(events: MutableList<ChatEvent>) {
        scope.launch { viewModel.events.collect { events += it } }
    }

    // ---------------------------------------------------------------- gate --

    @Test
    fun `history gate surfaces capabilities points and the latest boundary`() = runTest {
        val api = HistoryApi()
        val h = historyHarness(this, api, historyDetail())
        h.startWithTurn()

        val state = h.viewModel.uiState.first { it.historyGate.available }
        val gate = state.historyGate
        assertFalse(gate.locked)
        assertTrue(gate.forkCurrent)
        assertTrue(gate.forkAtMessage)
        assertTrue(gate.rewindToMessage)
        assertEquals(mapOf("u-local-1" to true, "u-local-2" to true), gate.historyPoints)
        assertEquals("agent-text:a1:0", gate.latestBoundaryKey)
        h.viewModel.stop()
    }

    @Test
    fun `flavors without conversation history capabilities render no gate`() = runTest {
        val api = HistoryApi()
        val h = historyHarness(this, api, historyDetail(capabilities = null))
        h.startWithTurn()

        val state = h.viewModel.uiState.first { it.blocks.isNotEmpty() }
        assertEquals(ChatHistoryGate(), state.historyGate)
        h.viewModel.stop()
    }

    @Test
    fun `thinking locks the gate and refuses new dialogs`() = runTest {
        val api = HistoryApi()
        val h = historyHarness(this, api, historyDetail(thinking = true))
        h.startWithTurn()

        val gate = h.viewModel.uiState.first { it.blocks.isNotEmpty() }.historyGate
        assertTrue(gate.locked)
        // The current fork and the rewind are refused while the turn runs; the
        // codex message fork is the one intent `allowForkWhileRunning` keeps.
        assertFalse(gate.permits("user", HistoryIntent.CURRENT))
        assertFalse(gate.permits("user", HistoryIntent.REWIND))
        h.viewModel.requestForkCurrent()
        h.viewModel.requestRewind("u-local-1")
        runCurrent()
        assertNull(h.viewModel.conversationHistory.value.dialog)
        assertTrue(api.previewCalls.value.isEmpty())
        h.viewModel.stop()
    }

    // ------------------------------------------------- running codex fork --

    /**
     * A running turn with two prompts: the first prompt's round is the latest
     * completed boundary, so its user row keeps the message fork while the
     * second one runs (web `allowForkWhileRunning`).
     */
    private suspend fun Harness.startWithRunningSecondPrompt(): ChatHistoryGate {
        api.tailResponses += MessagesResponse(
            listOf(userRow("u1", "u-local-1", 1_000), userRow("u2", "u-local-2", 3_000)),
            page("latest", hasMore = false),
        )
        viewModel.start()
        val state = viewModel.uiState.first { it.blocks.isNotEmpty() }
        return state.historyGate
    }

    @Test
    fun `a running codex turn keeps the latest completed message fork`() = runTest {
        val api = HistoryApi()
        val h = historyHarness(
            this,
            api,
            // The running prompt is not a completed boundary: only the first is a point.
            historyDetail(thinking = true, points = mapOf("u-local-1" to true)),
        )
        val gate = h.startWithRunningSecondPrompt()

        assertTrue(gate.available)
        assertTrue(gate.locked)
        assertTrue(gate.allowForkWhileRunning)
        assertEquals("user-text:u1", gate.latestBoundaryKey)
        // The latest completed user row forks before itself — never from the live tail.
        val completed = messageHistoryActions("user", "u-local-1", "user-text:u1", gate)
        assertEquals(HistoryActionKind.ForkAtMessage, completed.fork)
        assertFalse(completed.rewind, "web draws the rewind only when the thread is idle")
        // The running prompt has no completed round to fork, and no other intent survives.
        assertTrue(messageHistoryActions("user", "u-local-2", "user-text:u2", gate).isEmpty)

        // The request itself is let through: the preview is asked for the boundary row.
        api.previewResponses.addLast(Result.success(messagePreview()))
        h.viewModel.requestForkAtMessage("u-local-1")
        h.viewModel.conversationHistory.first { it.preview != null }
        assertEquals(listOf("message" to "u-local-1"), api.previewCalls.value)
        h.viewModel.stop()
    }

    @Test
    fun `a running turn of another flavor keeps no entry at all`() = runTest {
        val api = HistoryApi()
        val h = historyHarness(
            this,
            api,
            historyDetail(thinking = true, flavor = "claude", points = mapOf("u-local-1" to true)),
        )
        val gate = h.startWithRunningSecondPrompt()

        assertFalse(gate.allowForkWhileRunning, "web scopes the running exception to codex")
        assertFalse(gate.enabled)
        assertTrue(messageHistoryActions("user", "u-local-1", "user-text:u1", gate).isEmpty)
        // And the ViewModel refuses the request the row could not make.
        h.viewModel.requestForkAtMessage("u-local-1")
        runCurrent()
        assertTrue(api.previewCalls.value.isEmpty())
        h.viewModel.stop()
    }

    // ------------------------------------------ archived codex inactive fork --

    @Test
    fun `an archived codex session forks off its native id and machine binding`() = runTest {
        val api = HistoryApi()
        val h = historyHarness(
            this,
            api,
            historyDetail(
                active = false,
                // An archived session's capabilities are gone; the fork rests on the ids.
                capabilities = null,
                points = mapOf("u-local-1" to true),
                codexSessionId = "codex-native-1",
                machineId = "m-1",
                lifecycleState = "archived",
            ),
        )
        h.startWithTurn()

        val gate = h.viewModel.uiState.first { it.historyGate.available }.historyGate
        assertTrue(gate.forkCurrent, "web `allowInactiveFork` turns the current fork on too")
        assertTrue(gate.forkAtMessage)
        assertFalse(gate.rewindToMessage, "…and never a rewind")
        assertFalse(gate.locked)
        assertEquals(
            HistoryActionKind.ForkAtMessage,
            messageHistoryActions("user", "u-local-1", "user-text:u1", gate).fork,
        )

        api.previewResponses.addLast(Result.success(messagePreview()))
        h.viewModel.requestForkAtMessage("u-local-1")
        h.viewModel.conversationHistory.first { it.preview != null }
        assertEquals(listOf("message" to "u-local-1"), api.previewCalls.value)
        h.viewModel.stop()
    }

    @Test
    fun `an inactive codex session without the machine binding stays dark`() = runTest {
        val api = HistoryApi()
        val h = historyHarness(
            this,
            api,
            historyDetail(
                active = false,
                capabilities = null,
                codexSessionId = "codex-native-1",
                machineId = null,
                lifecycleState = "archived",
            ),
        )
        h.startWithTurn()

        assertEquals(ChatHistoryGate(), h.viewModel.uiState.first { it.blocks.isNotEmpty() }.historyGate)
        h.viewModel.stop()
    }

    // ------------------------------------------------- claude rewind intent --

    /** The record the hub writes for a pending Claude rewind (`MetadataSchema`). */
    private fun rewindIntent(): JsonElement = buildJsonObject {
        put("targetLocalId", "u-local-1")
        put("truncateFromLocalId", "u-local-2")
        put("keepBoundary", "boundary-uuid")
        put("droppedPrompts", kotlinx.serialization.json.JsonArray(listOf(JsonPrimitive("drop-1"))))
    }

    @Test
    fun `a claude rewind intent blocks the history entries`() = runTest {
        val api = HistoryApi()
        val h = historyHarness(this, api, historyDetail(claudeRewind = rewindIntent()))
        h.startWithTurn()

        val gate = h.viewModel.uiState.first { it.blocks.isNotEmpty() }.historyGate
        assertFalse(gate.available, "web `isConversationHistoryBlocked`: diverged OR claudeRewind")
        assertTrue(messageHistoryActions("user", "u-local-1", "user-text:u1", gate).isEmpty)
        h.viewModel.stop()
    }

    @Test
    fun `a garbage claude rewind value neither blocks nor breaks the gate`() = runTest {
        val api = HistoryApi()
        val h = historyHarness(this, api, historyDetail(claudeRewind = JsonPrimitive("legacy")))
        h.startWithTurn()

        val gate = h.viewModel.uiState.first { it.historyGate.available }.historyGate
        assertTrue(gate.forkCurrent)
        assertNotNull(messageHistoryActions("user", "u-local-1", "user-text:u1", gate).fork)
        h.viewModel.stop()
    }

    @Test
    fun `the claude rewind intent never touches the dsh derived view`() = runTest {
        val api = HistoryApi()
        val h = historyHarness(this, api, dshDetail(claudeRewind = rewindIntent()))
        h.machineStore.backing.value = listOf(dshMachine())
        h.startWithThreeRounds()

        val gate = h.viewModel.uiState.first { it.historyGate.enabled }.historyGate
        assertTrue(gate.dshHistorical)
        h.viewModel.stop()
    }

    @Test
    fun `inactive or terminal-controlled sessions render no gate`() = runTest {
        val api = HistoryApi()
        val h = historyHarness(
            this,
            api,
            historyDetail(agentState = AgentState(controlledByUser = true)),
        )
        h.startWithTurn()

        assertFalse(h.viewModel.uiState.first { it.blocks.isNotEmpty() }.historyGate.available)
        h.viewModel.stop()
    }

    // ---------------------------------------------------------------- fork --

    @Test
    fun `fork current confirms dismisses and navigates to the child session`() = runTest {
        val api = HistoryApi()
        val h = historyHarness(this, api, historyDetail())
        h.startWithTurn()
        val events = mutableListOf<ChatEvent>()
        h.recordEvents(events)

        h.viewModel.requestForkCurrent()
        assertEquals(
            PendingHistoryAction.ForkCurrent,
            h.viewModel.conversationHistory.first { it.dialog != null }.dialog,
        )

        // Idle dismiss clears the dialog without calling the API.
        h.viewModel.dismissHistoryDialog()
        assertNull(h.viewModel.conversationHistory.first { it.dialog == null }.dialog)
        assertTrue(api.forkCalls.value.isEmpty())

        h.viewModel.requestForkCurrent()
        h.viewModel.conversationHistory.first { it.dialog != null }
        h.viewModel.confirmHistoryAction()
        withTimeout(1_000) { api.forkCalls.first { it.isNotEmpty() } }

        // Current-head fork omits the field entirely (web `{}`).
        assertEquals(listOf(SESSION_ID to null), api.forkCalls.value)
        val settled = h.viewModel.conversationHistory.first { !it.opPending && it.dialog == null }
        assertNull(settled.dialog)
        assertFalse(settled.opPending)
        val supersede = events.filterIsInstance<ChatEvent.SessionSuperseded>().singleOrNull()
        assertEquals("sess-fork", supersede?.sessionId)
        h.viewModel.stop()
    }

    @Test
    fun `fork at message carries the boundary local id`() = runTest {
        val api = HistoryApi()
        val h = historyHarness(this, api, historyDetail())
        h.startWithTurn()

        h.viewModel.requestForkAtMessage("u-local-1")
        assertEquals(
            PendingHistoryAction.ForkAtMessage("u-local-1"),
            h.viewModel.conversationHistory.first { it.dialog != null }.dialog,
        )
        h.viewModel.confirmHistoryAction()
        withTimeout(1_000) { api.forkCalls.first { it.isNotEmpty() } }
        assertEquals(listOf(SESSION_ID to "u-local-1"), api.forkCalls.value)
        h.viewModel.conversationHistory.first { it.dialog == null && !it.opPending }
        h.viewModel.stop()
    }

    @Test
    fun `fork failure keeps the dialog open with the hub error and releases pending`() = runTest {
        val api = HistoryApi()
        api.forkFailure = ApiError(
            status = 409,
            code = "Session is busy",
            body = """{"error":"Session is busy"}""",
        )
        val h = historyHarness(this, api, historyDetail())
        h.startWithTurn()
        val events = mutableListOf<ChatEvent>()
        h.recordEvents(events)

        h.viewModel.requestForkCurrent()
        h.viewModel.conversationHistory.first { it.dialog != null }
        h.viewModel.confirmHistoryAction()
        val settled = h.viewModel.conversationHistory.first { it.refusal != null && !it.opPending }

        assertEquals(PendingHistoryAction.ForkCurrent, settled.dialog)
        assertEquals(app.hapi.companion.feature.sessions.DialogRefusal.Said("Session is busy"), settled.refusal)
        withTimeout(1_000) { api.forkCalls.first { it.isNotEmpty() } }
        assertTrue(events.filterIsInstance<ChatEvent.Notice>().isEmpty(), "a fork refusal stays in the dialog, never a toast")

        // Pending released — dismissing closes and clears the refusal, and a fresh request opens cleanly.
        h.viewModel.dismissHistoryDialog()
        val closed = h.viewModel.conversationHistory.first { it.dialog == null }
        assertNull(closed.refusal)
        h.viewModel.requestForkCurrent()
        val reopened = h.viewModel.conversationHistory.first { it.dialog != null }
        assertEquals(PendingHistoryAction.ForkCurrent, reopened.dialog)
        assertNull(reopened.refusal)
        h.viewModel.stop()
    }

    @Test
    fun `dismiss is refused while the fork RPC is in flight`() = runTest {
        val api = HistoryApi()
        api.forkGate = CompletableDeferred()
        val h = historyHarness(this, api, historyDetail())
        h.startWithTurn()

        h.viewModel.requestForkCurrent()
        h.viewModel.conversationHistory.first { it.dialog != null }
        h.viewModel.confirmHistoryAction()
        val inFlight = h.viewModel.conversationHistory.first { it.opPending }
        assertEquals(PendingHistoryAction.ForkCurrent, inFlight.dialog)

        // Refused: pending RPC keeps the dialog (no re-emission can occur —
        // the test body holds the scheduler while it runs).
        h.viewModel.dismissHistoryDialog()
        assertEquals(PendingHistoryAction.ForkCurrent, h.viewModel.conversationHistory.value.dialog)

        api.forkGate?.complete(Unit)
        withTimeout(1_000) { api.forkCalls.first { it.isNotEmpty() } }
        h.viewModel.conversationHistory.first { it.dialog == null && !it.opPending }
        h.viewModel.stop()
    }

    // -------------------------------------------------------------- rewind --

    @Test
    fun `rewind posts the boundary id resyncs the tail and jumps to latest`() = runTest {
        val api = HistoryApi()
        val h = historyHarness(this, api, historyDetail())
        h.startWithTurn()
        val jumpBefore = h.viewModel.jumpToken.value

        h.viewModel.requestRewind("u-local-1")
        assertEquals(
            PendingHistoryAction.Rewind("u-local-1"),
            h.viewModel.conversationHistory.first { it.dialog != null }.dialog,
        )
        api.tailResponses += tailWithOneTurn()
        val queriesBefore = api.queries.value.size
        h.viewModel.confirmHistoryAction()
        withTimeout(1_000) { api.rewindCalls.first { it.isNotEmpty() } }
        assertEquals(listOf(SESSION_ID to "u-local-1"), api.rewindCalls.value)
        h.viewModel.conversationHistory.first { it.dialog == null && !it.opPending }
        // Authoritative reload: the forced resync fetches fresh truth (an
        // After-increment against the current cursor, self-healing to a full
        // replace if the hub reports a reset), then the view jumps to the tail.
        withTimeout(1_000) { api.queries.first { it.size > queriesBefore } }
        withTimeout(1_000) { h.viewModel.jumpToken.first { it > jumpBefore } }
        h.viewModel.stop()
    }

    /** The hub's refusal that offers "fork here" instead of rewinding. */
    private fun forkSafeRefusal(): ApiError = ApiError(
        status = 409,
        code = REWIND_FALLBACK_CODE,
        body = """{"error":"Boundary ambiguous","code":"ambiguous_native_boundary_fork_safe"}""",
    )

    /** A message-mode boundary token, as the hub mints it for a fork preview. */
    private fun messageBoundary(
        localId: String = "u-local-1",
        epoch: Int = 4,
        tailSeq: Int = 2,
    ): app.hapi.protocol.wire.ForkBoundary = app.hapi.protocol.wire.ForkBoundary(
        mode = "message",
        messageLocalId = localId,
        epoch = epoch,
        tailSeq = tailSeq,
    )

    private fun messagePreview(
        localId: String = "u-local-1",
        boundary: app.hapi.protocol.wire.ForkBoundary = messageBoundary(localId),
    ): app.hapi.protocol.wire.ForkPreviewResponse = app.hapi.protocol.wire.ForkPreviewResponse(
        mode = "message",
        boundary = boundary,
        keptTail = emptyList(),
        excluded = listOf(userRow("u1", localId, 1_000)),
        counts = app.hapi.protocol.wire.ForkPreviewCounts(kept = 0, excluded = 1),
    )

    /**
     * Rewinds, takes the fork-safe refusal, and leaves the "fork here" dialog
     * open. No preview is scripted before this: the rewind's own preview 404s
     * into the legacy confirm (an older hub), which is what the fallback is
     * reached from here.
     */
    private suspend fun Harness.openRewindFallback() {
        viewModel.requestRewind("u-local-1")
        viewModel.conversationHistory.first { it.dialog != null }
        viewModel.confirmHistoryAction()
        val fallback = viewModel.conversationHistory.first { it.rewindFallbackLocalId != null && !it.opPending }
        assertEquals("u-local-1", fallback.rewindFallbackLocalId)
    }

    @Test
    fun `fork-safe rewind refusal opens the fork here fallback and dismissing it forks nothing`() = runTest {
        val api = HistoryApi()
        api.rewindFailure = forkSafeRefusal()
        val h = historyHarness(this, api, historyDetail())
        h.startWithTurn()

        h.openRewindFallback()
        assertNull(h.viewModel.conversationHistory.value.dialog)

        // Dismissing the fallback closes it without forking.
        h.viewModel.dismissRewindFallback()
        assertNull(h.viewModel.conversationHistory.first { it.rewindFallbackLocalId == null }.rewindFallbackLocalId)
        assertTrue(api.forkCalls.value.isEmpty())
        h.viewModel.stop()
    }

    @Test
    fun `the fallback asks for the boundary preview first and forks with its token`() = runTest {
        val api = HistoryApi()
        api.rewindFailure = forkSafeRefusal()
        val boundary = messageBoundary()
        val h = historyHarness(this, api, historyDetail())
        h.startWithTurn()
        val events = mutableListOf<ChatEvent>()
        h.recordEvents(events)

        h.openRewindFallback()
        // The hub answers the fallback's boundary preview (the rewind's own 404'd above).
        api.previewResponses.addLast(Result.success(messagePreview(boundary = boundary)))
        // "Fork here" re-enters the ordinary fork-at-message flow (web
        // `SessionChat.onRewindForkFallback` → `openFork`).
        h.viewModel.confirmRewindFallback()
        val preview = h.viewModel.conversationHistory.first { it.preview != null }
        assertEquals("message", preview.preview?.intent)
        assertEquals("u-local-1", preview.preview?.messageLocalId)
        assertNull(preview.rewindFallbackLocalId)
        // The rewind's own preview was the 404 that left the legacy dialog (the fallback's came after).
        assertEquals(
            listOf("rewind" to "u-local-1", "message" to "u-local-1"),
            api.previewCalls.value,
        )
        assertTrue(api.forkCalls.value.isEmpty(), "nothing is forked before the preview is confirmed")

        h.viewModel.confirmHistoryAction()
        withTimeout(1_000) { api.forkCalls.first { it.isNotEmpty() } }
        assertEquals(listOf(SESSION_ID to "u-local-1"), api.forkCalls.value)
        assertEquals(listOf<app.hapi.protocol.wire.ForkBoundary?>(boundary), api.forkBoundaries.value)
        h.viewModel.conversationHistory.first { it.preview == null && !it.opPending }
        assertEquals(
            "sess-fork",
            events.filterIsInstance<ChatEvent.SessionSuperseded>().singleOrNull()?.sessionId,
        )
        h.viewModel.stop()
    }

    @Test
    fun `a hub that refuses the fallback's token-ed fork again is forked once without a token`() = runTest {
        val api = HistoryApi()
        api.rewindFailure = forkSafeRefusal()
        val boundary = messageBoundary()
        // The second refusal is the same one: this hub knows no boundary tokens.
        api.forkFailures.addLast(forkSafeRefusal())
        val h = historyHarness(this, api, historyDetail())
        h.startWithTurn()
        val events = mutableListOf<ChatEvent>()
        h.recordEvents(events)

        h.openRewindFallback()
        api.previewResponses.addLast(Result.success(messagePreview(boundary = boundary)))
        h.viewModel.confirmRewindFallback()
        h.viewModel.conversationHistory.first { it.preview != null }
        h.viewModel.confirmHistoryAction()
        withTimeout(1_000) { api.forkCalls.first { it.size == 2 } }

        // The token-ed fork, then the token-less one the older client sent — never
        // a third: no fallback dialog comes back, so the flow cannot loop.
        assertEquals(listOf(SESSION_ID to "u-local-1", SESSION_ID to "u-local-1"), api.forkCalls.value)
        assertEquals(listOf<app.hapi.protocol.wire.ForkBoundary?>(boundary, null), api.forkBoundaries.value)
        h.viewModel.conversationHistory.first { it.preview == null && !it.opPending }
        assertNull(h.viewModel.conversationHistory.value.rewindFallbackLocalId)
        assertEquals(
            "sess-fork",
            events.filterIsInstance<ChatEvent.SessionSuperseded>().singleOrNull()?.sessionId,
        )
        h.viewModel.stop()
    }

    @Test
    fun `a second refusal that is not the fork-safe one is said in the preview that asked`() = runTest {
        val api = HistoryApi()
        api.rewindFailure = forkSafeRefusal()
        api.forkFailures.addLast(forkSafeRefusal())
        api.forkFailures.addLast(
            ApiError(status = 409, code = "Session is busy", body = """{"error":"Session is busy"}"""),
        )
        val h = historyHarness(this, api, historyDetail())
        h.startWithTurn()

        h.openRewindFallback()
        api.previewResponses.addLast(Result.success(messagePreview()))
        h.viewModel.confirmRewindFallback()
        h.viewModel.conversationHistory.first { it.preview != null }
        h.viewModel.confirmHistoryAction()
        val settled = h.viewModel.conversationHistory.first { it.refusal != null && !it.opPending }

        assertEquals(2, api.forkCalls.value.size)
        assertEquals(app.hapi.companion.feature.sessions.DialogRefusal.Said("Session is busy"), settled.refusal)
        assertTrue(settled.preview != null, "said in the dialog that asked, which stays")
        assertNull(settled.rewindFallbackLocalId, "the fallback dialog never comes back")
        h.viewModel.stop()
    }

    @Test
    fun `an older hub without the preview route forks the fallback from the legacy confirm`() = runTest {
        val api = HistoryApi()
        api.rewindFailure = forkSafeRefusal()
        val h = historyHarness(this, api, historyDetail())
        h.startWithTurn()

        h.openRewindFallback()
        // No `/fork-preview` (404): the legacy confirm stands in, as for any other boundary.
        h.viewModel.confirmRewindFallback()
        val legacy = h.viewModel.conversationHistory.first { it.dialog != null }
        assertEquals(PendingHistoryAction.ForkAtMessage("u-local-1"), legacy.dialog)
        assertNull(legacy.rewindFallbackLocalId)

        h.viewModel.confirmHistoryAction()
        withTimeout(1_000) { api.forkCalls.first { it.isNotEmpty() } }
        assertEquals(listOf(SESSION_ID to "u-local-1"), api.forkCalls.value)
        assertEquals(listOf<app.hapi.protocol.wire.ForkBoundary?>(null), api.forkBoundaries.value)
        h.viewModel.stop()
    }

    @Test
    fun `a rewind after which the hub could not reconcile the history is said in the dialog like any other refusal`() = runTest {
        val api = HistoryApi()
        api.rewindFailure = ApiError(
            status = 500,
            body = """{"error":"Rewind outcome is unknown","hydrateFailed":true}""",
        )
        val h = historyHarness(this, api, historyDetail())
        h.startWithTurn()
        val events = mutableListOf<ChatEvent>()
        h.recordEvents(events)

        h.viewModel.requestRewind("u-local-1")
        h.viewModel.conversationHistory.first { it.dialog != null }
        h.viewModel.confirmHistoryAction()
        val settled = h.viewModel.conversationHistory.first { it.refusal != null && !it.opPending }

        // The web never reads `hydrateFailed`: the dialog stays and says the hub's sentence (its own flag then
        // hides the fork / rewind actions).
        assertEquals(PendingHistoryAction.Rewind("u-local-1"), settled.dialog)
        assertEquals(app.hapi.companion.feature.sessions.DialogRefusal.Said("Rewind outcome is unknown"), settled.refusal)
        assertTrue(events.filterIsInstance<ChatEvent.Notice>().isEmpty(), "never a toast")
        h.viewModel.stop()
    }

    @Test
    fun `plain rewind failure keeps the dialog open with the hub error text`() = runTest {
        val api = HistoryApi()
        api.rewindFailure = ApiError(
            status = 409,
            code = "History boundary message not found or not yet invoked",
            body = """{"error":"History boundary message not found or not yet invoked"}""",
        )
        val h = historyHarness(this, api, historyDetail())
        h.startWithTurn()
        val events = mutableListOf<ChatEvent>()
        h.recordEvents(events)

        h.viewModel.requestRewind("u-local-1")
        h.viewModel.conversationHistory.first { it.dialog != null }
        h.viewModel.confirmHistoryAction()
        val settled = h.viewModel.conversationHistory.first { it.refusal != null && !it.opPending }

        assertEquals(PendingHistoryAction.Rewind("u-local-1"), settled.dialog)
        assertEquals(
            app.hapi.companion.feature.sessions.DialogRefusal.Said("History boundary message not found or not yet invoked"),
            settled.refusal,
        )
        assertTrue(events.filterIsInstance<ChatEvent.Notice>().isEmpty(), "a rewind refusal stays in the dialog, never a toast")

        // Retrying clears the refusal and succeeds.
        api.rewindFailure = null
        api.tailResponses += tailWithOneTurn()
        h.viewModel.confirmHistoryAction()
        val done = h.viewModel.conversationHistory.first { it.dialog == null && !it.opPending }
        assertNull(done.refusal)
        h.viewModel.stop()
    }

    @Test
    fun `a previewed fallback fork the hub refuses is said in the preview with its refusal`() = runTest {
        val api = HistoryApi()
        api.rewindFailure = forkSafeRefusal()
        api.forkFailure = ApiError(status = 500, body = """{"error":"runner unreachable"}""")
        val h = historyHarness(this, api, historyDetail())
        h.startWithTurn()
        val events = mutableListOf<ChatEvent>()
        h.recordEvents(events)

        h.openRewindFallback()
        api.previewResponses.addLast(Result.success(messagePreview()))
        h.viewModel.confirmRewindFallback()
        h.viewModel.conversationHistory.first { it.preview != null }
        h.viewModel.confirmHistoryAction()
        val settled = h.viewModel.conversationHistory.first { it.refusal != null && !it.opPending }

        assertEquals(app.hapi.companion.feature.sessions.DialogRefusal.Said("runner unreachable"), settled.refusal)
        assertTrue(settled.preview != null, "the dialog that asked stays open")
        assertNull(settled.rewindFallbackLocalId)
        assertTrue(events.filterIsInstance<ChatEvent.Notice>().isEmpty())
        h.viewModel.stop()
    }

    @Test
    fun `an older hub's fallback fork refusal is said in the legacy confirm that asked`() = runTest {
        val api = HistoryApi()
        api.rewindFailure = forkSafeRefusal()
        api.forkFailure = ApiError(status = 500, body = """{"error":"runner unreachable"}""")
        val h = historyHarness(this, api, historyDetail())
        h.startWithTurn()
        val events = mutableListOf<ChatEvent>()
        h.recordEvents(events)

        h.openRewindFallback()
        h.viewModel.confirmRewindFallback()
        h.viewModel.conversationHistory.first { it.dialog != null }
        h.viewModel.confirmHistoryAction()
        val settled = h.viewModel.conversationHistory.first { it.refusal != null && !it.opPending }

        assertEquals(PendingHistoryAction.ForkAtMessage("u-local-1"), settled.dialog)
        assertEquals(app.hapi.companion.feature.sessions.DialogRefusal.Said("runner unreachable"), settled.refusal)
        assertTrue(events.filterIsInstance<ChatEvent.Notice>().isEmpty())
        h.viewModel.stop()
    }

    // --------------------------------------------------------- fork preview --

    @Test
    fun `fork preview opens preview dialog and echoes boundary and latestCompleted on confirm`() = runTest {
        val api = HistoryApi()
        val boundary = app.hapi.protocol.wire.ForkBoundary(
            mode = "latestCompleted",
            epoch = 4,
            tailSeq = 2,
            nativeTurnId = "turn-1",
            sourceActive = true,
        )
        api.previewResponses.addLast(
            Result.success(
                app.hapi.protocol.wire.ForkPreviewResponse(
                    mode = "latestCompleted",
                    boundary = boundary,
                    keptTail = listOf(userRow("u1", "u-local-1", 1_000), agentMessage("a1", 2, 2_000, "done")),
                    excluded = listOf(userRow("u2", "u-local-2", 3_000)),
                    counts = app.hapi.protocol.wire.ForkPreviewCounts(kept = 2, excluded = 1),
                ),
            ),
        )
        val h = historyHarness(this, api, historyDetail())
        h.startWithTurn()
        val events = mutableListOf<ChatEvent>()
        h.recordEvents(events)

        h.viewModel.requestForkCurrent()
        val opened = h.viewModel.conversationHistory.first { it.preview != null }
        assertEquals("latestCompleted", opened.preview?.view?.kind)
        assertNull(opened.dialog)

        h.viewModel.confirmHistoryAction()
        withTimeout(1_000) { api.forkCalls.first { it.isNotEmpty() } }
        assertEquals(listOf(SESSION_ID to null), api.forkCalls.value)
        assertEquals(listOf(true), api.forkLatestCompletedFlags.value)
        assertEquals(listOf<app.hapi.protocol.wire.ForkBoundary?>(boundary), api.forkBoundaries.value)
        h.viewModel.conversationHistory.first { it.preview == null && !it.opPending }
        assertEquals("sess-fork", events.filterIsInstance<ChatEvent.SessionSuperseded>().singleOrNull()?.sessionId)
        h.viewModel.stop()
    }

    @Test
    fun `boundary_moved refreshes preview in place and marks stale instead of closing`() = runTest {
        val api = HistoryApi()
        val firstBoundary = app.hapi.protocol.wire.ForkBoundary(mode = "message", messageLocalId = "u-local-1", epoch = 1, tailSeq = 1)
        val freshBoundary = app.hapi.protocol.wire.ForkBoundary(mode = "message", messageLocalId = "u-local-1", epoch = 2, tailSeq = 2)
        api.previewResponses.addLast(
            Result.success(
                app.hapi.protocol.wire.ForkPreviewResponse(
                    mode = "message",
                    boundary = firstBoundary,
                    keptTail = emptyList(),
                    excluded = listOf(userRow("u1", "u-local-1", 1_000)),
                    counts = app.hapi.protocol.wire.ForkPreviewCounts(kept = 0, excluded = 1),
                ),
            ),
        )
        api.previewResponses.addLast(
            Result.success(
                app.hapi.protocol.wire.ForkPreviewResponse(
                    mode = "message",
                    boundary = freshBoundary,
                    keptTail = listOf(userRow("u0", "u-local-0", 500)),
                    excluded = listOf(userRow("u1", "u-local-1", 1_000)),
                    counts = app.hapi.protocol.wire.ForkPreviewCounts(kept = 1, excluded = 1),
                ),
            ),
        )
        api.forkFailure = ApiError(
            status = 409,
            code = app.hapi.protocol.wire.BOUNDARY_MOVED_CODE,
            body = """{"error":"Conversation changed","code":"boundary_moved"}""",
        )
        val h = historyHarness(this, api, historyDetail())
        h.startWithTurn()

        h.viewModel.requestForkAtMessage("u-local-1")
        h.viewModel.conversationHistory.first { it.preview?.response?.boundary == firstBoundary }

        h.viewModel.confirmHistoryAction()
        val refreshed = h.viewModel.conversationHistory.first {
            it.previewStale && it.preview?.response?.boundary == freshBoundary && !it.opPending && !it.previewLoading
        }
        assertTrue(refreshed.previewStale)
        assertEquals(freshBoundary, refreshed.preview?.response?.boundary)

        // Second confirm succeeds with the refreshed boundary.
        api.forkFailure = null
        h.viewModel.confirmHistoryAction()
        h.viewModel.conversationHistory.first { it.preview == null && !it.opPending }
        assertEquals(freshBoundary, api.forkBoundaries.value.last())
        h.viewModel.stop()
    }

    @Test
    fun `thinking edge refreshes an open preview in place`() = runTest {
        val api = HistoryApi()
        val b1 = app.hapi.protocol.wire.ForkBoundary(mode = "current", epoch = 1, tailSeq = 2)
        val b2 = app.hapi.protocol.wire.ForkBoundary(mode = "latestCompleted", epoch = 1, tailSeq = 2)
        api.previewResponses.addLast(
            Result.success(
                app.hapi.protocol.wire.ForkPreviewResponse(
                    mode = "current",
                    boundary = b1,
                    counts = app.hapi.protocol.wire.ForkPreviewCounts(kept = 2, excluded = 0),
                ),
            ),
        )
        api.previewResponses.addLast(
            Result.success(
                app.hapi.protocol.wire.ForkPreviewResponse(
                    mode = "latestCompleted",
                    boundary = b2,
                    counts = app.hapi.protocol.wire.ForkPreviewCounts(kept = 2, excluded = 1),
                ),
            ),
        )
        val h = historyHarness(this, api, historyDetail(thinking = false))
        h.startWithTurn()

        h.viewModel.requestForkCurrent()
        h.viewModel.conversationHistory.first { it.preview?.response?.boundary == b1 }

        h.sessionStore.setDetail(historyDetail(thinking = true))
        val updated = h.viewModel.conversationHistory.first { it.preview?.response?.boundary == b2 }
        assertEquals("latestCompleted", updated.preview?.view?.kind)
        assertEquals(2, api.previewCalls.value.size)
        h.viewModel.stop()
    }

    @Test
    fun `non-404 preview failure shows retry on network failure and dismiss on hub error`() = runTest {
        val api = HistoryApi()
        api.previewResponses.addLast(Result.failure(java.io.IOException("network down")))
        api.previewResponses.addLast(
            Result.success(
                app.hapi.protocol.wire.ForkPreviewResponse(
                    mode = "current",
                    boundary = app.hapi.protocol.wire.ForkBoundary(mode = "current", epoch = 1, tailSeq = 2),
                    counts = app.hapi.protocol.wire.ForkPreviewCounts(kept = 2, excluded = 0),
                ),
            ),
        )
        val h = historyHarness(this, api, historyDetail())
        h.startWithTurn()

        h.viewModel.requestForkCurrent()
        val err = h.viewModel.conversationHistory.first { it.previewError != null }
        assertTrue(err.previewError?.canRetry == true)

        h.viewModel.retryForkPreview()
        h.viewModel.conversationHistory.first { it.preview != null && it.previewError == null }
        h.viewModel.dismissHistoryDialog()
        h.viewModel.conversationHistory.first { !it.flowOpen }

        api.previewResponses.addLast(Result.failure(ApiError(status = 409, body = """{"error":"Cannot preview"}""")))
        h.viewModel.requestForkCurrent()
        val rejected = h.viewModel.conversationHistory.first { it.previewError != null }
        assertFalse(rejected.previewError?.canRetry == true)
        assertEquals(app.hapi.companion.feature.sessions.DialogRefusal.Said("Cannot preview"), rejected.previewError?.refusal)
        h.viewModel.stop()
    }

    // ---------------------------------------------------------------- dsh --

    /** Old-wrapper DSH session: no conversationHistory capability, no points. */
    private fun dshDetail(active: Boolean = true, claudeRewind: JsonElement? = null): Session = Session(
        id = SESSION_ID,
        namespace = "default",
        seq = 3,
        createdAt = 1,
        updatedAt = 2,
        active = active,
        metadata = SessionMetadata(
            path = "/repo/app",
            host = "devbox",
            flavor = "dsh",
            machineId = "m-1",
            dshSessionId = "dsh-native-1",
            claudeRewind = claudeRewind,
        ),
        metadataVersion = 1,
        agentState = null,
        agentStateVersion = 1,
        thinking = false,
        thinkingAt = 0,
        activeTurnStartedAt = null,
    )

    private fun dshMachine(
        capabilities: List<String>? = listOf(RunnerSkew.CAPABILITY_DSH_HISTORICAL_FORK),
    ): Machine = Machine(
        id = "m-1",
        namespace = "default",
        seq = 1,
        createdAt = 1,
        updatedAt = 1,
        active = true,
        activeAt = 1,
        metadata = MachineMetadata(
            host = "devbox",
            platform = "darwin",
            happyCliVersion = "1",
            capabilities = capabilities,
        ),
        metadataVersion = 1,
        runnerState = null,
        runnerStateVersion = 1,
    )

    /** Three complete rounds: u-local-2/u-local-3 are anchors, u-local-1 is the first turn. */
    private fun threeRounds(): MessagesResponse = MessagesResponse(
        listOf(
            userRow("u1", "u-local-1", 1_000), agentMessage("a1", 2, 2_000, "one"),
            userRow("u2", "u-local-2", 3_000), agentMessage("a2", 4, 4_000, "two"),
            userRow("u3", "u-local-3", 5_000), agentMessage("a3", 6, 6_000, "three"),
        ),
        page("latest", hasMore = false),
    )

    private suspend fun Harness.startWithThreeRounds() {
        api.tailResponses += threeRounds()
        viewModel.start()
        viewModel.uiState.first { it.blocks.isNotEmpty() }
    }

    @Test
    fun `dsh session derives the historical gate from the online machine capability`() = runTest {
        val api = HistoryApi()
        val h = historyHarness(this, api, dshDetail())
        h.machineStore.backing.value = listOf(dshMachine())
        h.startWithThreeRounds()

        val gate = h.viewModel.uiState.first { it.historyGate.enabled }.historyGate
        assertTrue(gate.dshHistorical)
        assertFalse(gate.forkCurrent, "historical message fork only: no current fork")
        assertTrue(gate.forkAtMessage)
        assertFalse(gate.rewindToMessage, "no rewind for dsh")
        assertEquals(mapOf("u-local-2" to true, "u-local-3" to true), gate.historyPoints)
        assertEquals(
            mapOf("agent-text:a1:0" to "u-local-2", "agent-text:a2:0" to "u-local-3"),
            gate.assistantForkAnchors,
        )
        h.viewModel.stop()
    }

    @Test
    fun `dsh entries stay hidden while the machine lacks the capability`() = runTest {
        val api = HistoryApi()
        val h = historyHarness(this, api, dshDetail())
        h.machineStore.backing.value = listOf(dshMachine(capabilities = null))
        h.startWithThreeRounds()

        assertEquals(ChatHistoryGate(), h.viewModel.uiState.first { it.blocks.isNotEmpty() }.historyGate)
        h.viewModel.stop()
    }

    @Test
    fun `dsh entries stay hidden when the session's machine is absent`() = runTest {
        val api = HistoryApi()
        val h = historyHarness(this, api, dshDetail())
        h.machineStore.backing.value = listOf(dshMachine().copy(id = "m-other"))
        h.startWithThreeRounds()

        assertEquals(ChatHistoryGate(), h.viewModel.uiState.first { it.blocks.isNotEmpty() }.historyGate)
        h.viewModel.stop()
    }

    @Test
    fun `archived dsh session keeps the derived entries while the runner is online`() = runTest {
        val api = HistoryApi()
        val h = historyHarness(this, api, dshDetail(active = false))
        h.machineStore.backing.value = listOf(dshMachine())
        h.startWithThreeRounds()

        val gate = h.viewModel.uiState.first { it.historyGate.enabled }.historyGate
        assertTrue(gate.dshHistorical)
        h.viewModel.stop()
    }

    @Test
    fun `dsh fork at message opens the preview and confirms with the boundary token`() = runTest {
        val api = HistoryApi()
        val boundary = app.hapi.protocol.wire.ForkBoundary(
            mode = "message",
            messageLocalId = "u-local-2",
            epoch = 1,
            tailSeq = 6,
            nativeTurnId = "6:0f0e0d0c-0b0a-4909-8807-060504030201:digest",
            sourceActive = true,
        )
        api.previewResponses.addLast(
            Result.success(
                app.hapi.protocol.wire.ForkPreviewResponse(
                    mode = "message",
                    boundary = boundary,
                    keptTail = listOf(userRow("u1", "u-local-1", 1_000), agentMessage("a1", 2, 2_000, "one")),
                    excluded = listOf(userRow("u2", "u-local-2", 3_000)),
                    counts = app.hapi.protocol.wire.ForkPreviewCounts(kept = 2, excluded = 4),
                ),
            ),
        )
        val h = historyHarness(this, api, dshDetail())
        h.machineStore.backing.value = listOf(dshMachine())
        h.startWithThreeRounds()
        val events = mutableListOf<ChatEvent>()
        h.recordEvents(events)

        h.viewModel.requestForkAtMessage("u-local-2")
        val opened = h.viewModel.conversationHistory.first { it.preview != null }
        assertEquals(listOf("message" to "u-local-2"), api.previewCalls.value)
        assertEquals("message", opened.preview?.view?.kind)
        assertTrue(opened.dshHistorical, "the preview dialog shows the dsh note")

        h.viewModel.confirmHistoryAction()
        withTimeout(1_000) { api.forkCalls.first { it.isNotEmpty() } }
        assertEquals(listOf(SESSION_ID to "u-local-2"), api.forkCalls.value)
        assertEquals(listOf<app.hapi.protocol.wire.ForkBoundary?>(boundary), api.forkBoundaries.value)
        assertEquals(listOf<Boolean?>(null), api.forkLatestCompletedFlags.value)
        h.viewModel.conversationHistory.first { it.preview == null && !it.opPending }
        assertEquals("sess-fork", events.filterIsInstance<ChatEvent.SessionSuperseded>().singleOrNull()?.sessionId)
        h.viewModel.stop()
    }

    @Test
    fun `dsh preview 404 closes the flow and hides the entries without the legacy confirm`() = runTest {
        val api = HistoryApi() // default forkPreview answer: ApiError(404)
        val h = historyHarness(this, api, dshDetail())
        h.machineStore.backing.value = listOf(dshMachine())
        h.startWithThreeRounds()
        h.viewModel.uiState.first { it.historyGate.enabled }

        h.viewModel.requestForkAtMessage("u-local-2")
        // No legacy token-less confirm dialog and no fork RPC: the entry was a
        // false positive on this hub and hides for this session visit.
        h.viewModel.uiState.first { !it.historyGate.enabled }
        val flow = h.viewModel.conversationHistory.value
        assertFalse(flow.flowOpen)
        assertNull(flow.dialog)
        assertNull(flow.preview)
        assertTrue(api.forkCalls.value.isEmpty())
        h.viewModel.stop()
    }

    @Test
    fun `dsh preview 409 from an old hub without the dsh branch hides the entry`() = runTest {
        // Old hubs already ship /fork-preview but answer a DSH message fork
        // with the codex-only guard — same treatment as the 404.
        val api = HistoryApi()
        api.previewFailure = ApiError.from(
            409,
            """{"error":"Historical fork is not supported for this session"}""",
        )
        val h = historyHarness(this, api, dshDetail())
        h.machineStore.backing.value = listOf(dshMachine())
        h.startWithThreeRounds()
        h.viewModel.uiState.first { it.historyGate.enabled }

        h.viewModel.requestForkAtMessage("u-local-2")
        h.viewModel.uiState.first { !it.historyGate.enabled }
        val flow = h.viewModel.conversationHistory.value
        assertFalse(flow.flowOpen)
        assertNull(flow.dialog)
        assertNull(flow.preview)
        assertNull(flow.previewError, "no error dialog: the entry itself was the false positive")
        assertTrue(api.forkCalls.value.isEmpty())
        h.viewModel.stop()
    }

    @Test
    fun `archived dsh preview 409 inactive-fork guard hides the entry`() = runTest {
        val api = HistoryApi()
        api.previewFailure = ApiError.from(
            409,
            """{"error":"Inactive fork requires a Codex session with native history and a machine binding"}""",
        )
        val h = historyHarness(this, api, dshDetail(active = false))
        h.machineStore.backing.value = listOf(dshMachine())
        h.startWithThreeRounds()
        h.viewModel.uiState.first { it.historyGate.enabled }

        h.viewModel.requestForkAtMessage("u-local-2")
        h.viewModel.uiState.first { !it.historyGate.enabled }
        val flow = h.viewModel.conversationHistory.value
        assertFalse(flow.flowOpen)
        assertNull(flow.dialog)
        assertNull(flow.previewError)
        assertTrue(api.forkCalls.value.isEmpty())
        h.viewModel.stop()
    }

    @Test
    fun `dsh confirm 409 from an old hub closes the flow and hides the entry`() = runTest {
        val api = HistoryApi()
        val boundary = app.hapi.protocol.wire.ForkBoundary(
            mode = "message",
            messageLocalId = "u-local-2",
            epoch = 1,
            tailSeq = 6,
            nativeTurnId = "6:0f0e0d0c-0b0a-4909-8807-060504030201:digest",
            sourceActive = true,
        )
        api.previewResponses.addLast(
            Result.success(
                app.hapi.protocol.wire.ForkPreviewResponse(
                    mode = "message",
                    boundary = boundary,
                    keptTail = listOf(userRow("u1", "u-local-1", 1_000), agentMessage("a1", 2, 2_000, "one")),
                    excluded = listOf(userRow("u2", "u-local-2", 3_000)),
                    counts = app.hapi.protocol.wire.ForkPreviewCounts(kept = 2, excluded = 4),
                ),
            ),
        )
        api.forkFailure = ApiError.from(
            409,
            """{"error":"Historical fork is not supported for this session"}""",
        )
        val h = historyHarness(this, api, dshDetail())
        h.machineStore.backing.value = listOf(dshMachine())
        h.startWithThreeRounds()

        h.viewModel.requestForkAtMessage("u-local-2")
        h.viewModel.conversationHistory.first { it.preview != null }

        h.viewModel.confirmHistoryAction()
        withTimeout(1_000) { api.forkCalls.first { it.isNotEmpty() } }
        // The confirm's old-hub refusal closes the dialog and hides the entry
        // instead of surfacing as an in-dialog refusal.
        h.viewModel.uiState.first { !it.historyGate.enabled }
        val flow = h.viewModel.conversationHistory.value
        assertFalse(flow.flowOpen)
        assertNull(flow.preview)
        assertNull(flow.refusal)
        h.viewModel.stop()
    }

    @Test
    fun `any other dsh 409 stays visible and keeps the entry`() = runTest {
        val api = HistoryApi()
        api.previewFailure = ApiError.from(
            409,
            """{"error":"The source runner must be online and support DSH historical fork"}""",
        )
        val h = historyHarness(this, api, dshDetail())
        h.machineStore.backing.value = listOf(dshMachine())
        h.startWithThreeRounds()
        h.viewModel.uiState.first { it.historyGate.enabled }

        h.viewModel.requestForkAtMessage("u-local-2")
        // A new hub's 409 answers a condition the operator can act on: it
        // shows as the dismiss-only error dialog and the entry survives.
        h.viewModel.conversationHistory.first { it.previewError != null }
        assertNull(h.viewModel.conversationHistory.value.dialog)
        assertTrue(h.viewModel.uiState.value.historyGate.enabled)
        h.viewModel.dismissHistoryDialog()
        h.viewModel.conversationHistory.first { !it.flowOpen }
        assertTrue(h.viewModel.uiState.value.historyGate.enabled)
        h.viewModel.stop()
    }

    @Test
    fun `non-dsh 404 keeps opening the legacy confirm dialog`() = runTest {
        val api = HistoryApi() // default forkPreview answer: ApiError(404)
        val h = historyHarness(this, api, historyDetail())
        h.startWithTurn()

        h.viewModel.requestForkAtMessage("u-local-1")
        assertEquals(
            PendingHistoryAction.ForkAtMessage("u-local-1"),
            h.viewModel.conversationHistory.first { it.dialog != null }.dialog,
        )
        h.viewModel.stop()
    }
}
