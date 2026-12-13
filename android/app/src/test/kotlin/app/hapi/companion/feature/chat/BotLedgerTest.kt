package app.hapi.companion.feature.chat

import android.content.Context
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.size
import androidx.compose.runtime.collectAsState
import androidx.compose.ui.Modifier
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsNotDisplayed
import androidx.compose.ui.test.assertIsNotSelected
import androidx.compose.ui.test.assertIsSelected
import androidx.compose.ui.test.hasTestTag
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import androidx.compose.ui.test.performScrollToNode
import androidx.compose.ui.test.performTextReplacement
import androidx.compose.ui.unit.dp
import androidx.test.core.app.ApplicationProvider
import app.hapi.companion.R
import app.hapi.companion.feature.sessions.ChatOpenTarget
import app.hapi.companion.ui.theme.HapiTheme
import app.hapi.protocol.wire.BotCounts
import app.hapi.protocol.wire.BotItem
import app.hapi.protocol.wire.BotItemAsk
import app.hapi.protocol.wire.BotItemAskOption
import app.hapi.protocol.wire.BotItemEvent
import app.hapi.protocol.wire.BotItemTab
import app.hapi.protocol.wire.BotSummary
import app.hapi.protocol.wire.BotWorker
import app.hapi.protocol.wire.CreateBotItemRequest
import app.hapi.protocol.wire.NeedsYouEntry
import app.hapi.protocol.wire.UpdateBotItemRequest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.runBlocking
import org.junit.Rule
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

private class FakeLedgerGateway(
    var bot: BotSummary,
    var items: MutableList<BotItem> = mutableListOf(),
    var needsYou: MutableList<NeedsYouEntry> = mutableListOf(),
    var workers: List<BotWorker> = emptyList(),
) : BotLedgerGateway {
    val created = mutableListOf<CreateBotItemRequest>()
    val comments = mutableListOf<Pair<String, String>>()
    val patches = mutableListOf<Pair<String, UpdateBotItemRequest>>()
    var pausedCalls = mutableListOf<Boolean>()
    var readBot: suspend () -> BotSummary = { bot }

    override suspend fun getBot(botId: String): BotSummary = readBot()
    override suspend fun updatePaused(botId: String, paused: Boolean): BotSummary {
        pausedCalls += paused
        bot = bot.copy(state = if (paused) "paused" else "active")
        return bot
    }
    override suspend fun archiveBot(botId: String) = Unit
    override suspend fun listItems(botId: String): List<BotItem> = items.toList()
    override suspend fun createItem(botId: String, request: CreateBotItemRequest) {
        created += request
        items += BotItem(id = "i-new", botId = botId, sessionId = "s-home", number = items.size + 10, title = request.title, status = "planned", detail = request.detail ?: "")
    }
    override suspend fun updateItem(botId: String, itemId: String, request: UpdateBotItemRequest) {
        patches += itemId to request
    }
    override suspend fun commentItem(botId: String, itemId: String, text: String) {
        comments += itemId to text
    }
    override suspend fun listItemEvents(botId: String, itemId: String): List<BotItemEvent> =
        listOf(BotItemEvent(id = 1L, itemId = itemId, seq = 1, kind = "created", actor = "bot"))
    override suspend fun getNeedsYou(botId: String): List<NeedsYouEntry> = needsYou.toList()
    override suspend fun listWorkers(botId: String): List<BotWorker> = workers
}

@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "w412dp-h915dp-xxhdpi")
class BotLedgerTest {
    @get:Rule val compose = createComposeRule()

    private fun sampleBot() = BotSummary(
        id = "b1",
        name = "Release Ops",
        machineId = "m1",
        homeDir = "~/.hapi/bots/release-ops",
        agent = "claude",
        homeChatSessionId = "s-home",
        state = "active",
        machineOnline = true,
        counts = BotCounts(needsYou = 2, working = 1, workers = 1),
    )

    @Test
    fun `BotLedgerBar renders badge and toggles`() {
        var clicks = 0
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                BotLedgerBar(bot = sampleBot(), active = false, onToggle = { clicks++ })
            }
        }
        compose.waitForIdle()
        compose.onNodeWithText("Ledger").assertIsDisplayed()
        compose.onNodeWithTag("bot-ledger-bar-badge", useUnmergedTree = true).assertIsDisplayed()
        compose.onNodeWithTag("bot-ledger-bar").performClick()
        assertEquals(1, clicks)
    }

    @Test
    fun `BotLedgerSheet renders tabs answers question creates item and pauses bot`(): Unit = runBlocking {
        val qItem = BotItem(id = "i1", botId = "b1", sessionId = "s-home", number = 1, title = "Pick env", status = "needs_you", detail = "Staging or prod")
        val workItem = BotItem(id = "i2", botId = "b1", sessionId = "s-home", number = 2, title = "Run tests", status = "working")
        val gw = FakeLedgerGateway(
            bot = sampleBot(),
            items = mutableListOf(qItem, workItem),
            needsYou = mutableListOf(
                NeedsYouEntry(
                    kind = "question",
                    itemId = "i1",
                    number = 1,
                    title = "Pick env",
                    ask = BotItemAsk(
                        question = "Deploy where?",
                        options = listOf(BotItemAskOption("Staging"), BotItemAskOption("Production")),
                        recommended = 0,
                    ),
                ),
            ),
            workers = listOf(BotWorker(sessionId = "w1", name = "Worker A", active = true, thinking = true, itemNumber = 2)),
        )
        val vm = BotLedgerViewModel("b1", gw, CoroutineScope(SupervisorJob() + Dispatchers.Unconfined), initialBot = gw.bot)
        vm.refreshNow()

        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                val state = vm.state.collectAsState().value
                BotLedgerSheetContent(
                    state = state,
                    onDismiss = {},
                    onOpenSession = { _, _ -> },
                    onRetry = {},
                    onSelectTab = vm::setTab,
                    onTogglePaused = vm::togglePaused,
                    onArchiveBot = {},
                    onSetAddingItem = vm::setAddingItem,
                    onSetDraft = vm::setDraft,
                    onCreateItem = vm::createItem,
                    onPatchItem = vm::patchItem,
                    onCommentItem = vm::commentItem,
                    onExpandItem = vm::loadItemEvents,
                    onDismissActionError = vm::dismissActionError,
                )
            }
        }
        compose.waitForIdle()
        compose.onNodeWithText("Release Ops").assertIsDisplayed()
        compose.onNodeWithText("Deploy where?").assertIsDisplayed()
        compose.onNodeWithText("Recommended").assertIsDisplayed()

        // Tap recommended option to answer.
        compose.onNodeWithText("Staging").performClick()
        compose.waitForIdle()
        assertEquals(listOf("i1" to "Staging"), gw.comments)

        // Pause bot.
        compose.onNodeWithTag("bot-ledger-pause-button").performClick()
        compose.waitForIdle()
        assertEquals(listOf(true), gw.pausedCalls)

        // Switch to In progress and add new item via ViewModel + verify state.
        vm.setTab(BotItemTab.IN_PROGRESS)
        vm.createItem("Tag release", "Publish v29.163")
        assertTrue(gw.created.any { it.title == "Tag release" })

        // Workers footer expands.
        compose.onNodeWithTag("bot-workers-footer").performClick()
        compose.waitForIdle()
        compose.onNodeWithText("Worker A").assertIsDisplayed()
        Unit
    }

    @Test
    fun `first open retries a failed load and shows the correct tab content`() {
        val firstRead = CompletableDeferred<BotSummary>()
        val retryRead = CompletableDeferred<BotSummary>()
        val reads = listOf(firstRead, retryRead)
        var attempts = 0
        val work = BotItem("work", "b1", "s-home", 1, "Verify fixture", "working")
        val done = BotItem("done", "b1", "s-home", 2, "Completed fixture", "done")
        val gateway = FakeLedgerGateway(sampleBot(), items = mutableListOf(work, done)).apply {
            readBot = { reads[attempts++].await() }
        }
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Unconfined)
        try {
            val viewModel = BotLedgerViewModel("b1", gateway, scope)
            mountContent(viewModel)
            compose.runOnIdle { viewModel.refresh(showLoading = true) }

            val context = ApplicationProvider.getApplicationContext<Context>()
            val loading = compose.onNodeWithText(context.getString(R.string.app_loading))
            val needsYou = compose.onNodeWithTag("bot-tab-needs-you")
            val inProgress = compose.onNodeWithTag("bot-tab-in-progress")
            val doneTab = compose.onNodeWithTag("bot-tab-done")
            val retry = compose.onNodeWithTag("bot-ledger-retry")
            val error = compose.onNodeWithText("Fixture read failed", substring = true)

            loading.assertIsDisplayed()
            needsYou.assertDoesNotExist()
            retry.assertDoesNotExist()

            compose.runOnIdle { firstRead.completeExceptionally(IllegalStateException("Fixture read failed")) }
            loading.assertDoesNotExist()
            error.assertIsDisplayed()
            needsYou.assertDoesNotExist()

            retry.assertIsDisplayed().performClick()
            loading.assertIsDisplayed()
            error.assertDoesNotExist()
            compose.runOnIdle { retryRead.complete(gateway.bot) }

            needsYou.assertIsSelected()
            inProgress.assertIsNotSelected()
            inProgress.performClick().assertIsSelected()
            needsYou.assertIsNotSelected()
            compose.onNodeWithText(work.title).assertIsDisplayed()
            compose.onNodeWithTag("bot-new-item-button").assertIsDisplayed()
            retry.assertDoesNotExist()
            doneTab.performClick().assertIsSelected()
            inProgress.assertIsNotSelected()
            compose.onNodeWithText(done.title).assertIsDisplayed()
            compose.onNodeWithText(work.title).assertDoesNotExist()
            compose.onNodeWithTag("bot-new-item-button").assertDoesNotExist()
            compose.runOnIdle { assertEquals(2, attempts) }
        } finally {
            scope.cancel()
        }
    }

    @Test
    fun `warm refresh failure keeps the selected tab and its actions available`() {
        val work = BotItem("work", "b1", "s-home", 1, "Cached fixture", "working")
        val gateway = FakeLedgerGateway(sampleBot(), items = mutableListOf(work))
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Unconfined)
        try {
            val viewModel = BotLedgerViewModel("b1", gateway, scope)
            runBlocking { viewModel.refreshNow() }
            mountContent(viewModel)
            val inProgress = compose.onNodeWithTag("bot-tab-in-progress")
            val content = compose.onNodeWithText(work.title)
            val newItem = compose.onNodeWithTag("bot-new-item-button")
            val refreshing = compose.onNodeWithTag("bot-ledger-refreshing")
            val error = compose.onNodeWithTag("bot-ledger-load-error")
            inProgress.performClick().assertIsSelected()

            val retryRead = CompletableDeferred<BotSummary>()
            compose.runOnIdle {
                gateway.readBot = { throw IllegalStateException("Fixture refresh failed") }
                viewModel.refresh()
            }
            error.assertIsDisplayed()
            inProgress.assertIsSelected()
            content.assertIsDisplayed()
            newItem.assertIsDisplayed()

            compose.runOnIdle { gateway.readBot = { retryRead.await() } }
            compose.onNodeWithTag("bot-ledger-retry").assertIsDisplayed().performClick()
            refreshing.assertIsDisplayed()
            inProgress.assertIsSelected()
            content.assertIsDisplayed()
            newItem.performClick()
            compose.onNodeWithTag("bot-new-item-form").assertIsDisplayed()
            compose.runOnIdle { retryRead.complete(gateway.bot) }

            refreshing.assertDoesNotExist()
            error.assertDoesNotExist()
            inProgress.assertIsSelected()
            compose.onNodeWithTag("bot-new-item-form").assertIsDisplayed()
        } finally {
            scope.cancel()
        }
    }

    @Test
    fun `ledger Answer opens the session at the request`() {
        val gateway = FakeLedgerGateway(
            sampleBot(),
            needsYou = mutableListOf(NeedsYouEntry(kind = "request", sessionId = "worker", requestId = "req-42")),
        )
        val opened = mutableListOf<Pair<String, ChatOpenTarget?>>()
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Unconfined)
        try {
            val viewModel = BotLedgerViewModel("b1", gateway, scope, initialBot = gateway.bot)
            runBlocking { viewModel.refreshNow() }
            mountContent(viewModel, onOpenSession = { id, target -> opened += id to target })
            val context = ApplicationProvider.getApplicationContext<Context>()
            compose.onNodeWithText(context.getString(R.string.bots_ledger_go_answer)).performClick()
            compose.runOnIdle {
                assertEquals(listOf<Pair<String, ChatOpenTarget?>>("worker" to ChatOpenTarget(pendingRequestId = "req-42")), opened)
            }
        } finally {
            scope.cancel()
        }
    }

    @Test
    fun `large worker list scrolls in a compact ledger without blocking item creation`() {
        val workers = List(40) { index -> BotWorker(sessionId = "worker-$index", name = "Worker $index", active = true) }
        val items = MutableList(24) { index ->
            BotItem("work-$index", "b1", "s-home", index + 1, "Queued fixture $index", "working")
        }
        val gateway = FakeLedgerGateway(sampleBot().copy(counts = BotCounts(workers = workers.size)), items, workers = workers)
        val openedSessions = mutableListOf<Pair<String, ChatOpenTarget?>>()
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Unconfined)
        try {
            val viewModel = BotLedgerViewModel("b1", gateway, scope, initialBot = gateway.bot)
            runBlocking { viewModel.refreshNow() }
            mountContent(viewModel, modifier = Modifier.size(width = 360.dp, height = 560.dp), onOpenSession = { id, target -> openedSessions += id to target })
            compose.onNodeWithTag("bot-tab-in-progress").performClick().assertIsSelected()
            compose.onNodeWithTag("bot-workers-footer").assertIsDisplayed().performClick()

            val list = compose.onNodeWithTag("bot-workers-list", useUnmergedTree = true).assertIsDisplayed()
            val firstWorkerTag = "bot-worker-${workers.first().sessionId}"
            val lastWorkerTag = "bot-worker-${workers.last().sessionId}"
            val lastWorker = compose.onNodeWithTag(lastWorkerTag, useUnmergedTree = true)
            compose.onNodeWithTag(firstWorkerTag, useUnmergedTree = true).assertIsDisplayed()
            lastWorker.assertIsNotDisplayed()
            val sheetHeight = compose.onNodeWithTag("bot-ledger-sheet").fetchSemanticsNode().boundsInRoot.height
            val workerHeight = list.fetchSemanticsNode().boundsInRoot.height
            assertTrue(workerHeight < sheetHeight / 2, "Workers should leave most of a compact ledger available to the body")
            list.performScrollToNode(hasTestTag(lastWorkerTag))
            lastWorker.assertIsDisplayed()

            val body = compose.onNodeWithTag("bot-ledger-body", useUnmergedTree = true)
            val newItemTag = "bot-new-item-button"
            body.performScrollToNode(hasTestTag("bot-item-card-1"))
            compose.onNodeWithTag("bot-item-card-1").assertIsDisplayed()
            lastWorker.assertIsDisplayed().performClick()

            body.performScrollToNode(hasTestTag(newItemTag))
            compose.onNodeWithTag(newItemTag).assertIsDisplayed().performClick()
            compose.onNodeWithTag("bot-new-item-form").assertIsDisplayed()
            compose.onNodeWithTag("bot-new-item-title-input").performTextReplacement("Inspect short layout")
            compose.onNodeWithTag("bot-new-item-submit").performScrollTo().assertIsDisplayed().performClick()
            compose.onNodeWithTag("bot-new-item-form").assertDoesNotExist()
            compose.runOnIdle {
                assertEquals(listOf<Pair<String, ChatOpenTarget?>>(workers.last().sessionId to null), openedSessions)
                assertEquals(listOf(CreateBotItemRequest(title = "Inspect short layout")), gateway.created)
            }
        } finally {
            scope.cancel()
        }
    }

    @Test
    fun `the sheet names why a failed bot failed`() {
        val gateway = FakeLedgerGateway(sampleBot().copy(state = "failed", lastError = "spawn failed"))
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Unconfined)
        try {
            val viewModel = BotLedgerViewModel("b1", gateway, scope, initialBot = gateway.bot)
            runBlocking { viewModel.refreshNow() }
            mountContent(viewModel)
            compose.onNodeWithTag("bot-ledger-last-error").assertIsDisplayed()
            compose.onNodeWithText("· spawn failed").assertIsDisplayed()
        } finally {
            scope.cancel()
        }
    }

    private fun mountContent(
        viewModel: BotLedgerViewModel,
        modifier: Modifier = Modifier,
        onOpenSession: (String, ChatOpenTarget?) -> Unit = { _, _ -> },
    ) {
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                Box(modifier) {
                    BotLedgerSheetContent(
                        state = viewModel.state.collectAsState().value,
                        onDismiss = {},
                        onOpenSession = onOpenSession,
                        onRetry = { viewModel.refresh(showLoading = true) },
                        onSelectTab = viewModel::setTab,
                        onTogglePaused = viewModel::togglePaused,
                        onArchiveBot = {},
                        onSetAddingItem = viewModel::setAddingItem,
                        onSetDraft = viewModel::setDraft,
                        onCreateItem = viewModel::createItem,
                        onPatchItem = viewModel::patchItem,
                        onCommentItem = viewModel::commentItem,
                        onExpandItem = viewModel::loadItemEvents,
                        onDismissActionError = viewModel::dismissActionError,
                    )
                }
            }
        }
    }
}
