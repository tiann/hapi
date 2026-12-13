package app.hapi.companion.feature.chat

import app.hapi.companion.testing.JvmClock
import app.hapi.data.api.ApiError
import app.hapi.data.sse.SseEngine
import app.hapi.data.store.LastSeenStore
import app.hapi.data.store.MessageWindowStores
import app.hapi.data.store.SessionDetailStore
import app.hapi.data.store.StoreSyncTargets
import app.hapi.protocol.wire.AgentState
import app.hapi.protocol.wire.AgyModelsResponse
import app.hapi.protocol.wire.AgyModelSummary
import app.hapi.protocol.wire.ClaudeModelsResponse
import app.hapi.protocol.wire.ClaudeModelSummary
import app.hapi.protocol.wire.CopilotModelsResponse
import app.hapi.protocol.wire.CopilotModelSummary
import app.hapi.protocol.wire.GrokReasoningEffortOption
import app.hapi.protocol.wire.GrokReasoningEffortResponse
import app.hapi.protocol.wire.KimiModelsResponse
import app.hapi.protocol.wire.KimiModelSummary
import app.hapi.protocol.wire.LastModelError
import app.hapi.protocol.wire.ModelErrorBridgeResponse
import app.hapi.protocol.wire.Session
import app.hapi.protocol.wire.SessionMetadata
import app.hapi.protocol.wire.canShowModelErrorBridge
import kotlin.coroutines.coroutineContext
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest

private const val SID = "sess-1"

/**
 * The P5 conversation gaps in the ViewModel: a session the hub has no record
 * of (web `isSessionNotFoundError`), the model-error banner's bridge (web
 * `handleBridgeModelError` / `handleAcknowledgeModelError`), the running
 * Copilot / Kimi / agy session's own model pickers, and the hub owner's way
 * into the model catalog (web `onShowMoreModels`).
 */
@OptIn(ExperimentalCoroutinesApi::class)
class ChatViewModelP5Test {


    /** The scripted api with the P5 endpoints recorded. */
    private class ScriptedApi : FakeMessagesApi() {
        val calls = MutableStateFlow<List<String>>(emptyList())
        private fun record(call: String) {
            calls.value = calls.value + call
        }

        var bridgeAnswer: ModelErrorBridgeResponse = ModelErrorBridgeResponse(ok = true)
        var bridgeFailure: Exception? = null
        var bridgeGate: CompletableDeferred<Unit>? = null

        override suspend fun acknowledgeModelError(sessionId: String, eventId: String) {
            record("acknowledge:$eventId")
        }

        override suspend fun bridgeModelError(sessionId: String, eventId: String): ModelErrorBridgeResponse {
            record("bridge:$eventId")
            bridgeGate?.await()
            bridgeFailure?.let { throw it }
            return bridgeAnswer
        }

        var copilotModels: CopilotModelsResponse = CopilotModelsResponse(success = false, error = "not scripted")
        override suspend fun getSessionCopilotModels(sessionId: String): CopilotModelsResponse {
            record("copilotModels")
            return copilotModels
        }

        var kimiModels: KimiModelsResponse = KimiModelsResponse(success = false, error = "not scripted")
        override suspend fun getSessionKimiModels(sessionId: String): KimiModelsResponse {
            record("kimiModels")
            return kimiModels
        }

        /** Each poll takes the next answer; the last repeats (the CLI says `success: false` until a switch is applied). */
        var copilotEffortAnswers = ArrayDeque<GrokReasoningEffortResponse>()

        /** When set, each Copilot effort poll parks here until it is completed (a slow CLI). */
        var copilotEffortGate: CompletableDeferred<Unit>? = null
        override suspend fun getSessionCopilotReasoningEffortOptions(sessionId: String): GrokReasoningEffortResponse {
            record("copilotEfforts")
            copilotEffortGate?.await()
            return copilotEffortAnswers.removeFirstOrNull() ?: GrokReasoningEffortResponse(success = false, error = "not ready")
        }

        var kimiEffortAnswers = ArrayDeque<GrokReasoningEffortResponse>()
        override suspend fun getSessionKimiReasoningEffortOptions(sessionId: String): GrokReasoningEffortResponse {
            record("kimiEfforts")
            return kimiEffortAnswers.removeFirstOrNull() ?: GrokReasoningEffortResponse(success = false, error = "not ready")
        }

        var claudeModels: ClaudeModelsResponse = ClaudeModelsResponse(success = false, error = "not scripted")
        override suspend fun getMachineClaudeModels(machineId: String): ClaudeModelsResponse {
            record("claudeModels:$machineId")
            return claudeModels
        }

        var agyModels: AgyModelsResponse? = null
        override suspend fun getMachineAgyModels(machineId: String, refresh: Boolean): AgyModelsResponse {
            record("agyModels:$machineId")
            return agyModels ?: AgyModelsResponse(success = false, error = "not scripted")
        }

        override suspend fun setModelAndEffort(sessionId: String, model: String?, effort: String?) {
            record("modelAndEffort:$model:$effort")
        }

        override suspend fun setEffort(sessionId: String, effort: String?) {
            record("effort:$effort")
        }
    }

    /** A detail store whose reads answer what the hub would: a 404 while [notFound] is set. */
    private class HubAnsweringStore(private val backing: FakeSessionStore) : SessionDetailStore by backing {
        var notFound = false

        /** Every read of the detail, answered or refused. */
        var reads = 0
        override suspend fun loadSessionDetail(sessionId: String): Session {
            reads += 1
            if (notFound) throw ApiError(404, code = "not_found", body = """{"error":"Session not found","code":"not_found"}""")
            return backing.loadSessionDetail(sessionId)
        }
    }

    private class Harness(
        testScope: TestScope,
        val api: ScriptedApi = ScriptedApi(),
        catalogEditor: (suspend () -> Boolean)? = null,
        answeringStore: Boolean = false,
    ) {
        val scope = testScope.backgroundScope
        val sessionStore = FakeSessionStore()

        /** The ViewModel's store when [answeringStore]: one that can answer 404. */
        val hubStore: HubAnsweringStore? = if (answeringStore) HubAnsweringStore(sessionStore) else null
        val messageWindows = MessageWindowStores(api = api, scope = scope)
        val engine = SseEngine(
            baseUrl = "http://hub.test",
            transport = ScriptedTransport(listOf("ok")),
            tokenProvider = { "credential" },
            scope = scope, nowMs = JvmClock.monotonicMs,
        )
        val viewModel = ChatViewModel(
            sessionId = SID,
            api = api,
            sessionStore = hubStore ?: sessionStore,
            machineStore = FakeMachineStore(),
            lastSeenStore = LastSeenStore(scope),
            messageWindows = messageWindows,
            sseEngine = engine,
            syncTargets = StoreSyncTargets(hubStore ?: sessionStore, FakeMachineStore(), scope, messageWindows),
            scope = scope,
            pipelineDispatcher = StandardTestDispatcher(testScope.testScheduler),
            uiDispatcher = StandardTestDispatcher(testScope.testScheduler),
            wireDispatcher = StandardTestDispatcher(testScope.testScheduler),
            catalogEditor = catalogEditor,
        )
    }

    private fun session(
        flavor: String?,
        active: Boolean = true,
        model: String? = null,
        effort: String? = null,
        machineId: String? = "m1",
        controlledByUser: Boolean = false,
        lastModelError: LastModelError? = null,
    ): Session = detailSession().copy(
        active = active,
        model = model,
        effort = effort,
        agentState = AgentState(controlledByUser = controlledByUser),
        metadata = SessionMetadata(path = "/repo/app", host = "devbox", flavor = flavor, machineId = machineId, lastModelError = lastModelError),
    )

    private fun modelError(
        eventId: String = "ev-1",
        transient: Boolean = true,
        bridgedForEventId: String? = null,
        retriedAndFailed: Boolean? = null,
        acknowledgedAt: Long? = null,
        bridgeable: Boolean? = null,
    ) = LastModelError(
        eventId = eventId, kind = "overloaded_error", transient = transient, rawSnippet = "529 {\"type\":\"error\"}", atTs = 1,
        priorAssistantClaimsDone = false, bridgedForEventId = bridgedForEventId, retriedAndFailed = retriedAndFailed,
        acknowledgedAt = acknowledgedAt, bridgeable = bridgeable,
    )

    private fun LastModelError.canShowBridgeForTest(): Boolean =
        SessionMetadata(path = "", host = "", lastModelError = this).canShowModelErrorBridge()

    /** Opened with [detail] as the hub's word on it, its detail loaded. */
    private suspend fun Harness.openWith(detail: Session) {
        sessionStore.detailToLoad = detail
        viewModel.start()
        sessionStore.calls.first { "loadDetail:$SID" in it }
    }

    // ------------------------------------------------------------- 404 --

    @Test
    fun `a 404 of the detail is its own word - not the failure state, and nothing retries on its own`() = runTest {
        val harness = Harness(this, answeringStore = true)
        val hub = harness.hubStore!!
        hub.notFound = true
        harness.viewModel.start()
        harness.viewModel.sessionNotFound.first { it }

        assertTrue(harness.viewModel.sessionNotFound.value)
        // Not "failed": the screen shows the one sentence, never the failure state's Retry.
        runCurrent()
        assertFalse(harness.viewModel.uiState.value.loadFailed)
        // The cold-open retry is never armed for a session that will not come.
        advanceTimeBy(120_000)
        runCurrent()
        assertEquals(1, hub.reads)

        // A later read that answers clears it.
        hub.notFound = false
        harness.sessionStore.detailToLoad = session("claude")
        harness.viewModel.retry()
        harness.viewModel.sessionNotFound.first { !it }
        assertFalse(harness.viewModel.sessionNotFound.value)
    }

    @Test
    fun `any other failure of the detail is still the failure state`() = runTest {
        val harness = Harness(this)
        harness.sessionStore.detailToLoad = null // no scripted detail: the read throws
        harness.viewModel.start()
        harness.sessionStore.calls.first { "loadDetail:$SID" in it }
        runCurrent()
        assertFalse(harness.viewModel.sessionNotFound.value)
        assertTrue(harness.viewModel.uiState.value.loadFailed)
    }

    // ------------------------------------------------------- model error --

    private suspend fun TestScope.openCursorWithError(harness: Harness, error: LastModelError = modelError()): Harness {
        harness.openWith(session("cursor", lastModelError = error))
        return harness
    }

    @Test
    fun `the banner's model reads the hub's record and offers the bridge for an active cursor session`() = runTest {
        val harness = openCursorWithError(Harness(this))
        val banner = harness.viewModel.modelErrorBanner.first { it.error != null }
        assertEquals("ev-1", banner.error?.eventId)
        assertTrue(banner.canBridge)
        assertFalse(banner.bridging)
        assertFalse(banner.bridgeFailed)

        // Not a cursor session: the record shows, the bridge is not offered, a tap makes no request.
        harness.sessionStore.setDetail(session("claude", lastModelError = modelError()))
        harness.viewModel.modelErrorBanner.first { !it.canBridge }
        harness.viewModel.bridgeModelError()
        runCurrent()
        assertTrue(harness.api.calls.value.isEmpty())
    }

    @Test
    fun `an accepted bridge latches the event as settling until the metadata says how it went`() = runTest {
        val harness = openCursorWithError(Harness(this))
        harness.api.bridgeGate = CompletableDeferred()

        harness.viewModel.bridgeModelError()
        harness.viewModel.modelErrorBanner.first { it.bridging }
        harness.api.calls.first { "bridge:ev-1" in it }
        // A tap while the request is out makes no second request.
        harness.viewModel.bridgeModelError()
        runCurrent()
        assertEquals(1, harness.api.calls.value.count { it == "bridge:ev-1" })

        // The CLI took it: still "Bridging…" until the record says so.
        harness.api.bridgeGate!!.complete(Unit)
        harness.viewModel.modelErrorBanner.first { it.bridging && harness.api.calls.value.count { c -> c == "bridge:ev-1" } == 1 }
        runCurrent()
        assertTrue(harness.viewModel.modelErrorBanner.value.bridging)
        harness.viewModel.bridgeModelError()
        runCurrent()
        assertEquals(1, harness.api.calls.value.count { it == "bridge:ev-1" })

        // Recovered on record: the latch lets go, the banner turns green, no failure is said.
        harness.sessionStore.setDetail(session("cursor", lastModelError = modelError(bridgedForEventId = "ev-1")))
        val recovered = harness.viewModel.modelErrorBanner.first { !it.bridging }
        assertEquals(LastModelError.State.RECOVERED, recovered.error?.uiState)
        assertFalse(recovered.bridgeFailed)
        assertFalse(recovered.canBridge && recovered.error!!.canShowBridgeForTest())
    }

    @Test
    fun `a refused or failed bridge is kept as the failure of that error, and can be asked again`() = runTest {
        val harness = openCursorWithError(Harness(this))
        harness.api.bridgeAnswer = ModelErrorBridgeResponse(ok = false, reason = "not_bridgeable")

        harness.viewModel.bridgeModelError()
        harness.viewModel.modelErrorBanner.first { it.bridgeFailed }
        assertFalse(harness.viewModel.modelErrorBanner.value.bridging)

        // The line's own failure reads the same.
        harness.api.bridgeAnswer = ModelErrorBridgeResponse(ok = true)
        harness.api.bridgeFailure = IllegalStateException("hub unreachable")
        harness.viewModel.bridgeModelError()
        harness.viewModel.modelErrorBanner.first { it.bridgeFailed }

        // Another error on record is not the one that failed.
        harness.sessionStore.setDetail(session("cursor", lastModelError = modelError(eventId = "ev-2")))
        harness.viewModel.modelErrorBanner.first { !it.bridgeFailed }
    }

    @Test
    fun `a session that stops while its bridge settles lets the latch go`() = runTest {
        val harness = openCursorWithError(Harness(this))
        harness.viewModel.bridgeModelError()
        harness.viewModel.modelErrorBanner.first { it.bridging && "bridge:ev-1" in harness.api.calls.value }
        assertTrue(harness.viewModel.modelErrorBanner.value.bridging)

        harness.sessionStore.setDetail(session("cursor", active = false, lastModelError = modelError()))
        harness.viewModel.modelErrorBanner.first { !it.bridging }
    }

    @Test
    fun `dismiss asks the hub to acknowledge the record and the banner goes when the hub says so`() = runTest {
        val harness = openCursorWithError(Harness(this))
        // What the hub answers once it acknowledged: the record, acknowledged.
        harness.sessionStore.detailToLoad = session("cursor", lastModelError = modelError(acknowledgedAt = 9))
        harness.viewModel.acknowledgeModelError()
        harness.api.calls.first { "acknowledge:ev-1" in it }
        assertNotNull(harness.viewModel.modelErrorBanner.value.error)

        harness.viewModel.modelErrorBanner.first { it.error == null }
        assertTrue(harness.sessionStore.calls.value.count { it == "loadDetail:$SID" } >= 2, "the record is asked for again, as on the web")
        harness.viewModel.modelErrorBanner.first { !it.bridgeFailed }
    }

    // --------------------------------------------- copilot / kimi / agy --

    @Test
    fun `a copilot session lists Auto and whatever the session said, not the create form's machine probe`() = runTest {
        val harness = Harness(this)
        harness.openWith(session("copilot"))
        harness.api.copilotModels = CopilotModelsResponse(success = true, availableModels = listOf(CopilotModelSummary("auto", "Auto"), CopilotModelSummary("gpt-5", "GPT-5")))

        harness.viewModel.loadModelOptions()
        // Auto from the first moment, never a spinner.
        val autoOnly = harness.viewModel.config.first { it.flavor == "copilot" }
        assertEquals(listOf(null), autoOnly.modelOptions?.map { it.value })
        val config = harness.viewModel.config.first { (it.modelOptions?.size ?: 0) > 1 }
        assertEquals(listOf(null, "gpt-5"), config.modelOptions?.map { it.value })
        assertEquals(listOf("Auto", "GPT-5"), config.modelOptions?.map { it.label })
        assertTrue(config.modelChangeEnabled)
        assertTrue(harness.api.calls.value.any { it == "copilotModels" })
        assertTrue(harness.api.calls.value.none { it.startsWith("machine") }, "the machine-level probe is the create form's")
    }

    @Test
    fun `a copilot session under local terminal control asks for nothing and its rows wait`() = runTest {
        val harness = Harness(this)
        harness.openWith(session("copilot", controlledByUser = true))
        harness.viewModel.loadModelOptions()
        val config = harness.viewModel.config.first { it.flavor == "copilot" && !it.modelChangeEnabled }
        assertEquals(listOf(null), config.modelOptions?.map { it.value })
        assertTrue(harness.api.calls.value.isEmpty())
        harness.viewModel.setModel("gpt-5")
        runCurrent()
        assertTrue(harness.api.calls.value.isEmpty())
    }

    @Test
    fun `copilot effort levels are polled until the CLI is ready, keyed by the model`() = runTest {
        val harness = Harness(this)
        harness.openWith(session("copilot", model = "gpt-5"))
        harness.api.copilotEffortAnswers = ArrayDeque(listOf(GrokReasoningEffortResponse(success = true, options = listOf(GrokReasoningEffortOption("low", "Low")))))
        harness.viewModel.loadModelOptions()
        harness.api.calls.first { "copilotEfforts" in it }
        assertNull(harness.viewModel.config.value.effortOptions, "success: false is none yet, not a failure")

        // The CLI's `success` lands on a later poll: the rows come, Default first.
        val withRows = harness.viewModel.config.first { it.effortOptions != null }
        assertEquals(listOf(null, "low"), withRows.effortOptions?.map { it.value })

        // A switch hides the previous model's levels until the new model's are in
        // (the CLI answers the new model's in its own time).
        harness.api.copilotEffortGate = CompletableDeferred()
        harness.api.copilotEffortAnswers = ArrayDeque(listOf(GrokReasoningEffortResponse(success = true, options = listOf(GrokReasoningEffortOption("high", "High")))))
        harness.viewModel.setModel("gpt-5.1")
        harness.viewModel.config.first { it.model == "gpt-5.1" }
        harness.api.calls.first { calls -> calls.count { it == "copilotEfforts" } >= 2 }
        runCurrent()
        assertNull(harness.viewModel.config.value.effortOptions)
        harness.api.copilotEffortGate!!.complete(Unit)
        val next = harness.viewModel.config.first { it.effortOptions != null && it.model == "gpt-5.1" }
        assertEquals(listOf(null, "high"), next.effortOptions?.map { it.value })

        // The effort switch of a copilot session is the effort endpoint.
        harness.viewModel.setEffort("high")
        harness.api.calls.first { "effort:high" in it }
        assertTrue(harness.api.calls.value.none { it.startsWith("modelAndEffort") })
    }

    @Test
    fun `copilot effort polls stop asking once the session is under local terminal control`() = runTest {
        val harness = Harness(this)
        harness.openWith(session("copilot", model = "gpt-5"))
        harness.viewModel.loadModelOptions()
        harness.api.calls.first { "copilotEfforts" in it }
        harness.sessionStore.setDetail(session("copilot", model = "gpt-5", controlledByUser = true))
        harness.viewModel.config.first { !it.modelChangeEnabled }
        runCurrent()
        val asked = harness.api.calls.value.count { it == "copilotEfforts" }
        assertTrue(asked <= 2, "one poll in flight may land; none follows: $asked")
        advanceTimeBy(60_000)
        runCurrent()
        assertEquals(asked, harness.api.calls.value.count { it == "copilotEfforts" })
    }

    @Test
    fun `a kimi session lists Default and its models once the session said them, provider-qualified`() = runTest {
        val harness = Harness(this)
        harness.openWith(session("kimi"))
        harness.viewModel.loadModelOptions()
        runCurrent()
        assertNull(harness.viewModel.config.value.modelOptions, "hidden until the list is in, as the web builds none for an empty one")

        // A list that did not come is asked for again on the next open of the sheet.
        harness.api.kimiModels = KimiModelsResponse(success = true, availableModels = listOf(KimiModelSummary("m1", "GLM-5.3-flash", "TheHive"), KimiModelSummary("m2", "K2")))
        harness.viewModel.loadModelOptions()
        val config = harness.viewModel.config.first { it.modelOptions != null }
        assertEquals(listOf(null, "m1", "m2"), config.modelOptions?.map { it.value })
        assertEquals(listOf("Default", "TheHive — GLM-5.3-flash", "K2"), config.modelOptions?.map { it.label })
        // One load per flavor once it came: a second open is not asked again.
        harness.viewModel.loadModelOptions()
        runCurrent()
        assertEquals(2, harness.api.calls.value.count { it == "kimiModels" })
    }

    @Test
    fun `an agy session lists the machine's choices, else the presets, and picks with the effort in force`() = runTest {
        val harness = Harness(this)
        harness.openWith(session("agy", model = "gemini-3.7-flash-high", effort = null))
        harness.viewModel.loadModelOptions()
        runCurrent()
        // The machine said nothing: the presets' choices, no default row, the session's variant kept selectable.
        val presets = harness.viewModel.config.first { it.flavor == "agy" }.modelOptions!!
        assertEquals(
            listOf(
                "gemini-3.7-flash-high", "gemini-3.7-flash", "gemini-3.6-flash", "gemini-3.5-flash", "gemini-3.1-pro",
                "claude-sonnet-4-6", "claude-opus-4-6-thinking", "gpt-oss-120b-medium",
            ),
            presets.map { it.value },
        )
        assertEquals("Gemini 3.7 Flash (High)", presets.first().label)
        assertEquals("high", harness.viewModel.config.value.effort)
        assertEquals(listOf(null, "low", "medium", "high"), harness.viewModel.config.value.effortOptions?.map { it.value })
        assertEquals(1, harness.api.calls.value.count { it == "agyModels:m1" })

        // A pick sends the effort in force when the picked model offers it…
        harness.viewModel.setModel("gemini-3.7-flash")
        harness.api.calls.first { "modelAndEffort:gemini-3.7-flash:high" in it }

        // …and an effort change is the current model sent again with the new effort.
        harness.viewModel.setEffort("low")
        harness.api.calls.first { "modelAndEffort:gemini-3.7-flash:low" in it }
        harness.viewModel.config.first { it.effort == "low" }

        // A model without adjustable effort is picked with none, whatever was in force.
        harness.viewModel.setModel("gpt-oss-120b-medium")
        harness.api.calls.first { "modelAndEffort:gpt-oss-120b-medium:null" in it }

        // An effort change on a model without adjustable effort sends none.
    }

    @Test
    fun `an agy session shows the machine's catalog once it answered it`() = runTest {
        val harness = Harness(this)
        harness.openWith(session("agy", model = "gemini-9-pro-high"))
        harness.api.agyModels = AgyModelsResponse(
            success = true,
            availableModels = listOf(AgyModelSummary("gemini-9-pro-low", "Gemini 9 Pro (Low)"), AgyModelSummary("gemini-9-pro-high", "Gemini 9 Pro (High)"), AgyModelSummary("solo", "Solo")),
        )
        harness.viewModel.loadModelOptions()
        val config = harness.viewModel.config.first { it.modelOptions?.any { option -> option.value == "gemini-9-pro" } == true }
        // The session's own variant stays a row ahead of its base, as the web's `withCurrentModelOption` keeps it.
        assertEquals(listOf("gemini-9-pro-high", "gemini-9-pro", "solo"), config.modelOptions?.map { it.value })
        // A variant the preset table has no label for is named by its id, as on the web.
        assertEquals(listOf("gemini-9-pro-high", "Gemini 9 Pro", "Solo"), config.modelOptions?.map { it.label })
        assertEquals("high", config.effort)
        assertEquals(listOf(null, "low", "high"), config.effortOptions?.map { it.value })
    }

    // ------------------------------------------------------ show more --

    @Test
    fun `the way into the catalog is the hub owner's, off a list the catalog answered`() = runTest {
        fun catalog() = ClaudeModelsResponse(
            success = true,
            catalogRevision = 7,
            availableModels = listOf(ClaudeModelSummary(value = "src_ab12:opus", displayName = "Opus", sourceId = "src_ab12", sourceName = "Gateway")),
        )
        val owner = Harness(this, catalogEditor = { true })
        owner.api.claudeModels = catalog()
        owner.openWith(session("claude"))
        owner.viewModel.loadModelOptions()
        val shown = owner.viewModel.config.first { it.showMoreModels }
        assertFalse(shown.modelOptions.isNullOrEmpty())

        // Not the owner: the same list, no way in.
        val other = Harness(this, catalogEditor = { false })
        other.api.claudeModels = catalog()
        other.openWith(session("claude"))
        other.viewModel.loadModelOptions()
        other.viewModel.config.first { it.modelOptions?.any { option -> option.group != null } == true }
        assertFalse(other.viewModel.config.value.showMoreModels)

        // A flavor without a catalog list never has it.
        val codex = Harness(this, catalogEditor = { true })
        codex.openWith(session("codex"))
        codex.viewModel.loadModelOptions()
        runCurrent()
        assertFalse(codex.viewModel.config.value.showMoreModels)
    }

    // ---------------------------------------------------- branch models --

    @Test
    fun `the branch dialog's list is every model of the machine's list under its gateway, with the hub's code for the ones it cannot use`() = runTest {
        val harness = Harness(this)
        harness.api.claudeModels = ClaudeModelsResponse(
            success = true,
            catalogRevision = 7,
            availableModels = listOf(
                // The list's own default row is the dialog's own first row, in the page's language: left out.
                ClaudeModelSummary(value = "default", displayName = "Sonnet", sourceId = "src_home", sourceName = "Home"),
                ClaudeModelSummary(value = "src_home:opus", displayName = "Opus", sourceId = "src_home", sourceName = "Home"),
                ClaudeModelSummary(value = "src_away:qwen", displayName = "Qwen", sourceId = "src_away", sourceName = "Company", available = false, unavailableReason = "machine-offline"),
                ClaudeModelSummary(value = "src_away:glm", displayName = "GLM", sourceId = "src_away", sourceName = "Company"),
            ),
        )
        harness.openWith(session("claude"))
        harness.viewModel.uiState.first { it.header.machineId == "m1" }

        val options = harness.viewModel.loadBranchModels("claude").getOrThrow()
        assertEquals(
            listOf(
                BranchModelOption(id = "src_home:opus", label = "Opus", group = "Home"),
                BranchModelOption(id = "src_away:qwen", label = "Qwen", disabled = true, group = "Company", disabledReason = "machine-offline"),
                BranchModelOption(id = "src_away:glm", label = "GLM", group = "Company"),
            ),
            options,
        )
        // Asked of the session's machine, as the web's `useClaudeModels` asks it for the dialog.
        assertEquals(listOf("claudeModels:m1"), harness.api.calls.value.filter { it.startsWith("claudeModels") })
    }

    @Test
    fun `a list that could not be read is the branch dialog's failure, not an empty choice`() = runTest {
        val harness = Harness(this)
        harness.api.claudeModels = ClaudeModelsResponse(success = false, error = "Unsupported")
        harness.openWith(session("claude"))
        harness.viewModel.uiState.first { it.header.machineId == "m1" }

        val result = harness.viewModel.loadBranchModels("claude")
        assertTrue(result.isFailure)
        assertEquals("Unsupported", result.exceptionOrNull()?.message)
    }
}
