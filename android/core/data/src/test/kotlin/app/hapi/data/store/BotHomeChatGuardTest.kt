package app.hapi.data.store

import app.hapi.data.api.ApiError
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
import app.hapi.protocol.wire.NeedsYouResponse
import app.hapi.protocol.wire.UpdateBotItemRequest
import app.hapi.protocol.wire.UpdateBotRequest
import kotlin.coroutines.cancellation.CancellationException
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertIs
import kotlin.test.assertNull
import kotlin.test.assertSame
import kotlin.test.assertTrue
import kotlin.test.fail
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.runBlocking

private class FakeGuardBotApi : BotApi {
    var listed: List<BotSummary> = emptyList()
    val archivedIds = mutableListOf<String>()
    var archiveFailure: Exception? = null
    var listFailure: Exception? = null

    override suspend fun listBots(): BotListResponse {
        listFailure?.let { throw it }
        return BotListResponse(listed)
    }
    override suspend fun createBot(request: CreateBotRequest): BotResponse = error("not scripted")
    override suspend fun getBot(botId: String): BotResponse = error("not scripted")
    override suspend fun updateBot(botId: String, request: UpdateBotRequest): BotResponse = error("not scripted")
    override suspend fun archiveBot(botId: String): BotDeletedResponse {
        archiveFailure?.let { throw it }
        archivedIds += botId
        // A hub that answers the list as it stands: an archived bot is gone from it.
        listed = listed.filterNot { it.id == botId }
        return BotDeletedResponse(ok = true)
    }
    override suspend fun listBotItems(botId: String): BotItemListResponse = error("not scripted")
    override suspend fun createBotItem(botId: String, request: CreateBotItemRequest) = error("not scripted")
    override suspend fun updateBotItem(botId: String, itemId: String, request: UpdateBotItemRequest) = error("not scripted")
    override suspend fun commentBotItem(botId: String, itemId: String, request: BotItemCommentRequest) = error("not scripted")
    override suspend fun listBotItemEvents(botId: String, itemId: String): BotItemEventsResponse = error("not scripted")
    override suspend fun getBotNeedsYou(botId: String): NeedsYouResponse = error("not scripted")
    override suspend fun listBotWorkers(botId: String): BotWorkersResponse = error("not scripted")
}

private fun guardBot(
    id: String = "b1",
    name: String = "Release manager",
    homeChatSessionId: String? = "home-1",
    state: String = "active",
): BotSummary = BotSummary(
    id = id,
    name = name,
    machineId = "m1",
    homeDir = "~/.hapi/bots/release-manager",
    agent = "claude",
    homeChatSessionId = homeChatSessionId,
    state = state,
)

class BotHomeChatGuardTest {
    private fun store(
        api: FakeGuardBotApi,
        scope: CoroutineScope = CoroutineScope(SupervisorJob() + Dispatchers.Unconfined),
    ): BotStore = BotStore(api, scope, coalesceDelayMs = 0L)

    // ------------------------------------------------------- owningBot --

    @Test
    fun `owningBot names the live bot whose home chat the session is, and nobody else`(): Unit = runBlocking {
        val api = FakeGuardBotApi().apply {
            listed = listOf(
                guardBot(),
                guardBot(id = "b2", name = "Broken", homeChatSessionId = "home-dead", state = "failed"),
            )
        }
        val botStore = store(api)
        botStore.refresh()
        val guard = BotHomeChatGuard(botStore)

        assertSame(assertIs<BotListState.Loaded>(botStore.bots.value).bots.first(), guard.owningBot("home-1"))
        assertNull(guard.owningBot("some-other-session"))
        // A failed bot no longer lives anywhere: what was its conversation is an ordinary session now.
        assertNull(guard.owningBot("home-dead"))
    }

    @Test
    fun `an archived-state bot no longer lives anywhere either`(): Unit = runBlocking {
        val api = FakeGuardBotApi().apply {
            listed = listOf(guardBot(id = "b3", homeChatSessionId = "home-arch", state = "archived"))
        }
        val botStore = store(api)
        botStore.refresh()

        assertNull(BotHomeChatGuard(botStore).owningBot("home-arch"))
    }

    @Test
    fun `nobody is linked while the bot list has not answered, or is unsupported, or unwired`(): Unit = runBlocking {
        val loading = BotHomeChatGuard(store(FakeGuardBotApi().apply { listed = listOf(guardBot()) }))
        assertNull(loading.owningBot("home-1"))

        // A hub without the bots surface (404 that is not bot_not_found).
        val unsupportedApi = FakeGuardBotApi().apply {
            listFailure = ApiError(status = 404, message = "Not Found", code = null)
        }
        val unsupported = store(unsupportedApi)
        unsupported.refresh()
        assertNull(BotHomeChatGuard(unsupported).owningBot("home-1"))

        assertNull(BotHomeChatGuard(null).owningBot("home-1"))
    }

    // ----------------------------------------------- archiveAfterRemoval --

    @Test
    fun `no linked bot means nothing is asked of the hub`(): Unit = runBlocking {
        val api = FakeGuardBotApi().apply { listed = listOf(guardBot()) }
        val botStore = store(api)
        botStore.refresh()
        val guard = BotHomeChatGuard(botStore)

        val outcome = guard.archiveAfterRemoval(guard.owningBot("some-other-session"))
        assertEquals(BotArchiveAfterRemoval.NotLinked, outcome)
        assertTrue(api.archivedIds.isEmpty())

        assertEquals(BotArchiveAfterRemoval.NotLinked, BotHomeChatGuard(null).archiveAfterRemoval(guardBot()))
        assertTrue(api.archivedIds.isEmpty())
    }

    @Test
    fun `a linked bot is archived once its conversation is gone, and leaves the shared list`(): Unit = runBlocking {
        val api = FakeGuardBotApi().apply { listed = listOf(guardBot()) }
        val botStore = store(api)
        botStore.refresh()
        val guard = BotHomeChatGuard(botStore)

        assertEquals(BotArchiveAfterRemoval.Archived, guard.archiveAfterRemoval(guard.owningBot("home-1")))
        assertEquals(listOf("b1"), api.archivedIds)
        assertTrue(assertIs<BotListState.Loaded>(botStore.bots.value).bots.isEmpty())
    }

    @Test
    fun `a refusal is an outcome, not an exception, and the bot stays listed`(): Unit = runBlocking {
        val api = FakeGuardBotApi().apply {
            listed = listOf(guardBot())
            archiveFailure = RuntimeException("bot is busy")
        }
        val botStore = store(api)
        botStore.refresh()
        val guard = BotHomeChatGuard(botStore)

        val outcome = guard.archiveAfterRemoval(guard.owningBot("home-1"))
        val refused = assertIs<BotArchiveAfterRemoval.Refused>(outcome)
        assertEquals("Release manager", refused.bot.name)
        // Still listed: the hub shows it as failed, and its row offers the archive.
        assertEquals(listOf("b1"), assertIs<BotListState.Loaded>(botStore.bots.value).bots.map { it.id })
    }

    @Test
    fun `cancellation keeps flowing`(): Unit = runBlocking {
        val api = FakeGuardBotApi().apply {
            listed = listOf(guardBot())
            archiveFailure = CancellationException("scope closed")
        }
        val botStore = store(api)
        botStore.refresh()
        val guard = BotHomeChatGuard(botStore)

        try {
            guard.archiveAfterRemoval(guard.owningBot("home-1"))
            fail("expected the cancellation to flow through")
        } catch (expected: CancellationException) {
        }
    }
}
