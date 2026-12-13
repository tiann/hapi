package app.hapi.companion.feature.sessions

import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.material3.Surface
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.longClick
import androidx.compose.ui.test.onAllNodesWithTag
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performTouchInput
import androidx.compose.ui.unit.dp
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
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import org.junit.After
import org.junit.Rule
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/**
 * The two actions P6r put at the end of a session row (web
 * `.session-row-quick-action`: archive an active row, unpin a pinned one) and
 * the "Open timing" entry of its menu (web `session.action.openTrace`, the same
 * dialog the conversation's header opens).
 *
 * The row-end archive keeps the confirmation a menu-driven archive takes: a
 * conversation a bot lives in is never archived behind its back.
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "en-rUS-w412dp-h915dp-xxhdpi")
class SessionListQuickActionsP6rTest {
    @get:Rule val compose = createComposeRule()

    private val scope: CoroutineScope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
    private var viewModel: SessionListViewModel? = null

    @After fun tearDown() {
        viewModel?.stop()
        scope.cancel()
    }

    private fun summary(
        id: String,
        active: Boolean = true,
        pinned: Boolean = false,
        globalPinned: Boolean = false,
    ) = SessionSummary(
        id = id,
        active = active,
        activeAt = if (active) 300 else 0,
        updatedAt = 300,
        hasConversationContent = true,
        pinned = pinned.takeIf { it },
        globalPinned = globalPinned.takeIf { it },
        metadata = SessionSummaryMetadata(name = id, path = "/repo/app", flavor = "claude"),
    )

    private fun row(
        id: String,
        active: Boolean = true,
        pinned: Boolean = false,
        globalPinned: Boolean = false,
        reopening: Boolean = false,
    ) = SessionRowUi(
        summary = summary(id, active = active, pinned = pinned, globalPinned = globalPinned),
        title = "Row $id",
        projectLabel = "repo/app",
        worktreeLabel = null,
        flavor = "claude",
        unread = false,
        reopening = reopening,
    )

    // -------------------------------------------------------------- the row --

    /** The list's pinned section, which renders every row given to it without folding. */
    private fun mountRows(
        rows: List<SessionRowUi>,
        archiving: Set<String> = emptySet(),
        opened: MutableList<String> = mutableListOf(),
        archived: MutableList<String> = mutableListOf(),
        unpinned: MutableList<String> = mutableListOf(),
    ) {
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                Surface(Modifier.fillMaxSize()) {
                    SessionRows(
                        sections = listOf(SessionSectionUi(SessionSectionKind.PINNED, rows)),
                        previewLimit = 8,
                        detailedStatus = false,
                        nowMs = 0L,
                        onOpen = { id, _ -> opened += id },
                        onLongPress = { _, _: Offset -> },
                        onToggleGroup = {},
                        onQuickArchive = { archived += it.id },
                        onQuickUnpin = { unpinned += it.id },
                        archivingSessionIds = archiving,
                    )
                }
            }
        }
        compose.waitForIdle()
    }

    @Test
    fun `an active pinned row ends in unpin then archive, each a 48dp target`() {
        mountRows(listOf(row("live", pinned = true)))

        val unpin = compose.onNodeWithTag("session-quick-unpin-live", useUnmergedTree = true)
        val archive = compose.onNodeWithTag("session-quick-archive-live", useUnmergedTree = true)
        unpin.assertIsDisplayed()
        archive.assertIsDisplayed()
        // Unpin first, then archive, as the web orders the two buttons.
        val unpinBox = unpin.fetchSemanticsNode().boundsInRoot
        val archiveBox = archive.fetchSemanticsNode().boundsInRoot
        assertTrue(unpinBox.left < archiveBox.left, "unpin sits before archive")
        for (box in listOf(unpinBox, archiveBox)) {
            val width = with(compose.density) { box.width.toDp() }
            val height = with(compose.density) { box.height.toDp() }
            assertEquals(48.dp, width)
            assertEquals(48.dp, height)
        }
    }

    @Test
    fun `a tap on a row-end button acts and does not open the conversation`() {
        val opened = mutableListOf<String>()
        val archived = mutableListOf<String>()
        val unpinned = mutableListOf<String>()
        mountRows(listOf(row("live", pinned = true)), opened = opened, archived = archived, unpinned = unpinned)

        compose.onNodeWithTag("session-quick-archive-live", useUnmergedTree = true).performClick()
        compose.onNodeWithTag("session-quick-unpin-live", useUnmergedTree = true).performClick()
        compose.waitForIdle()

        assertEquals(listOf("live"), archived)
        assertEquals(listOf("live"), unpinned)
        assertEquals(emptyList(), opened, "the button takes the tap, not the row")
    }

    @Test
    fun `a stopped unpinned row has no row-end actions`() {
        mountRows(listOf(row("old", active = false)))
        compose.onNodeWithTag("session-quick-archive-old", useUnmergedTree = true).assertDoesNotExist()
        compose.onNodeWithTag("session-quick-unpin-old", useUnmergedTree = true).assertDoesNotExist()
    }

    @Test
    fun `a row being reopened keeps its pin to unpin later, and its archive waits while one is on its way`() {
        mountRows(listOf(row("live", pinned = true, reopening = true)), archiving = setOf("live"))
        compose.onNodeWithTag("session-quick-unpin-live", useUnmergedTree = true).assertDoesNotExist()
        // The archive is the web's `quickArchivePending`: the button is still drawn, and it waits.
        compose.onNodeWithTag("session-quick-archive-live", useUnmergedTree = true).assertIsNotEnabled()
    }

    // ------------------------------------------------------ the list itself --

    private class QuickSessionStore : SessionListStore {
        val backing = MutableStateFlow<List<SessionSummary>>(emptyList())
        val archives = CopyOnWriteArrayList<String>()
        val pins = CopyOnWriteArrayList<String>()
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
        override suspend fun setPinMode(sessionId: String, mode: String) {
            pins += "$sessionId:$mode"
        }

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

    private fun longPress(id: String) {
        compose.onNodeWithTag("session-row-$id").performTouchInput { longClick() }
        compose.waitForIdle()
    }

    @Test
    fun `the row-end archive of a conversation a bot lives in keeps its confirmation`() {
        val store = QuickSessionStore()
        store.set(summary("bot-home"), summary("plain"))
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

        // The confirmation stands where the quick button is: one tap does not take a bot's home chat.
        compose.onNodeWithText("Archive Session").assertIsDisplayed()
        assertEquals(emptyList(), store.archives)
    }

    @Test
    fun `the row-end unpin asks for no pin at all`() {
        val store = QuickSessionStore()
        store.set(summary("pinned", pinned = true))
        mountList(store)

        compose.onNodeWithTag("session-quick-unpin-pinned", useUnmergedTree = true).performClick()
        compose.waitForIdle()
        compose.waitUntil(5_000L) { store.pins.isNotEmpty() }
        assertEquals(listOf("pinned:none"), store.pins)
    }

    @Test
    fun `the row menu opens the conversation's timing, and an unopened one has no records yet`() {
        val store = QuickSessionStore()
        store.set(summary("plain"))
        mountList(store)

        longPress("plain")
        compose.onNodeWithTag("session-menu-open-timing").performClick()
        compose.waitForIdle()

        compose.onNodeWithTag("session-open-trace-dialog").assertIsDisplayed()
        compose.onNodeWithText("No open trace recorded for this session yet.").assertIsDisplayed()
    }
}
