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
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch

/** REST surface for the `/api/bots` endpoints (`HapiApi` implements this). */
interface BotApi {
    suspend fun listBots(): BotListResponse
    suspend fun createBot(request: CreateBotRequest): BotResponse
    suspend fun getBot(botId: String): BotResponse
    suspend fun updateBot(botId: String, request: UpdateBotRequest): BotResponse
    suspend fun archiveBot(botId: String): BotDeletedResponse
    suspend fun listBotItems(botId: String): BotItemListResponse
    suspend fun createBotItem(botId: String, request: CreateBotItemRequest)
    suspend fun updateBotItem(botId: String, itemId: String, request: UpdateBotItemRequest)
    suspend fun commentBotItem(botId: String, itemId: String, request: BotItemCommentRequest)
    suspend fun listBotItemEvents(botId: String, itemId: String): BotItemEventsResponse
    suspend fun getBotNeedsYou(botId: String): NeedsYouResponse
    suspend fun listBotWorkers(botId: String): BotWorkersResponse
}

sealed interface BotListState {
    data object Loading : BotListState
    data object Unsupported : BotListState
    data class Loaded(val bots: List<BotSummary>) : BotListState
    data class Failed(val message: String?) : BotListState
}

fun isBotsUnsupported(error: Throwable): Boolean =
    error is ApiError && error.status == 404 && error.code != "bot_not_found"

fun isBotNotFound(error: Throwable): Boolean =
    error is ApiError && error.status == 404 && error.code == "bot_not_found"

/**
 * Per-hub bot summary & ledger-invalidation store (`web/src/hooks/queries/useBots.ts`).
 */
class BotStore(
    private val api: BotApi,
    private val scope: CoroutineScope,
    private val coalesceDelayMs: Long = 150L,
) {
    private val mutableBots = MutableStateFlow<BotListState>(BotListState.Loading)
    val bots: StateFlow<BotListState> = mutableBots.asStateFlow()

    /** Bumps per `botId` on `bot-items-changed` SSE, once per coalescing window. */
    private val mutableLedgerTicks = MutableStateFlow<Map<String, Long>>(emptyMap())
    val ledgerTicks: StateFlow<Map<String, Long>> = mutableLedgerTicks.asStateFlow()

    /**
     * The ledger window's pending work (web `queueBotLedgerInvalidation`): which
     * bots changed, and which item's log each change named. Guarded by
     * [ledgerLock] — both SSE pipes deliver the same event.
     */
    private val ledgerLock = Any()
    private val pendingLedgerBots = mutableSetOf<String>()
    private val pendingItemIds = mutableMapOf<String, MutableSet<String>>()

    /** Item ids the tick last published for each bot, until the open ledger takes them. */
    private val tickItemIds = mutableMapOf<String, Set<String>>()

    private var scheduledJob: Job? = null
    private var refreshJob: Job? = null
    private var ledgerJob: Job? = null

    suspend fun refresh() {
        try {
            val response = api.listBots()
            mutableBots.value = BotListState.Loaded(response.bots)
        } catch (cancellation: CancellationException) {
            throw cancellation
        } catch (error: Exception) {
            if (isBotsUnsupported(error)) {
                mutableBots.value = BotListState.Unsupported
            } else if (mutableBots.value !is BotListState.Loaded) {
                mutableBots.value = BotListState.Failed(error.message)
            }
        }
    }

    /** Coalesces bursts from dual global+session SSE pipes (`BOT_INVALIDATION_DELAY_MS = 150`). */
    fun scheduleRefresh() {
        if (scheduledJob?.isActive == true) return
        scheduledJob = scope.launch {
            delay(coalesceDelayMs)
            refreshNow()
        }
    }

    fun refreshNow() {
        if (refreshJob?.isActive == true) return
        refreshJob = scope.launch { refresh() }
    }

    /**
     * A bot's ledger changed (`bot-items-changed`), naming the item whose log
     * moved when the change is one ([itemId]; web `queueBotLedgerInvalidation`).
     * Bursts are coalesced over [coalesceDelayMs]: both SSE pipes deliver the
     * same event, and one change arrives as a burst.
     */
    fun notifyLedgerChanged(botId: String, itemId: String? = null) {
        synchronized(ledgerLock) {
            pendingLedgerBots += botId
            if (itemId != null) pendingItemIds.getOrPut(botId) { linkedSetOf() } += itemId
            if (ledgerJob?.isActive == true) return
            ledgerJob = scope.launch {
                delay(coalesceDelayMs)
                flushLedgerTicks()
            }
        }
    }

    /**
     * Publishes what the ledger window accumulated now (web
     * `flushBotInvalidations`): one tick per changed bot, and the item ids it
     * named for the open ledger to refetch. A bot-level change names none.
     */
    fun flushLedgerTicks() {
        synchronized(ledgerLock) {
            if (pendingLedgerBots.isEmpty()) return
            val current = mutableLedgerTicks.value
            mutableLedgerTicks.value = current + pendingLedgerBots.associateWith { (current[it] ?: 0L) + 1L }
            pendingLedgerBots.forEach { botId -> tickItemIds[botId] = pendingItemIds[botId]?.toSet() ?: emptySet() }
            pendingLedgerBots.clear()
            pendingItemIds.clear()
            ledgerJob = null
        }
    }

    /**
     * The item ids the last tick for [botId] named, taken once: the open ledger
     * refetches exactly those logs (web `ledgerItemIds`). Empty when the change
     * was the bot's or its lists', not one item's log.
     */
    fun takeLedgerItemIds(botId: String): Set<String> = synchronized(ledgerLock) {
        tickItemIds.remove(botId) ?: emptySet()
    }

    suspend fun createBot(request: CreateBotRequest): BotSummary {
        val created = api.createBot(request).bot
        mutableBots.update { state ->
            when (state) {
                is BotListState.Loaded -> BotListState.Loaded(upsert(state.bots, created))
                else -> BotListState.Loaded(listOf(created))
            }
        }
        return created
    }

    suspend fun updateBot(botId: String, request: UpdateBotRequest): BotSummary {
        val updated = api.updateBot(botId, request).bot
        mutableBots.update { state ->
            if (state is BotListState.Loaded) BotListState.Loaded(upsert(state.bots, updated)) else state
        }
        return updated
    }

    suspend fun archiveBot(botId: String) {
        api.archiveBot(botId)
        mutableBots.update { state ->
            if (state is BotListState.Loaded) {
                BotListState.Loaded(state.bots.filterNot { it.id == botId })
            } else {
                state
            }
        }
        scheduleRefresh()
    }

    private fun upsert(list: List<BotSummary>, bot: BotSummary): List<BotSummary> =
        if (list.any { it.id == bot.id }) list.map { if (it.id == bot.id) bot else it } else list + bot
}
