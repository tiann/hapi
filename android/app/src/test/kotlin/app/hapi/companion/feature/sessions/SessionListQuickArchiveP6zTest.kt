package app.hapi.companion.feature.sessions

import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.material3.Surface
import androidx.compose.ui.Modifier
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import app.hapi.companion.ui.theme.HapiTheme
import app.hapi.data.sse.ConnectionState
import app.hapi.data.sse.SseSubscriptionKey
import app.hapi.data.store.BotApi
import app.hapi.data.store.BotStore
import app.hapi.data.store.LastSeenStore
import app.hapi.data.store.MachineListStore
import app.hapi.data.store.SessionListStore
import app.hapi.protocol.wire.BotDeletedResponse
import app.hapi.protocol.wire.BotItemCommentRequest
import app.hapi.protocol.wire.BotItemEventsResponse
import app.hapi.protocol.wire.BotItemListResponse
import app.hapi.protocol.wire.BotListResponse
import app.hapi.protocol.wire.BotResponse
import app.hapi.protocol.wire.BotSummary
import app.hapi.protocol.wire.BotWorkersResponse
import app.hapi.protocol.wire.CreateBotItemRequest
import app.hapi.protocol.wire.CreateBotRequest
import app.hapi.protocol.wire.Machine
import app.hapi.protocol.wire.NeedsYouResponse
import app.hapi.protocol.wire.ReopenSessionResponse
import app.hapi.protocol.wire.SessionSummary
import app.hapi.protocol.wire.SessionSummaryMetadata
import app.hapi.protocol.wire.SyncEvent
import app.hapi.protocol.wire.UpdateBotItemRequest
import app.hapi.protocol.wire.UpdateBotRequest
import app.hapi.protocol.wire.sortSessionSummaries
import java.util.concurrent.CopyOnWriteArrayList
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import org.junit.After
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

/**
 * P6z B: the row-end archive takes the confirmation, not the shortcut, when
 * archiving would stop something.
 *
 * Web `archiveNeedsConfirmation` (`SessionList.tsx`): a conversation that is
 * replying, waiting on an approval or running background work still goes
 * through `ArchiveSessionDialog`, because archiving stops its agent — and one a
 * bot lives in does too (P6r). An idle conversation still archives in one click.
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "en-rUS-w412dp-h915dp-xxhdpi")
class SessionListQuickArchiveP6zTest {
    @get:Rule val compose = createComposeRule()

    private val scope: CoroutineScope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
    private var viewModel: SessionListViewModel? = null

    @After fun tearDown() {
        viewModel?.stop()
        scope.cancel()
    }

    private fun summary(
        id: String,
        thinking: Boolean = false,
        pendingRequestsCount: Int = 0,
        backgroundTaskCount: Int = 0,
    ) = SessionSummary(
        id = id,
        active = true,
        thinking = thinking,
        activeAt = 300,
        updatedAt = 300,
        hasConversationContent = true,
        pendingRequestsCount = pendingRequestsCount,
        backgroundTaskCount = backgroundTaskCount,
        metadata = SessionSummaryMetadata(name = id, path = "/repo/app", flavor = "claude"),
    )

    @Test
    fun `a replying conversation's row-end archive asks first`() = assertAsks(summary("busy", thinking = true))

    @Test
    fun `a conversation waiting on an approval asks first`() =
        assertAsks(summary("waiting", pendingRequestsCount = 2))

    @Test
    fun `a conversation running background work asks first`() =
        assertAsks(summary("background", backgroundTaskCount = 1))

    @Test
    fun `a bot's home chat asks first`() {
        val store = QuickSessionStore()
        store.set(summary("bot-home"))
        mountList(
            store,
            bots = listOf(
                BotSummary(
                    id = "bot-1",
                    name = "Release bot",
                    machineId = "m1",
                    homeDir = "/repo/bot",
                    agent = "claude",
                    homeChatSessionId = "bot-home",
                    state = "active",
                ),
            ),
        )
        compose.waitUntil(5_000L) { viewModel?.botOwningSession("bot-home") != null }

        compose.onNodeWithTag("session-quick-archive-bot-home", useUnmergedTree = true).performClick()
        compose.waitForIdle()

        compose.onNodeWithText("Archive Session").assertIsDisplayed()
        assertEquals(emptyList(), store.archives)
    }

    @Test
    fun `an idle conversation still archives in one click`() {
        val store = QuickSessionStore()
        store.set(summary("idle"))
        mountList(store)

        compose.onNodeWithTag("session-quick-archive-idle", useUnmergedTree = true).performClick()
        compose.waitForIdle()
        compose.waitUntil(5_000L) { store.archives.isNotEmpty() }

        assertEquals(listOf("idle"), store.archives.toList())
        // No dialog stood in the way.
        compose.onNodeWithText("Archive Session").assertDoesNotExist()
    }

    private fun assertAsks(row: SessionSummary) {
        val store = QuickSessionStore()
        store.set(row)
        mountList(store)

        compose.onNodeWithTag("session-quick-archive-${row.id}", useUnmergedTree = true).performClick()
        compose.waitForIdle()

        // The confirmation stands where the row-end button is: one tap never
        // stops an agent that is still working.
        compose.onNodeWithText("Archive Session").assertIsDisplayed()
        assertTrue(store.archives.isEmpty(), "nothing archived yet")
        assertFalse(store.archives.contains(row.id))
    }

    // ------------------------------------------------------------- fixtures --

    private class QuickSessionStore : SessionListStore {
        val backing = MutableStateFlow<List<SessionSummary>>(emptyList())
        val archives = CopyOnWriteArrayList<String>()
        override val sessions: StateFlow<List<SessionSummary>> = backing

        fun set(vararg rows: SessionSummary) {
            backing.value = rows.toList()
        }

        override suspend fun refresh() {
            backing.value = sortSessionSummaries(backing.value)
        }

        override fun scheduleRefresh() {}
        override suspend fun fullResync() {}
        override fun applySessionEvent(scope: SseSubscriptionKey, event: SyncEvent) {}
        override suspend fun setPinMode(sessionId: String, mode: String) {}
        override suspend fun archiveSession(sessionId: String) {
            archives += sessionId
        }

        override suspend fun renameSession(sessionId: String, name: String) {}
        override suspend fun updateSessionSummary(sessionId: String, text: String) {}
        override suspend fun suggestSessionTitle(sessionId: String): String = ""
        override suspend fun titleSuggestionAvailable(): Boolean = false
        override suspend fun deleteSession(sessionId: String, clearAttachedJobs: Boolean) {}
        override suspend fun reopenSession(sessionId: String): ReopenSessionResponse =
            ReopenSessionResponse(sessionId = sessionId, resumed = true)
    }

    private class QuickMachineStore : MachineListStore {
        override val machines: StateFlow<List<Machine>> = MutableStateFlow(emptyList())
        override suspend fun refresh() {}
        override fun scheduleRefresh() {}
        override fun applyMachineEvent(event: SyncEvent.MachineUpdated) {}
    }

    /** Only `listBots` answers; the ledger's routes belong to other tests. */
    private class QuickBotApi(private val bots: List<BotSummary>) : BotApi {
        override suspend fun listBots(): BotListResponse = BotListResponse(bots)
        override suspend fun createBot(request: CreateBotRequest): BotResponse = unused()
        override suspend fun getBot(botId: String): BotResponse = unused()
        override suspend fun updateBot(botId: String, request: UpdateBotRequest): BotResponse = unused()
        override suspend fun archiveBot(botId: String): BotDeletedResponse = unused()
        override suspend fun listBotItems(botId: String): BotItemListResponse = unused()
        override suspend fun createBotItem(botId: String, request: CreateBotItemRequest): Unit = unused()
        override suspend fun updateBotItem(botId: String, itemId: String, request: UpdateBotItemRequest): Unit = unused()
        override suspend fun commentBotItem(botId: String, itemId: String, request: BotItemCommentRequest): Unit = unused()
        override suspend fun listBotItemEvents(botId: String, itemId: String): BotItemEventsResponse = unused()
        override suspend fun getBotNeedsYou(botId: String): NeedsYouResponse = unused()
        override suspend fun listBotWorkers(botId: String): BotWorkersResponse = unused()

        private fun unused(): Nothing = error("this scenario does not use the bot ledger")
    }

    private fun mountList(
        store: QuickSessionStore,
        bots: List<BotSummary> = emptyList(),
    ): SessionListViewModel {
        val model = SessionListViewModel(
            sessionStore = store,
            machineStore = QuickMachineStore(),
            lastSeenStore = LastSeenStore(scope),
            scope = scope,
            hubKey = "hub-test",
            connectionState = MutableStateFlow(ConnectionState(ConnectionState.Phase.Connected)),
            botStore = BotStore(QuickBotApi(bots), scope, coalesceDelayMs = 0L),
        )
        viewModel = model
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                Surface(Modifier.fillMaxSize()) {
                    SessionListScreen(
                        viewModel = model,
                        onOpenSession = { _, _ -> },
                        modifier = Modifier.fillMaxSize(),
                    )
                }
            }
        }
        compose.waitForIdle()
        compose.waitUntil(5_000L) { model.uiState.value.hasLoaded }
        return model
    }
}