package app.hapi.companion.feature.sessions

import android.app.Application
import android.content.Context
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.material3.Surface
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.ui.Modifier
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.longClick
import androidx.compose.ui.test.onAllNodesWithTag
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performTouchInput
import androidx.test.core.app.ApplicationProvider
import app.hapi.companion.R
import app.hapi.companion.di.AppGraph
import app.hapi.companion.di.LocalAppGraph
import app.hapi.companion.feature.chat.ChatHost
import app.hapi.companion.feature.chat.ChatMedia
import app.hapi.companion.feature.chat.ChatViewModel
import app.hapi.companion.feature.chat.FakeMachineStore
import app.hapi.companion.feature.chat.FakeMessagesApi
import app.hapi.companion.feature.chat.FakeSessionStore as ChatFakeSessionStore
import app.hapi.companion.feature.chat.SESSION_ID
import app.hapi.companion.feature.chat.ScriptedTransport
import app.hapi.companion.feature.chat.detailSession
import app.hapi.companion.feature.chat.summary
import app.hapi.companion.testing.JvmClock
import app.hapi.companion.ui.components.HapiToastHostState
import app.hapi.companion.ui.components.HapiToastTimer
import app.hapi.companion.ui.components.LocalHapiToasts
import app.hapi.companion.ui.theme.HapiTheme
import app.hapi.data.api.ApiError
import app.hapi.data.sse.SseEngine
import app.hapi.data.store.BotApi
import app.hapi.data.store.BotListState
import app.hapi.data.store.BotStore
import app.hapi.data.store.LastSeenStore
import app.hapi.data.store.MessageWindowStores
import app.hapi.data.store.SessionDetailStore
import app.hapi.data.store.StoreSyncTargets
import app.hapi.protocol.wire.AttachedJob
import app.hapi.protocol.wire.BotDeletedResponse
import app.hapi.protocol.wire.BotItemCommentRequest
import app.hapi.protocol.wire.BotListResponse
import app.hapi.protocol.wire.BotSummary
import app.hapi.protocol.wire.CreateBotItemRequest
import app.hapi.protocol.wire.CreateBotRequest
import app.hapi.protocol.wire.SessionMetadata
import app.hapi.protocol.wire.UpdateBotItemRequest
import app.hapi.protocol.wire.UpdateBotRequest
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.atomic.AtomicInteger
import kotlin.test.assertEquals
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import org.junit.After
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/** Exercise both menus and their dialogs through the real ViewModels, with no network. */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], application = Application::class, qualifiers = "en-rUS-w412dp-h915dp-xxhdpi")
class SessionBotHomeChatUiTest {
    @get:Rule val compose = createComposeRule()

    private val context get() = ApplicationProvider.getApplicationContext<Context>()
    private val appGraph = lazy { AppGraph(context) }
    private var chatModel: ChatViewModel? = null
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Unconfined)
    private val calls = CopyOnWriteArrayList<String>()
    private val deleteConfirmations = CopyOnWriteArrayList<Boolean>()
    /**
     * A job whose supervisor still reports: the copy warns about this one (the hub refuses the
     * delete for a live meter, 2026-12-11 audit). A `running` row past the stale window is a
     * leftover the hub cascades over, so it earns no warning — see [staleJob].
     */
    private val runningJob = AttachedJob(key = "import", label = "Nightly import", heartbeatAt = System.currentTimeMillis(), startedAt = System.currentTimeMillis() - 60_000, updatedAt = System.currentTimeMillis())
    private val staleJob = AttachedJob(key = "import", label = "Nightly import", heartbeatAt = 1, startedAt = 1, updatedAt = 1)
    private val backCount = AtomicInteger()
    private val toasts = HapiToastHostState(HapiToastTimer { _, _ -> {} })
    private val failures = SessionActionFailures()
    private val finishBot = CompletableDeferred<Unit>()
    private val fakeSessions = ChatFakeSessionStore()

    @After
    fun close() {
        scope.cancel()
        if (appGraph.isInitialized()) appGraph.value.scope.cancel()
    }

    @Test
    fun `list archive names the bot and stays pending through its archive without offering reopen toast`() {
        mount(holdBot = true)
        openListMenu()
        button(R.string.sessions_action_archive).performClick()
        warning(R.string.sessions_bot_home_archive_warning).assertIsDisplayed()
        assertTrue(calls.isEmpty())
        button(R.string.sessions_cancel).performClick()
        waitForDialogToClose()
        assertTrue(calls.isEmpty())

        openListMenu()
        button(R.string.sessions_action_archive).performClick()
        button(R.string.sessions_action_archive).performClick()
        compose.waitUntil(5_000) { calls.size == 2 }
        assertEquals(listOf("archive:$SESSION_ID", "archive-bot:$BOT_ID"), calls.toList())
        button(R.string.sessions_archive_cleaning).assertIsDisplayed().assertIsNotEnabled()
        button(R.string.sessions_archive_cleaning_message).assertIsDisplayed()
        button(R.string.dialog_close).assertIsDisplayed()

        finishBot.complete(Unit)
        waitForDialogToClose()
        compose.onNodeWithTag("bot-row-$BOT_ID").assertDoesNotExist()
        assertTrue(toasts.toasts.isEmpty())
        assertNull(failures.current)
    }

    @Test
    @Config(qualifiers = "ja-rJP-w412dp-h915dp-xxhdpi")
    fun `list archive keeps its success and uses the Web Bot failure title in Japanese`() {
        mount(rejectBot = true)
        openListMenu()
        button(R.string.sessions_action_archive).performClick()
        warning(R.string.sessions_bot_home_archive_warning).assertIsDisplayed()
        button(R.string.sessions_action_archive).performClick()
        compose.waitUntil(5_000) { toasts.toasts.isNotEmpty() }
        waitForDialogToClose()

        assertEquals(listOf("archive:$SESSION_ID", "archive-bot:$BOT_ID"), calls.toList())
        assertNull(failures.current)
        val words = toasts.toasts.single().words
        assertEquals("アーカイブできませんでした。", words.title)
        assertEquals(BOT_NAME, words.body)
        assertEquals("ボットをアーカイブできませんでした。", context.getString(R.string.bots_ledger_archive_failed))
    }

    @Test
    fun `list delete of an inactive home chat ignores its terminal job and archives its bot afterwards`() {
        mount(active = false, attachedJob = runningJob.copy(status = "completed"))
        openListMenu()
        button(R.string.sessions_action_delete).performClick()
        jobWarning().assertDoesNotExist()
        warning(R.string.sessions_bot_home_delete_warning).assertIsDisplayed()
        assertTrue(calls.isEmpty())
        button(R.string.sessions_action_delete).performClick()
        waitForDialogToClose()
        assertEquals(listOf(false), deleteConfirmations.toList())
        assertEquals(listOf("delete:$SESSION_ID", "archive-bot:$BOT_ID"), calls.toList())
        compose.onNodeWithTag("session-row-$SESSION_ID").assertDoesNotExist()
        compose.onNodeWithTag("bot-row-$BOT_ID").assertDoesNotExist()
    }

    @Test
    fun `list delete keeps an unseen job conflict inside and only clears on a new warned confirmation`() {
        mount(active = false, rejectUnwarnedDelete = true)
        openListMenu()
        button(R.string.sessions_action_delete).performClick()
        jobWarning().assertDoesNotExist()
        button(R.string.sessions_action_delete).performClick()
        button(R.string.sessions_delete_conflict).assertIsDisplayed()
        assertEquals(listOf("delete:$SESSION_ID"), calls.toList())
        assertEquals(listOf(false), deleteConfirmations.toList())

        // The fresh row changes the open dialog, not the meaning of the earlier click.
        compose.runOnIdle {
            fakeSessions.summaries.value = fakeSessions.summaries.value.map {
                it.copy(attachedJob = runningJob, attachedJobUpdatedAt = runningJob.updatedAt)
            }
        }
        jobWarning().assertIsDisplayed()
        button(R.string.sessions_delete_conflict).assertIsDisplayed()
        assertEquals(listOf(false), deleteConfirmations.toList())

        button(R.string.sessions_action_delete).performClick()
        waitForDialogToClose()
        assertEquals(listOf(false, true), deleteConfirmations.toList())
        assertEquals(listOf("delete:$SESSION_ID", "delete:$SESSION_ID", "archive-bot:$BOT_ID"), calls.toList())
    }

    @Test
    fun `list delete keeps the plain copy for a job that stopped reporting`() {
        // 2026-12-11 audit: a `running` row past the stale window blocks nothing on the hub, so the
        // prompt must not promise a refusal that will not come — and the record is still clearable.
        mount(active = false, attachedJob = staleJob)
        openListMenu()
        button(R.string.sessions_action_delete).performClick()
        jobWarning().assertDoesNotExist()
        warning(R.string.sessions_bot_home_delete_warning).assertIsDisplayed()
        button(R.string.sessions_action_delete).performClick()
        waitForDialogToClose()
        assertEquals(listOf(true), deleteConfirmations.toList(), "a running row asks the store to clear what it may")
        assertEquals(listOf("delete:$SESSION_ID", "archive-bot:$BOT_ID"), calls.toList())
    }

    @Test
    fun `a failed bot's old conversation keeps the regular list archive`() {
        mount(botState = "failed")
        openListMenu()
        button(R.string.sessions_action_archive).performClick()
        compose.waitUntil(5_000) { toasts.toasts.isNotEmpty() }
        compose.onNodeWithTag("hapi-dialog").assertDoesNotExist()
        assertEquals(listOf("archive:$SESSION_ID"), calls.toList())
        assertEquals(context.getString(R.string.sessions_archived_title), toasts.toasts.single().words.title)
    }

    @Test
    fun `chat archive switches the menu to reopen and delete and removes the ledger without leaving`() {
        mount(chat = true)
        compose.onNodeWithTag("bot-ledger-bar").assertIsDisplayed()
        openChatMenu()
        button(R.string.sessions_action_delete).assertDoesNotExist()
        button(R.string.sessions_action_archive).performClick()
        warning(R.string.sessions_bot_home_archive_warning).assertIsDisplayed()
        button(R.string.sessions_action_archive).performClick()
        waitForDialogToClose()
        compose.waitUntil(5_000) { chatModel?.uiState?.value?.header?.active == false }
        assertEquals(listOf("archive:$SESSION_ID", "archive-bot:$BOT_ID"), calls.toList())
        assertEquals(0, backCount.get())
        compose.onNodeWithTag("bot-ledger-bar").assertDoesNotExist()
        openChatMenu()
        button(R.string.sessions_action_archive).assertDoesNotExist()
        button(R.string.sessions_action_reopen).assertIsDisplayed()
        button(R.string.sessions_action_delete).assertIsDisplayed()
    }

    @Test
    @Config(qualifiers = "zh-rCN-w412dp-h915dp-xxhdpi")
    fun `chat delete warns about its running job and leaves only after the bot archive finishes`() {
        mount(chat = true, active = false, holdBot = true, rejectBot = true, attachedJob = runningJob)
        openChatMenu()
        button(R.string.sessions_action_delete).performClick()
        jobWarning().assertIsDisplayed()
        warning(R.string.sessions_bot_home_delete_warning).assertIsDisplayed()
        assertTrue(deleteConfirmations.isEmpty())
        button(R.string.sessions_action_delete).performClick()
        compose.waitUntil(5_000) { calls.size == 2 }
        assertEquals(listOf(true), deleteConfirmations.toList())
        assertEquals(listOf("delete:$SESSION_ID", "archive-bot:$BOT_ID"), calls.toList())
        button(R.string.sessions_delete_pending).assertIsDisplayed().assertIsNotEnabled()
        assertEquals(0, backCount.get())

        finishBot.complete(Unit)
        compose.waitUntil(5_000) { backCount.get() == 1 }
        waitForDialogToClose()
        assertNull(failures.current)
        val words = toasts.toasts.single().words
        assertEquals("归档没有成功。", words.title)
        assertEquals(BOT_NAME, words.body)
        assertEquals("机器人归档失败。", context.getString(R.string.bots_ledger_archive_failed))
    }

    private fun mount(
        chat: Boolean = false,
        active: Boolean = true,
        holdBot: Boolean = false,
        rejectBot: Boolean = false,
        botState: String = "active",
        attachedJob: AttachedJob? = null,
        rejectUnwarnedDelete: Boolean = false,
    ) {
        val now = System.currentTimeMillis()
        val lifecycle = if (active) "running" else "archived"
        val row = summary(now)
        fakeSessions.summaries.value = listOf(
            row.copy(
                active = active, activeAt = now, hasConversationContent = true,
                metadata = row.metadata?.copy(name = CHAT_NAME, flavor = "claude", lifecycleState = lifecycle),
                attachedJob = attachedJob,
                attachedJobUpdatedAt = attachedJob?.updatedAt ?: 0L,
            ),
        )
        val detail = detailSession().copy(
            active = active, activeAt = now, hasConversationContent = true,
            metadata = SessionMetadata(path = "/repo/app", host = "fixture", name = CHAT_NAME, flavor = "claude", lifecycleState = lifecycle),
        )
        fakeSessions.detailToLoad = detail
        fakeSessions.setDetail(detail)
        val store = object : SessionDetailStore by fakeSessions {
            override suspend fun archiveSession(sessionId: String) {
                calls += "archive:$sessionId"
                // The SSE inactive row can be known before the Bot request answers.
                fakeSessions.summaries.value = fakeSessions.summaries.value.map {
                    if (it.id != sessionId) it else it.copy(active = false, metadata = it.metadata?.copy(lifecycleState = "archived"))
                }
                val archived = detail.copy(active = false, metadata = detail.metadata?.copy(lifecycleState = "archived"))
                fakeSessions.detailToLoad = archived
                fakeSessions.setDetail(archived)
            }

            override suspend fun deleteSession(sessionId: String, clearAttachedJobs: Boolean) {
                deleteConfirmations += clearAttachedJobs
                calls += "delete:$sessionId"
                if (rejectUnwarnedDelete && !clearAttachedJobs) {
                    throw ApiError(409, body = """{"error":"Cannot delete a session while an attached job is running. Complete or clear it first."}""")
                }
                fakeSessions.summaries.value = fakeSessions.summaries.value.filterNot { it.id == sessionId }
                fakeSessions.releaseDetail(sessionId)
            }
        }
        val botApi = ScriptedBotApi(botState, holdBot, rejectBot)
        val bots = BotStore(botApi, scope)
        bots.refreshNow()
        val machines = FakeMachineStore()
        val lastSeen = LastSeenStore(scope)
        val listModel = SessionListViewModel(store, machines, lastSeen, scope, botStore = bots)
        val model = if (chat) {
            val api = FakeMessagesApi()
            val windows = MessageWindowStores(api, scope)
            ChatViewModel(
                sessionId = SESSION_ID, api = api, sessionStore = store, machineStore = machines,
                lastSeenStore = lastSeen, messageWindows = windows, scope = scope,
                sseEngine = SseEngine("https://fixture.example.test", ScriptedTransport(listOf("ok")), { "fixture" }, scope, nowMs = JvmClock.monotonicMs),
                syncTargets = StoreSyncTargets(store, machines, scope, windows), botStore = bots, botApi = botApi,
            )
        } else null
        chatModel = model
        val graph = if (chat) appGraph.value else null
        compose.setContent {
            CompositionLocalProvider(LocalHapiToasts provides toasts, LocalSessionActionFailures provides failures) {
                HapiTheme(darkTheme = false, dynamicColor = false) {
                    Surface(Modifier.fillMaxSize()) {
                        if (model != null && graph != null) {
                            CompositionLocalProvider(LocalAppGraph provides graph) {
                                ChatHost(
                                    viewModel = model, media = ChatMedia(null, { null }),
                                    onBack = { backCount.incrementAndGet() }, onNavigateToSession = {}, dictation = null,
                                    onOpenFiles = {}, onOpenFile = { _, _ -> }, onOpenSession = { _, _ -> },
                                    onOpenScratchlist = null, onOpenTerminal = null,
                                )
                            }
                        } else {
                            SessionListScreen(viewModel = listModel, onOpenSession = { _, _ -> })
                        }
                    }
                }
            }
        }
        compose.waitForIdle()
        if (!chat && !active) {
            listModel.toggleDirectoryGroup("__unknown__::/repo/app")
            compose.waitForIdle()
        }
        compose.waitUntil(5_000) {
            if (model != null) {
                model.homeBot.value?.id == BOT_ID && model.uiState.value.header.active == active
            } else {
                bots.bots.value is BotListState.Loaded &&
                    compose.onAllNodesWithTag("session-row-$SESSION_ID").fetchSemanticsNodes(atLeastOneRootRequired = false).isNotEmpty()
            }
        }
    }

    private fun openListMenu() {
        compose.onNodeWithTag("session-row-$SESSION_ID").performTouchInput { longClick() }
        button(R.string.sessions_action_rename).assertIsDisplayed()
    }

    private fun openChatMenu() {
        compose.onNodeWithContentDescription(context.getString(R.string.chat_session_actions)).performClick()
        button(R.string.sessions_action_rename).assertIsDisplayed()
    }

    private fun button(id: Int) = compose.onNodeWithText(context.getString(id))

    private fun warning(id: Int) = compose.onNodeWithText(context.getString(id, BOT_NAME), substring = true)

    private fun jobWarning() = compose.onNodeWithText(context.getString(R.string.sessions_delete_attached_job), substring = true)

    private fun waitForDialogToClose() {
        compose.waitUntil(5_000) {
            compose.onAllNodesWithTag("hapi-dialog").fetchSemanticsNodes(atLeastOneRootRequired = false).isEmpty()
        }
    }

    private inner class ScriptedBotApi(state: String, private val hold: Boolean, private val reject: Boolean) : BotApi {
        private var bot = BotSummary(
            id = BOT_ID, name = BOT_NAME, machineId = "m1", homeDir = "/repo/bot", agent = "claude",
            homeChatSessionId = SESSION_ID, state = state,
        )

        override suspend fun listBots() = BotListResponse(listOf(bot).filterNot { it.state == "archived" })

        override suspend fun archiveBot(botId: String): BotDeletedResponse {
            calls += "archive-bot:$botId"
            if (hold) finishBot.await()
            if (reject) {
                bot = bot.copy(state = "failed", homeChatSessionId = null)
                error("fixture: bot archive did not succeed")
            }
            bot = bot.copy(state = "archived")
            return BotDeletedResponse()
        }

        override suspend fun createBot(request: CreateBotRequest) = unused()
        override suspend fun getBot(botId: String) = unused()
        override suspend fun updateBot(botId: String, request: UpdateBotRequest) = unused()
        override suspend fun listBotItems(botId: String) = unused()
        override suspend fun createBotItem(botId: String, request: CreateBotItemRequest): Unit = unused()
        override suspend fun updateBotItem(botId: String, itemId: String, request: UpdateBotItemRequest): Unit = unused()
        override suspend fun commentBotItem(botId: String, itemId: String, request: BotItemCommentRequest): Unit = unused()
        override suspend fun listBotItemEvents(botId: String, itemId: String) = unused()
        override suspend fun getBotNeedsYou(botId: String) = unused()
        override suspend fun listBotWorkers(botId: String) = unused()

        private fun unused(): Nothing = error("This scenario does not use the bot ledger")
    }

    private companion object {
        const val BOT_ID = "release-bot"
        const val BOT_NAME = "Release manager"
        const val CHAT_NAME = "Morning check"
    }
}
