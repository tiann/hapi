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
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertIs
import kotlin.test.assertTrue
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.runBlocking

private class FakeBotApi : BotApi {
    var listResult: suspend () -> BotListResponse = { BotListResponse() }
    var createdBot: BotSummary = BotSummary(
        id = "b1",
        name = "Ops",
        machineId = "m1",
        homeDir = "~/.hapi/bots/ops",
        agent = "claude",
        state = "active",
    )
    var archivedIds = mutableListOf<String>()

    override suspend fun listBots(): BotListResponse = listResult()
    override suspend fun createBot(request: CreateBotRequest): BotResponse = BotResponse(createdBot.copy(name = request.name))
    override suspend fun getBot(botId: String): BotResponse = BotResponse(createdBot)
    override suspend fun updateBot(botId: String, request: UpdateBotRequest): BotResponse =
        BotResponse(createdBot.copy(state = if (request.paused == true) "paused" else "active"))
    override suspend fun archiveBot(botId: String): BotDeletedResponse {
        archivedIds += botId
        return BotDeletedResponse(ok = true)
    }
    override suspend fun listBotItems(botId: String): BotItemListResponse = BotItemListResponse()
    override suspend fun createBotItem(botId: String, request: CreateBotItemRequest) = Unit
    override suspend fun updateBotItem(botId: String, itemId: String, request: UpdateBotItemRequest) = Unit
    override suspend fun commentBotItem(botId: String, itemId: String, request: BotItemCommentRequest) = Unit
    override suspend fun listBotItemEvents(botId: String, itemId: String): BotItemEventsResponse = BotItemEventsResponse()
    override suspend fun getBotNeedsYou(botId: String): NeedsYouResponse = NeedsYouResponse()
    override suspend fun listBotWorkers(botId: String): BotWorkersResponse = BotWorkersResponse()
}

class BotStoreTest {
    @Test
    fun `404 without bot_not_found marks Unsupported`(): Unit = runBlocking {
        val api = FakeBotApi().apply {
            listResult = { throw ApiError(status = 404, message = "Not Found", code = null) }
        }
        val store = BotStore(api, CoroutineScope(SupervisorJob() + Dispatchers.Unconfined))
        store.refresh()
        assertIs<BotListState.Unsupported>(store.bots.value)
    }

    @Test
    fun `create update archive and ledger notification update state`(): Unit = runBlocking {
        val api = FakeBotApi()
        val store = BotStore(api, CoroutineScope(SupervisorJob() + Dispatchers.Unconfined), coalesceDelayMs = 0L)
        store.refresh()
        val loaded = assertIs<BotListState.Loaded>(store.bots.value)
        assertEquals(0, loaded.bots.size)

        val created = store.createBot(CreateBotRequest(name = "Release", machineId = "m1"))
        assertEquals("Release", created.name)
        assertEquals(1, assertIs<BotListState.Loaded>(store.bots.value).bots.size)

        store.updateBot("b1", UpdateBotRequest(paused = true))
        assertEquals("paused", assertIs<BotListState.Loaded>(store.bots.value).bots.single().state)

        store.notifyLedgerChanged("b1", "i1")
        assertEquals(1L, store.ledgerTicks.value["b1"])
        assertEquals(setOf("i1"), store.takeLedgerItemIds("b1"))

        store.archiveBot("b1")
        assertEquals(listOf("b1"), api.archivedIds)
        assertEquals(0, assertIs<BotListState.Loaded>(store.bots.value).bots.size)
    }

    @Test
    fun `a burst of item events raises one tick that names every item it saw`(): Unit = runBlocking {
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Unconfined)
        try {
            // Both SSE pipes deliver the same event and one change arrives as a burst: one tick serves them all.
            val store = BotStore(FakeBotApi(), scope, coalesceDelayMs = 1_000L)
            store.notifyLedgerChanged("b1", "i1")
            store.notifyLedgerChanged("b1", "i2")
            store.notifyLedgerChanged("b2")
            store.flushLedgerTicks()

            assertEquals(1L, store.ledgerTicks.value["b1"])
            assertEquals(1L, store.ledgerTicks.value["b2"])
            assertEquals(setOf("i1", "i2"), store.takeLedgerItemIds("b1"))
            assertTrue(store.takeLedgerItemIds("b1").isEmpty(), "the open ledger takes a tick's items once")
            assertTrue(store.takeLedgerItemIds("b2").isEmpty(), "a bot-level change names no item")
        } finally {
            scope.cancel()
        }
    }
}
