package app.hapi.companion.feature.chat

import app.hapi.data.store.BotApi
import app.hapi.data.store.BotStore
import app.hapi.data.store.isBotNotFound
import app.hapi.protocol.wire.BotItem
import app.hapi.protocol.wire.BotItemCommentRequest
import app.hapi.protocol.wire.BotItemEvent
import app.hapi.protocol.wire.BotItemTab
import app.hapi.protocol.wire.BotSummary
import app.hapi.protocol.wire.BotWorker
import app.hapi.protocol.wire.CreateBotItemRequest
import app.hapi.protocol.wire.NeedsYouEntry
import app.hapi.protocol.wire.OptionalField
import app.hapi.protocol.wire.UpdateBotItemRequest
import app.hapi.protocol.wire.UpdateBotRequest
import kotlin.coroutines.cancellation.CancellationException
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

/** Gateway for a single bot's ledger operations (`BotApi` + `BotStore`). */
interface BotLedgerGateway {
    suspend fun getBot(botId: String): BotSummary
    suspend fun updatePaused(botId: String, paused: Boolean): BotSummary
    suspend fun archiveBot(botId: String)
    suspend fun listItems(botId: String): List<BotItem>
    suspend fun createItem(botId: String, request: CreateBotItemRequest)
    suspend fun updateItem(botId: String, itemId: String, request: UpdateBotItemRequest)
    suspend fun commentItem(botId: String, itemId: String, text: String)
    suspend fun listItemEvents(botId: String, itemId: String): List<BotItemEvent>
    suspend fun getNeedsYou(botId: String): List<NeedsYouEntry>
    suspend fun listWorkers(botId: String): List<BotWorker>

    /**
     * The item ids the ledger tick for [botId] named, taken once (web
     * `ledgerItemIds`): only those logs are read again. A bot-level change
     * names none.
     */
    fun takeLedgerItemIds(botId: String): Set<String> = emptySet()
}

class HubBotLedgerGateway(
    private val api: BotApi,
    private val botStore: BotStore? = null,
    private val ioDispatcher: CoroutineDispatcher = Dispatchers.IO,
) : BotLedgerGateway {
    // OkHttp awaits the headers asynchronously, but reading and decoding the body can block.
    override suspend fun getBot(botId: String): BotSummary = withContext(ioDispatcher) { api.getBot(botId).bot }

    override suspend fun updatePaused(botId: String, paused: Boolean): BotSummary = withContext(ioDispatcher) {
        if (botStore != null) {
            botStore.updateBot(botId, UpdateBotRequest(paused = paused))
        } else {
            api.updateBot(botId, UpdateBotRequest(paused = paused)).bot
        }
    }

    override suspend fun archiveBot(botId: String): Unit = withContext(ioDispatcher) {
        if (botStore != null) botStore.archiveBot(botId) else api.archiveBot(botId)
    }

    override suspend fun listItems(botId: String): List<BotItem> = withContext(ioDispatcher) { api.listBotItems(botId).items }

    override suspend fun createItem(botId: String, request: CreateBotItemRequest): Unit = withContext(ioDispatcher) {
        api.createBotItem(botId, request)
        botStore?.scheduleRefresh()
    }

    override suspend fun updateItem(botId: String, itemId: String, request: UpdateBotItemRequest): Unit = withContext(ioDispatcher) {
        api.updateBotItem(botId, itemId, request)
        botStore?.scheduleRefresh()
    }

    override suspend fun commentItem(botId: String, itemId: String, text: String): Unit = withContext(ioDispatcher) {
        api.commentBotItem(botId, itemId, BotItemCommentRequest(text = text))
        botStore?.scheduleRefresh()
    }

    override suspend fun listItemEvents(botId: String, itemId: String): List<BotItemEvent> =
        withContext(ioDispatcher) { api.listBotItemEvents(botId, itemId).events }

    override suspend fun getNeedsYou(botId: String): List<NeedsYouEntry> =
        withContext(ioDispatcher) { api.getBotNeedsYou(botId).entries }

    override suspend fun listWorkers(botId: String): List<BotWorker> =
        withContext(ioDispatcher) { api.listBotWorkers(botId).workers }

    override fun takeLedgerItemIds(botId: String): Set<String> = botStore?.takeLedgerItemIds(botId).orEmpty()
}

data class LedgerActionErrorUi(
    val text: String?,
    val itemId: String? = null,
    val number: Int? = null,
    val title: String? = null,
)

data class BotItemEventsUi(
    val events: List<BotItemEvent> = emptyList(),
    val loading: Boolean = false,
    val error: String? = null,
    val failed: Boolean = false,
)

data class BotLedgerUiState(
    val bot: BotSummary? = null,
    val needsYou: List<NeedsYouEntry> = emptyList(),
    val items: List<BotItem> = emptyList(),
    val workers: List<BotWorker> = emptyList(),
    val eventsByItem: Map<String, BotItemEventsUi> = emptyMap(),
    val loading: Boolean = true,
    val loadFailed: Boolean = false,
    val loadError: String? = null,
    val notFound: Boolean = false,
    val activeTab: BotItemTab = BotItemTab.NEEDS_YOU,
    val addingItem: Boolean = false,
    val creatingItem: Boolean = false,
    val drafts: Map<String, String> = emptyMap(),
    val pendingComments: Set<String> = emptySet(),
    val busyItems: Set<String> = emptySet(),
    val pauseBusy: Boolean = false,
    val pauseError: String? = null,
    val archiveBusy: Boolean = false,
    val actionError: LedgerActionErrorUi? = null,
    val hasLoadedSnapshot: Boolean = false,
)

class BotLedgerViewModel(
    val botId: String,
    private val gateway: BotLedgerGateway,
    private val scope: CoroutineScope,
    initialBot: BotSummary? = null,
) {
    private val mutableState = MutableStateFlow(BotLedgerUiState(bot = initialBot?.takeIf { it.id == botId }))
    val state: StateFlow<BotLedgerUiState> = mutableState.asStateFlow()

    // The chat scope and Compose callers can run on different dispatchers. Only
    // state transitions share this lock; no gateway call runs under it.
    private val stateLock = Any()
    private var latestReadId = 0L
    private var botRevision = 0L
    private var lastStoreBot = mutableState.value.bot
    private var confirmedItems = emptyList<BotItem>()
    private val pendingPatches = mutableMapOf<String, UpdateBotItemRequest>()
    private val itemEventReads = mutableMapOf<String, Any>()

    fun seedBot(summary: BotSummary?) {
        if (summary == null || summary.id != botId) return
        synchronized(stateLock) {
            // Do not let a repeated list seed overwrite a fresher ledger GET.
            if (summary == lastStoreBot || !summary.isAtLeastAsNewAs(mutableState.value.bot)) return
            lastStoreBot = summary
            botRevision++
            mutableState.update { it.copy(bot = summary) }
        }
    }

    fun setTab(tab: BotItemTab) {
        mutableState.update { it.copy(activeTab = tab, actionError = null) }
    }

    fun setAddingItem(adding: Boolean) {
        mutableState.update { it.copy(addingItem = adding) }
    }

    fun setDraft(key: String, text: String) {
        mutableState.update { cur ->
            val next = cur.drafts.toMutableMap()
            if (text.isEmpty()) next.remove(key) else next[key] = text
            cur.copy(drafts = next)
        }
    }

    fun dismissActionError() {
        mutableState.update { it.copy(actionError = null) }
    }

    fun refresh(showLoading: Boolean = false) {
        scope.launch { refreshNow(showLoading = showLoading) }
    }

    /**
     * A ledger tick (`bot-items-changed`): the snapshot is read again, and so is
     * the log of every item the event named that the sheet already shows (web
     * `queueBotLedgerInvalidation`). The optimistic patches stay on
     * [itemsWithPendingPatches], so a tick neither drops nor re-applies them.
     */
    suspend fun onLedgerTick(showLoading: Boolean = false) {
        val openItems = synchronized(stateLock) { mutableState.value.eventsByItem.keys.toSet() }
        gateway.takeLedgerItemIds(botId).forEach { itemId -> if (itemId in openItems) loadItemEvents(itemId) }
        refreshNow(showLoading = showLoading)
    }

    suspend fun refreshNow(showLoading: Boolean = false) {
        readSnapshot(synchronized(stateLock) { beginReadLocked(clearError = showLoading) })
    }

    private data class LedgerRead(val id: Long, val botRevision: Long)

    // Assign the authority before starting I/O. A successful PATCH also starts
    // its read here, under the same lock as its local commit.
    private fun beginReadLocked(clearError: Boolean = false): LedgerRead {
        val read = LedgerRead(++latestReadId, botRevision)
        mutableState.update {
            if (clearError) it.copy(loading = true, loadFailed = false, loadError = null)
            else it.copy(loading = true)
        }
        return read
    }

    private inline fun forCurrentRead(read: LedgerRead, commit: () -> Unit) {
        synchronized(stateLock) { if (read.id == latestReadId) commit() }
    }

    private suspend fun readSnapshot(read: LedgerRead) {
        try {
            val (bot, needsYou, items, workers) = coroutineScope {
                val b = async { gateway.getBot(botId) }
                val n = async { gateway.getNeedsYou(botId) }
                val i = async { gateway.listItems(botId) }
                val w = async { gateway.listWorkers(botId) }
                Quad(b.await(), n.await(), i.await(), w.await())
            }
            forCurrentRead(read) {
                confirmedItems = items
                val displayItems = itemsWithPendingPatches()
                mutableState.update { cur ->
                    // A same-version GET already in flight must not revert a pause
                    // write or a summary received from the hub's bot list via SSE.
                    val currentBot = cur.bot
                    val useReadBot = currentBot == null || bot.updatedAt > currentBot.updatedAt ||
                        (bot.updatedAt == currentBot.updatedAt && read.botRevision == botRevision)
                    cur.copy(
                        bot = if (useReadBot) bot else currentBot,
                        needsYou = needsYou,
                        items = displayItems,
                        workers = workers,
                        loading = false,
                        loadFailed = false,
                        loadError = null,
                        notFound = false,
                        hasLoadedSnapshot = true,
                    )
                }
            }
        } catch (c: CancellationException) {
            forCurrentRead(read) { mutableState.update { it.copy(loading = false) } }
            throw c
        } catch (e: Exception) {
            forCurrentRead(read) {
                val gone = isBotNotFound(e)
                mutableState.update {
                    it.copy(
                        loading = false,
                        loadFailed = !gone,
                        loadError = if (gone) null else e.message?.takeIf { m -> m.isNotBlank() },
                        notFound = gone,
                    )
                }
            }
        }
    }

    fun loadItemEvents(itemId: String) {
        scope.launch {
            val read = Any()
            synchronized(stateLock) {
                itemEventReads[itemId] = read
                updateItemEvents(itemId) { it.copy(loading = true, failed = false, error = null) }
            }
            try {
                val events = gateway.listItemEvents(botId, itemId)
                finishItemEventsRead(itemId, read) { BotItemEventsUi(events = events) }
            } catch (c: CancellationException) {
                finishItemEventsRead(itemId, read) { it.copy(loading = false) }
                throw c
            } catch (e: Exception) {
                finishItemEventsRead(itemId, read) {
                    it.copy(loading = false, failed = true, error = e.message?.takeIf { m -> m.isNotBlank() })
                }
            }
        }
    }

    private fun finishItemEventsRead(itemId: String, read: Any, update: (BotItemEventsUi) -> BotItemEventsUi) {
        synchronized(stateLock) {
            if (itemEventReads[itemId] !== read) return
            itemEventReads.remove(itemId)
            updateItemEvents(itemId, update)
        }
    }

    private fun updateItemEvents(itemId: String, update: (BotItemEventsUi) -> BotItemEventsUi) {
        mutableState.update { cur ->
            val prev = cur.eventsByItem[itemId] ?: BotItemEventsUi()
            cur.copy(eventsByItem = cur.eventsByItem + (itemId to update(prev)))
        }
    }

    fun togglePaused() {
        scope.launch {
            val nextPaused = synchronized(stateLock) {
                val cur = mutableState.value
                val bot = cur.bot ?: return@launch
                if (cur.pauseBusy) return@launch
                mutableState.update { it.copy(pauseBusy = true, pauseError = null) }
                bot.state != "paused"
            }
            try {
                val updated = gateway.updatePaused(botId, nextPaused)
                synchronized(stateLock) {
                    botRevision++
                    mutableState.update { cur ->
                        if (updated.isAtLeastAsNewAs(cur.bot)) cur.copy(bot = updated) else cur
                    }
                }
            } catch (c: CancellationException) {
                throw c
            } catch (e: Exception) {
                mutableState.update { it.copy(pauseError = e.message?.takeIf { m -> m.isNotBlank() } ?: "") }
            } finally {
                mutableState.update { it.copy(pauseBusy = false) }
            }
        }
    }

    private fun BotSummary.isAtLeastAsNewAs(other: BotSummary?): Boolean =
        other == null || updatedAt >= other.updatedAt

    // Optimism can remove the calling row from composition. It awaits a child
    // of the chat lifetime, not its own child; losing the waiter cannot lose a
    // confirmed write. Capture failures so an ordinary parent Job is safe too.
    private suspend fun <T> inLedgerScope(write: suspend () -> T): T =
        scope.async { runCatching { write() } }.await().getOrThrow()

    suspend fun archiveBot(): Unit = inLedgerScope {
        synchronized(stateLock) {
            if (mutableState.value.archiveBusy) return@inLedgerScope
            mutableState.update { it.copy(archiveBusy = true) }
        }
        try {
            gateway.archiveBot(botId)
        } finally {
            mutableState.update { it.copy(archiveBusy = false) }
        }
    }

    suspend fun createItem(title: String, detail: String?): Unit = inLedgerScope {
        synchronized(stateLock) {
            if (mutableState.value.creatingItem) return@inLedgerScope
            mutableState.update { it.copy(creatingItem = true) }
        }
        var created = false
        try {
            gateway.createItem(
                botId,
                CreateBotItemRequest(
                    title = title.trim(),
                    detail = detail?.trim()?.takeIf { it.isNotEmpty() },
                ),
            )
            created = true
            refreshNow()
        } finally {
            // The sheet awaiting this may already be closed. Clear its form
            // only after the write succeeds, even if reconciliation fails.
            mutableState.update {
                if (created) {
                    it.copy(
                        creatingItem = false,
                        addingItem = false,
                        drafts = it.drafts - NEW_ITEM_TITLE_DRAFT_ID - NEW_ITEM_DETAIL_DRAFT_ID,
                    )
                } else {
                    it.copy(creatingItem = false)
                }
            }
        }
    }

    suspend fun patchItem(itemId: String, request: UpdateBotItemRequest): Boolean = inLedgerScope {
        val targetItem = synchronized(stateLock) {
            val cur = mutableState.value
            if (itemId in cur.busyItems || itemId in cur.pendingComments) return@inLedgerScope false
            val target = confirmedItems.firstOrNull { it.id == itemId }
            pendingPatches[itemId] = request
            val optimistic = itemsWithPendingPatches()
            mutableState.update {
                it.copy(items = optimistic, busyItems = it.busyItems + itemId, actionError = null)
            }
            target
        }
        var failure: LedgerActionErrorUi? = null
        try {
            try {
                gateway.updateItem(botId, itemId, request)
            } catch (c: CancellationException) {
                throw c
            } catch (e: Exception) {
                failure = LedgerActionErrorUi(
                    text = e.message?.takeIf { it.isNotBlank() },
                    itemId = itemId,
                    number = targetItem?.number,
                    title = targetItem?.title,
                )
                return@inLedgerScope false
            }

            val read = synchronized(stateLock) {
                // PATCH returns no item. Keep only the fields we optimistically
                // changed until the server read can reconcile the full snapshot.
                confirmedItems = confirmedItems.map { if (it.id == itemId) it.withPatch(request) else it }
                pendingPatches.remove(itemId)
                beginReadLocked()
            }
            readSnapshot(read)
            true
        } finally {
            synchronized(stateLock) {
                // On failure or transport cancellation drop this overlay only.
                // This preserves any other patch and any concurrent server read.
                pendingPatches.remove(itemId)
                val displayItems = itemsWithPendingPatches()
                mutableState.update {
                    it.copy(items = displayItems, busyItems = it.busyItems - itemId, actionError = failure ?: it.actionError)
                }
            }
        }
    }

    private fun itemsWithPendingPatches(): List<BotItem> =
        if (pendingPatches.isEmpty()) confirmedItems else confirmedItems.map { item ->
            pendingPatches[item.id]?.let { item.withPatch(it) } ?: item
        }

    private fun BotItem.withPatch(request: UpdateBotItemRequest): BotItem = copy(
        status = request.status ?: status,
        snoozedUntil = when (val snooze = request.snoozedUntil) {
            OptionalField.Absent -> snoozedUntil
            is OptionalField.Present -> snooze.value
        },
    )

    suspend fun commentItem(itemId: String, text: String): String? = inLedgerScope {
        synchronized(stateLock) {
            val cur = mutableState.value
            if (itemId in cur.pendingComments) return@inLedgerScope null
            if (itemId in cur.busyItems) return@inLedgerScope ""
            mutableState.update { it.copy(pendingComments = it.pendingComments + itemId) }
        }
        try {
            gateway.commentItem(botId, itemId, text.trim())
            setDraft(itemId, "")
            refreshNow()
            if (itemId in mutableState.value.eventsByItem) loadItemEvents(itemId)
            null
        } catch (c: CancellationException) {
            throw c
        } catch (e: Exception) {
            e.message?.takeIf { m -> m.isNotBlank() } ?: ""
        } finally {
            mutableState.update { it.copy(pendingComments = it.pendingComments - itemId) }
        }
    }

    private data class Quad<A, B, C, D>(val first: A, val second: B, val third: C, val fourth: D)

    companion object {
        const val NEW_ITEM_TITLE_DRAFT_ID = "new-item:title"
        const val NEW_ITEM_DETAIL_DRAFT_ID = "new-item:detail"
    }
}
