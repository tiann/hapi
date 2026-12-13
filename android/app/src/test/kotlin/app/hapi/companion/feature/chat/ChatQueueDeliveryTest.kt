package app.hapi.companion.feature.chat

import app.hapi.companion.feature.settings.ChatSettings
import app.hapi.companion.feature.settings.InMemoryChatPrefs
import app.hapi.companion.feature.settings.ToolCardDisplayMode
import app.hapi.protocol.wire.AgentState
import app.hapi.protocol.wire.DecryptedMessage
import app.hapi.protocol.wire.DeliverQueuedMessageNowResponse
import app.hapi.protocol.wire.FeaturesResponse
import app.hapi.protocol.wire.HubSettingsResponse
import app.hapi.protocol.wire.InputTranslationFeature
import app.hapi.protocol.wire.InvokedLocalMessage
import app.hapi.protocol.wire.OptionalField
import app.hapi.protocol.wire.QueuedStateResponse
import app.hapi.protocol.wire.SessionMetadata
import app.hapi.protocol.wire.SteerQueuedMessageResponse
import app.hapi.protocol.window.MessageStatus
import app.hapi.protocol.window.WindowMessage
import app.hapi.protocol.window.asWindowMessage
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.atomic.AtomicInteger
import org.junit.Rule
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

/**
 * The queue's three unsettled states, the steer receipt's read-back, the send
 * timing that decides "queued", the task-source gating, the composer's EN
 * badge, and the tool-card display mode — the ViewModel
 * halves of the web parity list (web `queuedMessageActions.tsx`,
 * `useSteerQueuedMessage`, `useSendMessage`,
 * `useSessionInputTranslation`, `useToolCardDisplayMode`).
 */
@OptIn(kotlinx.coroutines.ExperimentalCoroutinesApi::class)
class ChatQueueDeliveryTest {

    @get:Rule
    val retryOnUncompleted = RetryOnTimingRace()

    /** [FakeMessagesApi] with the steer/queued-state/features surfaces scripted. */
    private class QueueApi : FakeMessagesApi() {
        var steerAnswer: SteerQueuedMessageResponse = SteerQueuedMessageResponse(status = "steered")
        val steerCalls = CopyOnWriteArrayList<String>()
        val deliverNowCalls = CopyOnWriteArrayList<String>()
        val cancelCalls = CopyOnWriteArrayList<String>()

        var queuedStateAnswer: (List<String>) -> QueuedStateResponse = { ids ->
            QueuedStateResponse(queuedLocalIds = ids, invokedLocalMessages = emptyList())
        }
        var queuedStateGate: CompletableDeferred<Unit>? = null
        val queuedStateAsks = CopyOnWriteArrayList<List<String>>()

        /** Holds the POST of a send while the test moves the session under it. */
        var sendGate: CompletableDeferred<Unit>? = null
        val firstSendEntered = CompletableDeferred<Unit>()

        var featuresAnswer: FeaturesResponse = FeaturesResponse()
        var publicHubSettings: HubSettingsResponse = HubSettingsResponse()

        override suspend fun steerMessage(sessionId: String, messageId: String): SteerQueuedMessageResponse {
            steerCalls += messageId
            return steerAnswer
        }

        override suspend fun deliverQueuedMessageNow(sessionId: String, messageId: String): DeliverQueuedMessageNowResponse {
            deliverNowCalls += messageId
            return super.deliverQueuedMessageNow(sessionId, messageId)
        }

        override suspend fun cancelMessage(sessionId: String, messageId: String): app.hapi.protocol.wire.CancelMessageResponse {
            cancelCalls += messageId
            return super.cancelMessage(sessionId, messageId)
        }

        override suspend fun getQueuedState(sessionId: String, localIds: List<String>): QueuedStateResponse {
            queuedStateAsks += localIds
            queuedStateGate?.await()
            return queuedStateAnswer(localIds)
        }

        override suspend fun sendMessage(sessionId: String, message: app.hapi.protocol.wire.SendMessageRequest) {
            firstSendEntered.complete(Unit)
            sendGate?.await()
            super.sendMessage(sessionId, message)
        }

        /** Nothing of this fake stays parked past the verdict a test gave (`Harness.close`). */
        override fun releaseGates() {
            super.releaseGates()
            sendGate?.complete(Unit)
            queuedStateGate?.complete(Unit)
        }

        override suspend fun getFeatures(): FeaturesResponse = featuresAnswer

        override suspend fun getPublicHubSettings(): HubSettingsResponse = publicHubSettings
    }

    /**
     * A stored, uninvoked user row the hub would serve (never an optimistic
     * bubble), projected the way the SSE ingest projects it
     * ([DecryptedMessage.asWindowMessage]): a `deliveryState` of
     * `indeterminate` becomes the client `Indeterminate` status, and the wire
     * `deliveryPending` flag rides along — a raw [WindowMessage] wrap would
     * leave the row looking settled.
     */
    private fun queuedServerRow(
        id: String,
        localId: String,
        text: String = localId,
        deliveryState: String? = null,
        deliveryPending: Boolean? = null,
    ): WindowMessage = DecryptedMessage(
        id = id,
        seq = 7,
        localId = localId,
        createdAt = 500,
        invokedAt = OptionalField.Present(null),
        deliveryState = deliveryState,
        deliveryPending = deliveryPending,
        content = buildJsonObject {
            put("role", "user")
            put("content", buildJsonObject {
                put("type", "text")
                put("text", text)
            })
        },
    ).asWindowMessage()

    private fun codexDetail(
        thinking: Boolean = true,
        agentState: AgentState? = null,
        translateInput: Boolean? = null,
    ) = detailSession().copy(
        thinking = thinking,
        agentState = agentState,
        metadata = SessionMetadata(path = "/repo/app", host = "box", flavor = "codex", translateInput = translateInput),
    )

    private suspend fun Harness.window() = messageWindows.open(SESSION_ID)

    private fun Harness.drive(detail: app.hapi.protocol.wire.Session) {
        sessionStore.detailToLoad = detail
        sessionStore.setDetail(detail)
    }

    // ------------------------------------------------------ the three states --

    @Test
    fun `an unsettled row says which of the three it is - and only the unknown one offers retry`() = runTest {
        val api = QueueApi()
        val h = Harness(this, ScriptedTransport(listOf("ok")), api, chatPrefs = InMemoryChatPrefs())
        val compaction = AgentState(
            steeringActive = true,
            codexCompactionPendingMessageIds = listOf("l-com"),
        )
        h.drive(codexDetail(agentState = compaction))
        h.viewModel.start()
        // Drain the initial tail sync before injecting live rows for this scenario.
        runCurrent()

        h.window().ingestSseMessages(
            listOf(
                queuedServerRow("srv-com", "l-com", deliveryState = "indeterminate"),
                queuedServerRow("srv-dis", "l-dis", deliveryState = "indeterminate", deliveryPending = true),
                queuedServerRow("srv-unk", "l-unk", deliveryState = "indeterminate"),
                queuedServerRow("srv-ord", "l-ord"),
            ),
        )

        val rows = h.viewModel.queuedRows.first { it.size == 4 }.associateBy { it.localId }

        // The CLI's live compaction holds it: not unknown, no retry, no dispatch claim.
        val compacting = rows.getValue("l-com")
        assertTrue(compacting.waitingForCompaction)
        assertFalse(compacting.deliveryPending)
        assertFalse(compacting.indeterminate)

        // A dispatch is under way (deliveryPending on the row, deliveryActive on the session).
        val dispatching = rows.getValue("l-dis")
        assertTrue(dispatching.deliveryPending)
        assertFalse(dispatching.waitingForCompaction)
        assertFalse(dispatching.indeterminate, "pending confirmation is not an invitation to retry")

        // Only the truly unknown row reads as indeterminate — the one ↻ is for.
        val unknown = rows.getValue("l-unk")
        assertTrue(unknown.indeterminate)
        assertFalse(unknown.waitingForCompaction)
        assertFalse(unknown.deliveryPending)

        val ordinary = rows.getValue("l-ord")
        assertFalse(ordinary.indeterminate)
        assertFalse(ordinary.waitingForCompaction)
        assertFalse(ordinary.deliveryPending)
        h.close()
    }

    @Test
    fun `the compaction word counts only for an active steering codex session`() = runTest {
        val notCodex = detailSession().copy(
            agentState = AgentState(steeringActive = true, codexCompactionPendingMessageIds = listOf("l-com")),
            metadata = SessionMetadata(path = "/repo/app", host = "box", flavor = "claude"),
        )
        val inactive = codexDetail().copy(
            active = false,
            agentState = AgentState(steeringActive = true, codexCompactionPendingMessageIds = listOf("l-com")),
        )
        for (case in listOf(
            codexDetail(agentState = AgentState(steeringActive = false, codexCompactionPendingMessageIds = listOf("l-com"))),
            inactive,
            notCodex,
        )) {
            val api = QueueApi()
            val h = Harness(this, ScriptedTransport(listOf("ok")), api, chatPrefs = InMemoryChatPrefs())
            h.drive(case)
            h.viewModel.start()
            runCurrent()
            h.window().ingestSseMessages(listOf(queuedServerRow("srv-com", "l-com", deliveryState = "indeterminate")))

            // A stopped session may show its waiting head in the thread instead of the panel.
            runCurrent()
            val waiting = h.viewModel.waiting.value
            val row = (listOfNotNull(waiting.inThread?.row) + waiting.inPanel).single()
            assertFalse(row.waitingForCompaction, "the web gates the field on codex + active + steeringActive")
            assertTrue(row.indeterminate, "without the compaction word it is the unknown one")
            h.close()
        }
    }

    @Test
    fun `a dispatch that stopped being active reads as unknown, not pending`() = runTest {
        // deliveryPending rides the row, but the session is not dispatching
        // anything now: the row's outcome is the user's to resolve again.
        val api = QueueApi()
        val h = Harness(this, ScriptedTransport(listOf("ok")), api, chatPrefs = InMemoryChatPrefs())
        h.drive(codexDetail(thinking = false))
        h.viewModel.start()
        runCurrent()
        h.window().ingestSseMessages(
            listOf(queuedServerRow("srv-dis", "l-dis", deliveryState = "indeterminate", deliveryPending = true)),
        )
        // With the agent idle this head is drawn at the thread tail, not in the side panel.
        val row = checkNotNull(h.viewModel.waiting.first { it.inThread != null }.inThread).row
        assertTrue(row.indeterminate)
        assertFalse(row.deliveryPending, "deliveryActive is the word that makes a dispatch pending")
        h.close()
    }

    // ------------------------------------------------------- the task source --

    @Test
    fun `a prompt a task inserted is the task's row - skip only, never edit, steer, or send now`() = runTest {
        val api = QueueApi()
        val h = Harness(this, ScriptedTransport(listOf("ok")), api, chatPrefs = InMemoryChatPrefs())
        h.drive(codexDetail(agentState = AgentState(steeringActive = true)))
        h.viewModel.start()
        runCurrent()
        h.window().ingestSseMessages(
            listOf(
                queuedServerRow("srv-task", "hapi-task:t1:3"),
                queuedServerRow("srv-user", "l-user"),
            ),
        )

        val rows = h.viewModel.queuedRows.first { it.size == 2 }.associateBy { it.localId }
        val task = rows.getValue("hapi-task:t1:3")
        assertTrue(task.fromTask)
        // The task tracks the row: nothing of the manual set is offered.
        assertFalse(task.canSteer, "the steerable session offers ⚡ to the user's row only")
        assertFalse(task.canDeliverNow)
        assertFalse(task.canBeParked, "a task row is never parked, so a stop never resends it")
        assertFalse(task.parked)
        // The user's row in the same steerable, dispatching session: ⚡ is
        // offered (↑ is not — something is being dispatched).
        val user = rows.getValue("l-user")
        assertFalse(user.fromTask)
        assertTrue(user.canSteer)
        assertFalse(user.canDeliverNow, "while a turn dispatches, nothing is sent by hand")

        // The ViewModel refuses even a direct ask (UI and VM both intercept).
        h.viewModel.steerQueuedMessage("srv-task")
        h.viewModel.deliverQueuedMessageNow("srv-task")
        h.viewModel.editQueuedMessage("srv-task")
        runCurrent()
        assertTrue(api.steerCalls.isEmpty(), "a task's row is never steered")
        assertTrue(api.deliverNowCalls.isEmpty(), "a task's row is never sent by hand")
        assertTrue(api.cancelCalls.isEmpty(), "a task's row is not edited into the composer")
        h.close()
    }

    // ------------------------------------------------------ the steer receipt --

    @Test
    fun `a steered receipt holds the row and settles it by the read-back - invoked`() = runTest {
        val api = QueueApi()
        val h = Harness(this, ScriptedTransport(listOf("ok")), api, chatPrefs = InMemoryChatPrefs())
        h.drive(codexDetail(agentState = AgentState(steeringActive = true)))
        h.viewModel.start()
        runCurrent()
        h.window().ingestSseMessages(listOf(queuedServerRow("srv-1", "l-1")))
        h.viewModel.queuedRows.first { it.isNotEmpty() }

        api.steerAnswer = SteerQueuedMessageResponse(status = "steered", localId = "l-1")
        api.queuedStateAnswer = { _ ->
            QueuedStateResponse(
                queuedLocalIds = emptyList(),
                invokedLocalMessages = listOf(InvokedLocalMessage("l-1", invokedAt = 950)),
            )
        }
        h.viewModel.steerQueuedMessage("srv-1")

        val row = h.window().state.first { s -> s.messages.any { it.localId == "l-1" && it.invokedAtOrNull == 950L } }
            .messages.single { it.localId == "l-1" }
        assertEquals(MessageStatus.Sent, row.status)
        assertEquals(listOf("srv-1"), api.steerCalls)
        assertEquals(listOf(listOf("l-1")), api.queuedStateAsks, "the receipt is followed by one single-row read-back")
        h.close()
    }

    @Test
    fun `the read-back keeps the hold when the dispatch is still under way`() = runTest {
        val api = QueueApi()
        val h = Harness(this, ScriptedTransport(listOf("ok")), api, chatPrefs = InMemoryChatPrefs())
        h.drive(codexDetail(agentState = AgentState(steeringActive = true)))
        h.viewModel.start()
        runCurrent()
        h.window().ingestSseMessages(listOf(queuedServerRow("srv-1", "l-1")))
        h.viewModel.queuedRows.first { it.isNotEmpty() }

        api.steerAnswer = SteerQueuedMessageResponse(status = "steered", localId = "l-1")
        api.queuedStateAnswer = { _ ->
            QueuedStateResponse(
                queuedLocalIds = emptyList(),
                invokedLocalMessages = emptyList(),
                indeterminateLocalIds = listOf("l-1"),
                dispatchingLocalIds = listOf("l-1"),
            )
        }
        h.viewModel.steerQueuedMessage("srv-1")

        val row = h.window().state
            .first { s -> s.messages.any { it.localId == "l-1" && it.status == MessageStatus.Indeterminate } }
            .messages.single { it.localId == "l-1" }
        assertEquals(true, row.wire.deliveryPending, "still dispatching: the row waits for confirmation, not a retry")
        h.close()
    }

    @Test
    fun `the read-back can also requeue the row or leave it unknown`() = runTest {
        // Requeued: the hub says it simply sits in the queue again.
        steerAndReadBack(
            verdict = { QueuedStateResponse(queuedLocalIds = listOf("l-1"), invokedLocalMessages = emptyList()) },
        ) { row ->
            assertEquals(MessageStatus.Queued, row?.status)
            assertNull(row?.wire?.deliveryPending)
        }
        // Unknown: neither queued nor dispatched nor invoked — the user's to resolve.
        steerAndReadBack(
            verdict = { QueuedStateResponse(queuedLocalIds = emptyList(), invokedLocalMessages = emptyList(), indeterminateLocalIds = listOf("l-1")) },
        ) { row ->
            assertEquals(MessageStatus.Indeterminate, row?.status)
            assertNull(row?.wire?.deliveryPending)
        }
        // Gone: the hub knows no row of it — the reconcile verdict drops it.
        steerAndReadBack(
            verdict = { QueuedStateResponse(queuedLocalIds = emptyList(), invokedLocalMessages = emptyList()) },
        ) { row ->
            assertNull(row)
        }
    }

    /**
     * One steer-and-read-back inside the caller's [runTest] (never a nested
     * one): the steer and its read-back run on the test scheduler, so they
     * are advanced to their end before the row is read — a synchronous peek
     * at the api's call log could race the coroutine that has not run yet.
     */
    private suspend fun kotlinx.coroutines.test.TestScope.steerAndReadBack(
        verdict: (List<String>) -> QueuedStateResponse,
        check: (WindowMessage?) -> Unit,
    ) {
        val api = QueueApi()
        val h = Harness(this, ScriptedTransport(listOf("ok")), api, chatPrefs = InMemoryChatPrefs())
        h.drive(codexDetail(agentState = AgentState(steeringActive = true)))
        h.viewModel.start()
        runCurrent()
        h.window().ingestSseMessages(listOf(queuedServerRow("srv-1", "l-1")))
        h.viewModel.queuedRows.first { it.isNotEmpty() }
        api.steerAnswer = SteerQueuedMessageResponse(status = "steered", localId = "l-1")
        api.queuedStateAnswer = verdict
        h.viewModel.steerQueuedMessage("srv-1")
        // The steer, the hold, and the read-back all run on this scheduler.
        runCurrent()
        assertEquals(listOf(listOf("l-1")), api.queuedStateAsks, "the read-back asked for this one row")
        val row = h.window().state.value.messages.singleOrNull { it.localId == "l-1" }
        check(row)
        h.close()
    }

    @Test
    fun `an unavailable read-back keeps the hold`() = runTest {
        val api = QueueApi()
        val h = Harness(this, ScriptedTransport(listOf("ok")), api, chatPrefs = InMemoryChatPrefs())
        h.drive(codexDetail(agentState = AgentState(steeringActive = true)))
        h.viewModel.start()
        runCurrent()
        h.window().ingestSseMessages(listOf(queuedServerRow("srv-1", "l-1")))
        h.viewModel.queuedRows.first { it.isNotEmpty() }

        api.steerAnswer = SteerQueuedMessageResponse(status = "steered", localId = "l-1")
        api.queuedStateAnswer = { _ -> throw RuntimeException("the line is down") }
        h.viewModel.steerQueuedMessage("srv-1")
        runCurrent()

        val row = h.window().state.value.messages.single { it.localId == "l-1" }
        assertEquals(MessageStatus.Indeterminate, row.status)
        assertEquals(true, row.wire.deliveryPending, "the hold stands until SSE or the reconnect settles the row")
        h.close()
    }

    @Test
    fun `an SSE word that beats the read-back wins`() = runTest {
        val api = QueueApi()
        val h = Harness(this, ScriptedTransport(listOf("ok")), api, chatPrefs = InMemoryChatPrefs())
        h.drive(codexDetail(agentState = AgentState(steeringActive = true)))
        h.viewModel.start()
        runCurrent()
        val window = h.window()
        window.ingestSseMessages(listOf(queuedServerRow("srv-1", "l-1")))
        h.viewModel.queuedRows.first { it.isNotEmpty() }

        val gate = CompletableDeferred<Unit>()
        api.queuedStateGate = gate
        api.steerAnswer = SteerQueuedMessageResponse(status = "steered", localId = "l-1")
        api.queuedStateAnswer = { _ ->
            // A stale nonterminal answer: unknown. The consume that landed
            // while it was out must not be overwritten.
            QueuedStateResponse(queuedLocalIds = emptyList(), invokedLocalMessages = emptyList(), indeterminateLocalIds = listOf("l-1"))
        }
        h.viewModel.steerQueuedMessage("srv-1")
        // Hold the read-back on its gate before sending the newer SSE event.
        runCurrent()
        assertEquals(listOf(listOf("l-1")), api.queuedStateAsks)
        assertEquals(MessageStatus.Indeterminate, window.state.value.messages.single { it.localId == "l-1" }.status)
        window.markConsumed(listOf("l-1"), invokedAt = 700)
        gate.complete(Unit)
        runCurrent()

        val row = window.state.value.messages.single { it.localId == "l-1" }
        assertEquals(700L, row.invokedAtOrNull, "the newer SSE word is the truth, not the stale read-back")
        assertEquals(MessageStatus.Sent, row.status)
        h.close()
    }

    // -------------------------------------------------------- the send timing --

    private fun sendHarness(
        test: kotlinx.coroutines.test.TestScope,
        api: QueueApi,
        detail: app.hapi.protocol.wire.Session,
    ): Harness {
        val counter = AtomicInteger(0)
        val h = Harness(
            test,
            ScriptedTransport(listOf("ok")),
            api,
            chatPrefs = InMemoryChatPrefs(),
            localIdGenerator = { "local-${counter.incrementAndGet()}" },
        )
        h.drive(detail)
        return h
    }

    @Test
    fun `queued is decided from the busy word at the request, not at the answer`() = runTest {
        val api = QueueApi()
        val h = sendHarness(this, api, codexDetail(thinking = false))
        h.viewModel.start()

        val gate = CompletableDeferred<Unit>()
        api.sendGate = gate
        h.viewModel.setComposerText("hello")
        h.viewModel.sendMessage()
        runCurrent()
        api.firstSendEntered.await()
        // The hub flips the session to thinking the moment this very message
        // is queued on it — its own grace, not a turn that was already running.
        h.sessionStore.updateDetailLocal(SESSION_ID) { it.copy(thinking = true) }
        runCurrent()
        gate.complete(Unit)
        advanceUntilIdle()

        // Wait for the verdict, not the row: an optimistic row exists as
        // Sending long before the answer stamps it sent or queued.
        val row = h.window().state
            .first { s -> s.messages.any { it.localId == "local-1" && it.status != MessageStatus.Sending } }
            .messages.single { it.localId == "local-1" }
        assertEquals(MessageStatus.Sent, row.status, "busy at the answer alone proves nothing - the web's own note")
        h.close()
    }

    @Test
    fun `busy when the request left, and no idle word since - that one is queued`() = runTest {
        val api = QueueApi()
        val h = sendHarness(this, api, codexDetail(thinking = true))
        h.viewModel.start()

        val gate = CompletableDeferred<Unit>()
        api.sendGate = gate
        h.viewModel.setComposerText("behind the turn")
        h.viewModel.sendMessage()
        runCurrent()
        gate.complete(Unit)
        advanceUntilIdle()

        // Wait for the verdict, not the row: an optimistic row exists as
        // Sending long before the answer stamps it sent or queued.
        val row = h.window().state
            .first { s -> s.messages.any { it.localId == "local-1" && it.status != MessageStatus.Sending } }
            .messages.single { it.localId == "local-1" }
        assertEquals(MessageStatus.Queued, row.status, "it waits for the turn that was already running")
        h.close()
    }

    @Test
    fun `a message typed behind another is judged by the busy word when its own request leaves`() = runTest {
        val api = QueueApi()
        val h = sendHarness(this, api, codexDetail(thinking = false))
        h.viewModel.start()

        val gate = CompletableDeferred<Unit>()
        api.sendGate = gate
        h.viewModel.setComposerText("first while idle")
        h.viewModel.sendMessage()
        runCurrent() // the first request is out and gated
        api.firstSendEntered.await()
        runCurrent()

        // Typed behind it while the session is still idle: its own request
        // has not left yet — the wire is busy with the first.
        h.viewModel.setComposerText("second behind it")
        h.viewModel.sendMessage()
        runCurrent()

        // The first one's answer started a turn before the second's request
        // left: judged at the leave, the second is queued — not at the
        // enqueue, where the session still looked idle.
        h.sessionStore.updateDetailLocal(SESSION_ID) { it.copy(thinking = true) }
        runCurrent()
        gate.complete(Unit)
        advanceUntilIdle()

        val rows = h.window().state
            .first { s -> s.messages.count { it.localId in listOf("local-1", "local-2") && it.status != MessageStatus.Sending } >= 2 }
            .messages
        assertEquals(MessageStatus.Sent, rows.single { it.localId == "local-1" }.status, "the first left while idle: sent")
        assertEquals(MessageStatus.Queued, rows.single { it.localId == "local-2" }.status, "the second left behind a running turn: queued")
        h.close()
    }

    @Test
    fun `an idle word between the request and the answer makes it sent`() = runTest {
        val api = QueueApi()
        val h = sendHarness(this, api, codexDetail(thinking = true))
        h.viewModel.start()
        runCurrent()
        h.viewModel.uiState.first { it.header.thinking }
        runCurrent()

        val gate = CompletableDeferred<Unit>()
        api.sendGate = gate
        h.viewModel.setComposerText("after the idle")
        h.viewModel.sendMessage()
        runCurrent()
        api.firstSendEntered.await()
        // The agent was seen idle since the request left: the epoch moved.
        h.sessionStore.updateDetailLocal(SESSION_ID) { it.copy(thinking = false) }
        runCurrent()
        h.sessionStore.updateDetailLocal(SESSION_ID) { it.copy(thinking = true) }
        runCurrent()
        gate.complete(Unit)
        advanceUntilIdle()

        // Wait for the verdict, not the row: an optimistic row exists as
        // Sending long before the answer stamps it sent or queued.
        val row = h.window().state
            .first { s -> s.messages.any { it.localId == "local-1" && it.status != MessageStatus.Sending } }
            .messages.single { it.localId == "local-1" }
        assertEquals(MessageStatus.Sent, row.status, "busy again is not never-idle: the epoch decides")
        h.close()
    }

    // --------------------------------------------------------- the EN badge --

    @Test
    fun `the badge shows the effective state and where it came from`() = runTest {
        val api = QueueApi()
        val h = Harness(this, ScriptedTransport(listOf("ok")), api, chatPrefs = InMemoryChatPrefs())

        // A hub with no provider: only a session already on is visible (so it can be turned off).
        h.drive(codexDetail(translateInput = true))
        h.viewModel.start()
        runCurrent()
        val explicit = h.viewModel.inputTranslationBadge.first { it.visible }
        assertTrue(explicit.visible)
        assertTrue(explicit.enabled)
        assertFalse(explicit.fromDefault, "an explicit per-session choice wins")
        h.close()

        // A hub with a provider, a session without a choice: the hub default.
        api.featuresAnswer = FeaturesResponse(inputTranslation = InputTranslationFeature(available = true))
        api.publicHubSettings = HubSettingsResponse(translateInputByDefault = true)
        val h2 = Harness(this, ScriptedTransport(listOf("ok")), api, chatPrefs = InMemoryChatPrefs())
        h2.drive(codexDetail(translateInput = null))
        h2.viewModel.start()
        runCurrent()
        val fromDefault = h2.viewModel.inputTranslationBadge.first { it.visible }
        assertTrue(fromDefault.visible)
        assertTrue(fromDefault.enabled)
        assertTrue(fromDefault.fromDefault, "the hub's default, not a per-session choice")
        h2.close()
    }

    // ------------------------------------------------- the tool-card setting --

    @Test
    fun `the tool-card display mode reaches the grouping - compact leaves ordinary tools standalone`() = runTest {
        val reads = listOf(
            toolUseRow("msg-a", 1, 1_000, "toolu-a", "Read", "/repo/a.ts"),
            toolUseRow("msg-b", 2, 2_000, "toolu-b", "Read", "/repo/b.ts"),
        )

        // Web default `grouped`: the two reads share one group card.
        val grouped = toolBlocks(reads, ToolCardDisplayMode.GROUPED)
        assertEquals(1, grouped.size)
        assertTrue(grouped.single() is app.hapi.protocol.chat.ToolGroupBlock)

        // `compact`/`detailed`: `classified` grouping — the reads stand alone.
        val classified = toolBlocks(reads, ToolCardDisplayMode.COMPACT)
        assertEquals(2, classified.size)
        assertTrue(classified.all { it is app.hapi.protocol.chat.ToolCallBlock })
        assertEquals(listOf("toolu-a", "toolu-b"), classified.map { it.stableId })
    }

    private suspend fun kotlinx.coroutines.test.TestScope.toolBlocks(
        reads: List<DecryptedMessage>,
        mode: ToolCardDisplayMode,
    ): List<app.hapi.protocol.chat.VisibleChatBlock> {
        val api = QueueApi()
        val h = Harness(
            this,
            ScriptedTransport(listOf("ok")),
            api,
            chatPrefs = InMemoryChatPrefs(ChatSettings(toolCardDisplayMode = mode)),
        )
        h.drive(detailSession())
        h.viewModel.start()
        runCurrent()
        // Ingest as the SSE path does — the wire rows projected to window rows.
        h.window().ingestSseMessages(reads.map { it.asWindowMessage() })
        val blocks = h.viewModel.uiState
            .first { it.blocks.count { b -> b is app.hapi.protocol.chat.ToolCallBlock || b is app.hapi.protocol.chat.ToolGroupBlock } > 0 }
            .blocks
        h.close()
        return blocks
    }

    /** One Claude assistant output row carrying a single `tool_use`. */
    private fun toolUseRow(
        id: String,
        seq: Long,
        at: Long,
        toolId: String,
        toolName: String,
        filePath: String,
    ): DecryptedMessage = DecryptedMessage(
        id = id,
        seq = seq,
        createdAt = at,
        invokedAt = OptionalField.Present(at),
        content = buildJsonObject {
            put("role", "agent")
            put("content", buildJsonObject {
                put("type", "output")
                put("data", buildJsonObject {
                    put("type", "assistant")
                    put("message", buildJsonObject {
                        put("role", "assistant")
                        put("content", buildJsonArray {
                            add(
                                buildJsonObject {
                                    put("type", "tool_use")
                                    put("id", toolId)
                                    put("name", toolName)
                                    put("input", buildJsonObject { put("file_path", filePath) })
                                },
                            )
                        })
                    })
                })
            })
        },
    )
}
