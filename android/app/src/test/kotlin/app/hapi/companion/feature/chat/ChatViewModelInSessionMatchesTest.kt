package app.hapi.companion.feature.chat

import app.hapi.companion.testing.JvmClock
import app.hapi.companion.feature.sessions.ChatOpenTarget
import app.hapi.data.sse.SseEngine
import app.hapi.data.store.LastSeenStore
import app.hapi.data.store.MessageWindowStores
import app.hapi.data.store.StoreSyncTargets
import app.hapi.protocol.window.MessageViewMode
import app.hapi.protocol.wire.DecryptedMessage
import app.hapi.protocol.wire.MessageContextResponse
import app.hapi.protocol.wire.MessagesResponse
import app.hapi.protocol.wire.SessionContentMatch
import app.hapi.protocol.wire.SessionContentMatchesResponse
import java.io.IOException
import java.util.concurrent.ConcurrentHashMap
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertIs
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest

/**
 * §3.5 in-session match navigation (web `HappyThread`'s `searchMatches`):
 * the bar's model over the word a search jump carried — fetch with its 30 s
 * TTL memory cache (shared across holders by injection), cycling ↑/↓ through
 * the loaded matches by re-using the locate pipeline, the "N+" cap
 * semantics, what cancels a request in flight (a replaced word, a cleared
 * word, leaving the session), and the one ordering that keeps an answer —
 * fast, late, or failed — from landing in a navigation it was not asked for.
 */
@OptIn(kotlinx.coroutines.ExperimentalCoroutinesApi::class)
class ChatViewModelInSessionMatchesTest {
    @Test
    fun `an initial search target asks for its word and lands the matches with the jump row current`() = runTest {
        val api = ContentSearchApi()
        val h = MatchHarness(this, api, initialTarget = ChatOpenTarget("m-2", "needle"))

        assertEquals("needle", api.entered.receive())
        assertEquals(listOf(Triple(SESSION_ID, "needle", 500)), api.calls.value)
        api.reply("needle", response(matches = listOf(match("m-3", 5_000), match("m-2", 4_000)), total = 563))

        val state = h.viewModel.inSessionMatches.first { !it.loading }
        assertEquals("needle", state.query)
        assertTrue(state.active)
        assertEquals(listOf("m-3", "m-2"), state.matches.map { it.messageId })
        assertEquals(563, state.total)
        assertEquals(1, state.currentIndex)
        assertEquals("m-2", state.currentMessageId)
        assertTrue(state.totalExceedsLoaded, "the capped answer carries the n+ semantics")
        assertTrue(state.canNavigate)
        h.viewModel.stop()
    }

    @Test
    fun `counts cycle forward one to two of five and wrap in both directions`() = runTest {
        val api = ContentSearchApi()
        val h = MatchHarness(this, api)
        h.viewModel.openLocateTarget(ChatOpenTarget("m-5", "needle"))
        assertEquals("needle", api.entered.receive())
        api.reply("needle", response(matches = (5 downTo 1).map { match("m-$it", it * 1_000L) }, total = 5))
        h.viewModel.inSessionMatches.first { !it.loading }

        // 1/5 → 2/5: the pick becomes a locate target and the count moves.
        h.viewModel.navigateInSessionMatch(1)
        assertEquals(1, h.viewModel.inSessionMatches.value.currentIndex)
        assertEquals("m-4", h.viewModel.inSessionMatches.value.currentMessageId)
        assertEquals(LocateTarget.Pending(ChatOpenTarget("m-4", "needle"), version = 2), h.viewModel.locateTarget.value)

        // …and the cycle wraps both ways: forward through the end, backward before the start.
        repeat(3) { h.viewModel.navigateInSessionMatch(1) }
        assertEquals(4, h.viewModel.inSessionMatches.value.currentIndex)
        h.viewModel.navigateInSessionMatch(1)
        assertEquals(0, h.viewModel.inSessionMatches.value.currentIndex)
        h.viewModel.navigateInSessionMatch(-1)
        assertEquals(4, h.viewModel.inSessionMatches.value.currentIndex)
        assertEquals("m-1", h.viewModel.inSessionMatches.value.currentMessageId)
        assertEquals(LocateTarget.Pending(ChatOpenTarget("m-1", "needle"), version = 7), h.viewModel.locateTarget.value)
        assertEquals(1, api.calls.value.size, "arrow picks never re-ask the hub for the same word")
        assertFalse(h.viewModel.inSessionMatches.value.totalExceedsLoaded)
        h.viewModel.stop()
    }

    @Test
    fun `a single match re-centers by re-running the locate pipeline for the same row`() = runTest {
        val api = ContentSearchApi()
        val h = MatchHarness(this, api)
        api.tailResponses += latest(agentMessage("m-1", 3, 3_000, "needle found"))
        h.viewModel.start()
        h.viewModel.uiState.first { it.blocks.isNotEmpty() && !it.isSyncingTail }

        h.viewModel.openLocateTarget(ChatOpenTarget("m-1", "needle"))
        assertEquals("needle", api.entered.receive())
        api.reply("needle", response(matches = listOf(match("m-1", 3_000)), total = 1))

        // The match fetch and the locate run as two independent flows: settle
        // the matches before judging the location that was racing them.
        val settled = h.viewModel.inSessionMatches.first { !it.loading && it.matches.size == 1 }
        assertEquals(0, settled.currentIndex)
        val first = h.viewModel.awaitMessageAnchor("m-1:0")
        h.viewModel.consumeLocateTarget(first.version)
        assertEquals(LocateTarget.Applied(first.version, "m-1:0", SearchMatchTarget("needle", 0)), h.viewModel.locateTarget.value)

        h.viewModel.navigateInSessionMatch(1)
        val state = h.viewModel.inSessionMatches.value
        assertEquals(0, state.currentIndex)
        assertEquals("m-1", state.currentMessageId)
        assertEquals(1, state.matches.size, "the re-center keeps the settled matches")
        val recentered = h.viewModel.awaitMessageAnchor("m-1:0")
        assertTrue(recentered.version > first.version, "the completed jump is reset so the location runs again")
        h.viewModel.consumeLocateTarget(recentered.version)
        assertEquals(LocateTarget.Applied(recentered.version, "m-1:0", SearchMatchTarget("needle", 0)), h.viewModel.locateTarget.value)
        h.viewModel.stop()
    }

    @Test
    fun `zero matches keep the navigation disabled and the arrows inert`() = runTest {
        val api = ContentSearchApi()
        val h = MatchHarness(this, api)
        h.viewModel.openLocateTarget(ChatOpenTarget("m-1", "needle"))
        assertEquals("needle", api.entered.receive())
        api.reply("needle", response(matches = emptyList(), total = 0))

        val state = h.viewModel.inSessionMatches.first { !it.loading }
        assertFalse(state.canNavigate)
        assertEquals(0, state.total)
        assertEquals(-1, state.currentIndex)
        val pending = h.viewModel.locateTarget.value

        h.viewModel.navigateInSessionMatch(1)
        h.viewModel.navigateInSessionMatch(-1)
        assertEquals(pending, h.viewModel.locateTarget.value)
        assertEquals(-1, h.viewModel.inSessionMatches.value.currentIndex)
        h.viewModel.stop()
    }

    @Test
    fun `opening a target without a search word replaces the navigation and cancels its request`() = runTest {
        val api = ContentSearchApi()
        val h = MatchHarness(this, api)
        h.viewModel.openLocateTarget(ChatOpenTarget("m-1", "needle"))
        assertEquals("needle", api.entered.receive())

        h.viewModel.openLocateTarget(ChatOpenTarget(pendingRequestId = "question"))
        runCurrent()
        assertEquals(1, api.cancelled, "the pending-question target cancels the word's request in flight")
        val state = h.viewModel.inSessionMatches.value
        assertNull(state.query)
        assertFalse(state.active)
        assertEquals(LocateTarget.Pending(ChatOpenTarget(pendingRequestId = "question"), version = 2), h.viewModel.locateTarget.value)
        h.viewModel.stop()
    }

    @Test
    fun `a pending-question target never starts the match navigation`() = runTest {
        val api = ContentSearchApi()
        val h = MatchHarness(this, api, initialTarget = ChatOpenTarget(pendingRequestId = "question"))
        runCurrent()
        assertFalse(h.viewModel.inSessionMatches.value.active)
        assertTrue(api.calls.value.isEmpty(), "nothing is asked without a word")
        assertTrue(api.entered.tryReceive().isFailure)
        h.viewModel.stop()
    }

    @Test
    fun `a repeated word inside the ttl is served from memory and asked for again once stale`() = runTest {
        val api = ContentSearchApi()
        val h = MatchHarness(this, api)
        h.viewModel.openLocateTarget(ChatOpenTarget("m-1", "needle"))
        assertEquals("needle", api.entered.receive())
        api.reply("needle", response(matches = listOf(match("m-1", 1_000)), total = 1))
        h.viewModel.inSessionMatches.first { !it.loading }

        h.viewModel.dismissInSessionMatches()
        h.viewModel.openLocateTarget(ChatOpenTarget("m-1", "needle"))
        val cached = h.viewModel.inSessionMatches.first { it.active && !it.loading }
        assertEquals(1, api.calls.value.size, "the 30 s memory cache serves the repeat without a request")
        assertEquals(listOf("m-1"), cached.matches.map { it.messageId })

        h.clock = 30_000
        h.viewModel.dismissInSessionMatches()
        h.viewModel.openLocateTarget(ChatOpenTarget("m-1", "needle"))
        assertEquals("needle", api.entered.receive())
        assertEquals(2, api.calls.value.size, "past the ttl the hub is asked again")
        api.reply("needle", response(matches = listOf(match("m-1", 1_000), match("m-0", 500)), total = 2))
        assertEquals(2, h.viewModel.inSessionMatches.first { it.matches.size == 2 }.total)
        h.viewModel.stop()
    }

    @Test
    fun `a shared cache answers the same word for a new holder and stays per hub`() = runTest {
        val cache = InSessionMatchMemoryCache()
        val api = ContentSearchApi()
        val h = MatchHarness(this, api, hubKey = "hub-a", cache = cache)
        h.viewModel.openLocateTarget(ChatOpenTarget("m-1", "needle"))
        assertEquals("needle", api.entered.receive())
        api.reply("needle", response(matches = listOf(match("m-1", 1_000)), total = 1))
        h.viewModel.inSessionMatches.first { !it.loading }
        h.viewModel.stop()

        val api2 = ContentSearchApi()
        val h2 = MatchHarness(this, api2, hubKey = "hub-a", cache = cache)
        h2.viewModel.openLocateTarget(ChatOpenTarget("m-1", "needle"))
        val shared = h2.viewModel.inSessionMatches.first { !it.loading }
        assertTrue(api2.calls.value.isEmpty(), "the shared cache serves the new holder without asking")
        assertEquals(listOf("m-1"), shared.matches.map { it.messageId })
        assertEquals(0, shared.currentIndex)

        val api3 = ContentSearchApi()
        val h3 = MatchHarness(this, api3, hubKey = "hub-b", cache = cache)
        h3.viewModel.openLocateTarget(ChatOpenTarget("m-1", "needle"))
        assertEquals("needle", api3.entered.receive(), "another hub's key misses the same word")
        api3.reply("needle", response(matches = listOf(match("m-1", 1_000), match("m-0", 500)), total = 2))
        h3.viewModel.inSessionMatches.first { it.matches.size == 2 }
        h2.viewModel.stop()
        h3.viewModel.stop()
    }

    @Test
    fun `changing the word cancels the first request in flight and only the new word lands`() = runTest {
        val api = ContentSearchApi()
        val h = MatchHarness(this, api)
        h.viewModel.openLocateTarget(ChatOpenTarget("m-1", "alpha"))
        assertEquals("alpha", api.entered.receive())

        h.viewModel.openLocateTarget(ChatOpenTarget("n-1", "beta"))
        assertEquals("beta", api.entered.receive())
        runCurrent()
        assertEquals(1, api.cancelled, "the replaced word's request is cancelled in flight")
        api.reply("beta", response(matches = listOf(match("n-1", 9_000)), total = 1))

        val landed = h.viewModel.inSessionMatches.first { !it.loading && it.query == "beta" }
        assertEquals(listOf("n-1"), landed.matches.map { it.messageId })
        h.viewModel.stop()
    }

    @Test
    fun `an answer that returns after the word was cleared is rejected by identity`() = runTest {
        val api = ContentSearchApi()
        val h = MatchHarness(this, api)
        // The hub's answer comes back after the navigation moved on: model the
        // takeover from inside the transport, past the abort point, so the
        // caller does see the answer — only the request identity can drop it.
        api.onAnswered = { h.viewModel.dismissInSessionMatches() }

        h.viewModel.openLocateTarget(ChatOpenTarget("m-1", "alpha"))
        assertEquals("alpha", api.entered.receive())
        api.reply("alpha", response(matches = listOf(match("m-1", 1_000)), total = 1))
        runCurrent()

        val state = h.viewModel.inSessionMatches.value
        assertNull(state.query)
        assertFalse(state.active)
        assertTrue(state.matches.isEmpty(), "the late answer cannot land in the cleared navigation")
        assertEquals(0, state.total)
        h.viewModel.stop()
    }

    @Test
    fun `an answer racing the activation itself lands after the reset it belongs to`() = runTest {
        val api = ContentSearchApi()
        val unconfined = CoroutineScope(SupervisorJob() + Dispatchers.Unconfined)
        val h = MatchHarness(this, api, scope = unconfined)
        try {
            h.viewModel.openLocateTarget(ChatOpenTarget("m-1", "needle"))
            assertEquals("needle", api.entered.receive())
            api.reply("needle", response(matches = listOf(match("m-1", 1_000)), total = 1))
            h.viewModel.inSessionMatches.first { !it.loading }
            h.viewModel.dismissInSessionMatches()

            // Re-asking the warm word: the collector answers inside the
            // activation (undispatched, the worker's fastest possible race),
            // so the answer must land after the loading reset that asked for
            // it — never be overwritten by it.
            h.viewModel.openLocateTarget(ChatOpenTarget("m-1", "needle"))
            val state = h.viewModel.inSessionMatches.value
            assertTrue(state.active)
            assertFalse(state.loading, "the inline answer cannot be clobbered by the activation reset")
            assertEquals(listOf("m-1"), state.matches.map { it.messageId })
            assertEquals(0, state.currentIndex)
            assertEquals(1, state.total)
        } finally {
            h.viewModel.stop()
            unconfined.cancel()
        }
    }

    @Test
    fun `clearing the word cancels the in-flight request and consumes the route target`() = runTest {
        val api = ContentSearchApi()
        val h = MatchHarness(this, api, initialTarget = ChatOpenTarget("m-1", "alpha"))
        assertEquals("alpha", api.entered.receive())

        h.viewModel.dismissInSessionMatches()
        runCurrent()
        assertEquals(1, api.cancelled, "the cleared word's request is cancelled in flight")
        val state = h.viewModel.inSessionMatches.value
        assertNull(state.query)
        assertFalse(state.active)
        assertNull(h.viewModel.locateTarget.value)
        assertTrue(h.viewModel.initialTargetConsumed.value, "closing the bar consumes the route target like the web's dismiss")
        h.viewModel.stop()
    }

    @Test
    fun `jumping back to latest ends the match navigation and cancels its request`() = runTest {
        val api = ContentSearchApi()
        val h = MatchHarness(this, api)
        h.viewModel.openLocateTarget(ChatOpenTarget("m-1", "needle"))
        assertEquals("needle", api.entered.receive())

        h.viewModel.jumpToLatest()
        runCurrent()
        assertEquals(1, api.cancelled, "the word's request is cancelled with the target")
        assertFalse(h.viewModel.inSessionMatches.value.active, "no bar stays lit over the tail to pull the reader back")
        assertNull(h.viewModel.locateTarget.value)
        h.viewModel.stop()
    }

    @Test
    fun `a target that proves missing ends the word navigation`() = runTest {
        val api = ContentSearchApi()
        val h = MatchHarness(this, api)
        api.tailResponses += latest(agentMessage("latest", 10, 10_000, "tail"))
        h.viewModel.start()
        h.viewModel.uiState.first { it.blocks.isNotEmpty() && !it.isSyncingTail }

        h.viewModel.openLocateTarget(ChatOpenTarget("gone", "find"))
        assertEquals("find", api.entered.receive())
        val missing = assertIs<LocateTarget.Missing>(h.viewModel.locateTarget.first { it is LocateTarget.Missing })
        runCurrent()
        assertEquals(1, api.cancelled, "the word's request goes with the missing target")
        assertFalse(h.viewModel.inSessionMatches.value.active)

        h.viewModel.consumeLocateTarget(missing.version)
        assertNull(h.viewModel.locateTarget.value)
        assertFalse(h.viewModel.inSessionMatches.value.active)
        h.viewModel.stop()
    }

    @Test
    fun `closing the bar on a cold search returns the reader to the latest`() = runTest {
        val api = ContentSearchApi()
        val h = MatchHarness(this, api, initialTarget = ChatOpenTarget("m-1", "find"))
        api.holdContexts = CompletableDeferred()
        api.tailResponses += latest(agentMessage("latest", 10, 10_000, "tail"))
        h.viewModel.start()
        assertEquals("find", api.entered.receive())
        assertEquals("m-1", api.contextRequests.receive(), "the locate is held on its context request")

        h.viewModel.dismissInSessionMatches()
        runCurrent()
        assertEquals(1, api.cancelled, "closing cancels the word's request with the locate")
        assertNull(h.viewModel.locateTarget.value)
        assertFalse(h.viewModel.inSessionMatches.value.active)

        // Nothing was retained — the search was the only context — so closing
        // restores the ordinary tail instead of stranding an empty thread.
        h.viewModel.uiState.first { it.blocks.isNotEmpty() }
        val store = h.messageWindows.open(SESSION_ID)
        assertEquals(MessageViewMode.Tail, store.state.value.viewMode)
        assertEquals(listOf("latest"), store.state.value.messages.map { it.id })
        h.viewModel.stop()
    }

    @Test
    fun `leaving the session cancels the match request still in flight`() = runTest {
        val api = ContentSearchApi()
        val h = MatchHarness(this, api)
        h.viewModel.openLocateTarget(ChatOpenTarget("m-1", "alpha"))
        assertEquals("alpha", api.entered.receive())

        h.viewModel.stop()
        runCurrent()
        assertEquals(1, api.cancelled, "stop tears the search down with the session pipe")
    }

    @Test
    fun `a failed search keeps the bar on its zero-match state and a later jump asks again`() = runTest {
        val api = ContentSearchApi()
        val h = MatchHarness(this, api)
        h.viewModel.openLocateTarget(ChatOpenTarget("m-1", "needle"))
        assertEquals("needle", api.entered.receive())
        api.fail("needle", IOException("offline"))

        val failed = h.viewModel.inSessionMatches.first { !it.loading }
        assertTrue(failed.matches.isEmpty())
        assertEquals(0, failed.total)
        assertFalse(failed.canNavigate)
        assertEquals("needle", failed.query)

        // Nothing of a failure is cached: the same word, jumped again, is asked for again.
        h.viewModel.dismissInSessionMatches()
        h.viewModel.openLocateTarget(ChatOpenTarget("m-1", "needle"))
        assertEquals("needle", api.entered.receive())
        assertEquals(2, api.calls.value.size)
        api.reply("needle", response(matches = listOf(match("m-1", 1_000)), total = 1))
        val recovered = h.viewModel.inSessionMatches.first { !it.loading && it.matches.isNotEmpty() }
        assertEquals(0, recovered.currentIndex)
        h.viewModel.stop()
    }

    // ----------------------------------------------------------------- kit --

    /** Search word script: one gated call per word, with cancellation counted. */
    private class ContentSearchApi : FakeMessagesApi() {
        val calls = MutableStateFlow<List<Triple<String, String, Int>>>(emptyList())
        val entered = Channel<String>(Channel.UNLIMITED)
        val contextRequests = Channel<String>(Channel.UNLIMITED)
        var cancelled = 0

        /**
         * Runs inside the transport as the answer returns — past the abort
         * point — to model a takeover racing the answer's landing.
         */
        var onAnswered: ((query: String) -> Unit)? = null

        /** While set, context lookups wait for it before answering null (the message is gone). */
        var holdContexts: CompletableDeferred<Unit>? = null

        private val gates = ConcurrentHashMap<String, CompletableDeferred<Result<SessionContentMatchesResponse>>>()

        fun reply(query: String, response: SessionContentMatchesResponse) {
            gates.remove(query)?.complete(Result.success(response))
        }

        fun fail(query: String, error: Exception) {
            gates.remove(query)?.complete(Result.failure(error))
        }

        override suspend fun searchSessionContentMatches(
            sessionId: String,
            query: String,
            limit: Int,
        ): SessionContentMatchesResponse {
            calls.update { it + Triple(sessionId, query, limit) }
            entered.send(query)
            val gate = gates.getOrPut(query) { CompletableDeferred() }
            val answer = try {
                gate.await().getOrThrow()
            } catch (cancellation: CancellationException) {
                cancelled += 1
                gates.remove(query, gate)
                throw cancellation
            }
            onAnswered?.invoke(query)
            return answer
        }

        override suspend fun getMessageContext(sessionId: String, messageId: String): MessageContextResponse? {
            contextRequests.send(messageId)
            holdContexts?.await()
            return null
        }
    }

    /** [Harness] with the match cache, hub key, scope, and clock made injectable. */
    private class MatchHarness(
        testScope: TestScope,
        val api: ContentSearchApi,
        initialTarget: ChatOpenTarget? = null,
        scope: CoroutineScope = testScope.backgroundScope,
        hubKey: String = "",
        cache: InSessionMatchCache = InSessionMatchMemoryCache(),
    ) {
        var clock: Long = 0
        val messageWindows = MessageWindowStores(api = api, scope = scope)
        private val sessionStore = FakeSessionStore().apply { detailToLoad = detailSession() }

        val viewModel = ChatViewModel(
            sessionId = SESSION_ID,
            api = api,
            sessionStore = sessionStore,
            machineStore = FakeMachineStore(),
            lastSeenStore = LastSeenStore(scope),
            messageWindows = messageWindows,
            sseEngine = SseEngine(
                baseUrl = "http://hub.test",
                transport = ScriptedTransport(listOf("ok")),
                tokenProvider = { "jwt" },
                scope = scope, nowMs = JvmClock.monotonicMs,
            ),
            syncTargets = StoreSyncTargets(sessionStore, FakeMachineStore(), scope, messageWindows),
            scope = scope,
            pipelineDispatcher = StandardTestDispatcher(testScope.testScheduler),
            uiDispatcher = StandardTestDispatcher(testScope.testScheduler),
            now = { clock },
            hubKey = hubKey,
            inSessionMatchCache = cache,
            initialTarget = initialTarget,
        )
    }

    private fun match(messageId: String, at: Long) = SessionContentMatch(
        messageId = messageId,
        role = "assistant",
        seq = at,
        createdAt = at,
        snippet = "…needle…",
        truncated = false,
    )

    private fun response(matches: List<SessionContentMatch>, total: Int) = SessionContentMatchesResponse(
        matches = matches,
        total = total,
        hasPotentiallyIncompleteResults = false,
    )

    private fun latest(vararg messages: DecryptedMessage) = MessagesResponse(
        messages.toList(),
        page(
            "latest", false, nextBeforeAt = messages.first().positionAt, nextBeforeSeq = messages.first().seq,
            snapshotHeadAt = messages.last().positionAt, snapshotHeadSeq = messages.last().seq,
        ),
    )

    private suspend fun ChatViewModel.awaitMessageAnchor(blockId: String): LocateTarget.Resolving =
        assertIs<LocateTarget.Resolving>(
            locateTarget.first {
                ((it as? LocateTarget.Resolving)?.destination as? LocateTarget.Destination.Message)?.blockId == blockId
            },
        )
}
