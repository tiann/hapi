package app.hapi.companion.feature.chat

import app.hapi.protocol.wire.BotItem
import app.hapi.protocol.wire.BotItemEvent
import app.hapi.protocol.wire.BotSummary
import app.hapi.protocol.wire.BotWorker
import app.hapi.protocol.wire.CreateBotItemRequest
import app.hapi.protocol.wire.NeedsYouEntry
import app.hapi.protocol.wire.UpdateBotItemRequest
import java.io.IOException
import kotlin.coroutines.cancellation.CancellationException
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.runTest

class BotLedgerStateTest {
    @Test
    fun `the optimistic move survives cancellation of the row waiting for it`() = runTest {
        val gateway = Gateway(itemA)
        val started = CompletableDeferred<Unit>()
        val release = CompletableDeferred<Unit>()
        gateway.beforePatch = { _, _ ->
            started.complete(Unit)
            release.await()
        }
        val vm = BotLedgerViewModel(bot.id, gateway, backgroundScope, initialBot = bot)
        vm.refreshNow()

        val row = launch { vm.patchItem(itemA.id, markDone) }
        started.await()
        assertEquals("done", vm.state.value.items.single().status)
        row.cancelAndJoin()
        assertEquals(setOf(itemA.id), vm.state.value.busyItems)
        assertEquals("working", gateway.items.single().status)

        release.complete(Unit)
        val settled = vm.state.first { it.busyItems.isEmpty() }
        assertEquals("done", gateway.items.single().status)
        assertEquals("done", settled.items.single().status)
        assertNull(settled.actionError)
    }

    @Test
    fun `a rejected patch drops only its overlay and retains newer server fields and other writes`() = runTest {
        val gateway = Gateway(itemA, itemB)
        val started = CompletableDeferred<Unit>()
        val reject = CompletableDeferred<Unit>()
        gateway.beforePatch = { id, _ ->
            if (id == itemA.id) {
                started.complete(Unit)
                reject.await()
            }
        }
        val vm = BotLedgerViewModel(bot.id, gateway, backgroundScope)
        vm.refreshNow()

        val first = async { vm.patchItem(itemA.id, markDone) }
        started.await()
        assertFalse(vm.patchItem(itemA.id, UpdateBotItemRequest(status = "canceled")))
        val serverEditedA = itemA.copy(title = "Renamed on the hub", status = "waiting")
        gateway.items = listOf(serverEditedA, itemB)
        assertTrue(vm.patchItem(itemB.id, markDone))
        assertEquals(listOf(serverEditedA.copy(status = "done"), itemB.copy(status = "done")), vm.state.value.items)

        reject.completeExceptionally(IOException("Patch rejected"))
        assertFalse(first.await())
        assertEquals(listOf(serverEditedA, itemB.copy(status = "done")), vm.state.value.items)
        assertEquals(listOf(itemA.id, itemB.id), gateway.patchCalls)
        assertTrue(vm.state.value.busyItems.isEmpty())
        assertEquals(LedgerActionErrorUi("Patch rejected", itemA.id, itemA.number, itemA.title), vm.state.value.actionError)
    }

    @Test
    fun `a read that started before a successful write cannot replace the reconciled snapshot`() = runTest {
        val gateway = Gateway(itemA)
        val vm = BotLedgerViewModel(bot.id, gateway, backgroundScope)
        vm.refreshNow()
        val started = CompletableDeferred<Unit>()
        val releaseOldRead = CompletableDeferred<Unit>()
        var reads = 0
        gateway.readItems = {
            val snapshot = gateway.items
            if (++reads == 1) {
                started.complete(Unit)
                releaseOldRead.await()
            }
            snapshot
        }

        val old = launch { vm.refreshNow() }
        started.await()
        assertTrue(vm.patchItem(itemA.id, markDone))
        assertEquals("done", vm.state.value.items.single().status)
        releaseOldRead.complete(Unit)
        old.join()

        assertEquals("done", vm.state.value.items.single().status)
        assertFalse(vm.state.value.loading)
        assertFalse(vm.state.value.loadFailed)
    }

    @Test
    fun `SSE summaries update pause and resume even with a same-version GET in flight`() = runTest {
        val gateway = Gateway()
        val vm = BotLedgerViewModel(bot.id, gateway, backgroundScope, initialBot = bot)
        val started = CompletableDeferred<Unit>()
        val releaseOldRead = CompletableDeferred<Unit>()
        gateway.readBot = {
            started.complete(Unit)
            releaseOldRead.await()
            bot
        }
        val old = launch { vm.refreshNow() }
        started.await()
        val paused = bot.copy(state = "paused")
        vm.seedBot(paused)
        releaseOldRead.complete(Unit)
        old.join()
        assertEquals(paused, vm.state.value.bot)

        val resumed = bot.copy(updatedAt = bot.updatedAt + 1)
        vm.seedBot(resumed)
        vm.seedBot(paused)
        assertEquals(resumed, vm.state.value.bot)
    }

    @Test
    fun `cold failure can retry and a warm failure keeps the last snapshot and confirmed edits`() = runTest {
        val gateway = Gateway(itemA)
        val vm = BotLedgerViewModel(bot.id, gateway, backgroundScope, initialBot = bot)
        gateway.readItems = { throw IOException("Cold failure") }
        vm.refreshNow()
        val cold = vm.state.value
        assertFalse(cold.hasLoadedSnapshot)
        assertFalse(cold.loading)
        assertTrue(cold.loadFailed)
        assertEquals("Cold failure", cold.loadError)

        val started = CompletableDeferred<Unit>()
        val releaseRetry = CompletableDeferred<Unit>()
        gateway.readItems = {
            started.complete(Unit)
            releaseRetry.await()
            gateway.items
        }
        vm.refresh(showLoading = true)
        started.await()
        assertTrue(vm.state.value.loading)
        assertNull(vm.state.value.loadError)
        releaseRetry.complete(Unit)
        val loaded = vm.state.first { it.hasLoadedSnapshot }
        assertFalse(loaded.loading)
        assertFalse(loaded.loadFailed)
        assertEquals(listOf(itemA), loaded.items)

        gateway.readItems = { throw IOException("Warm failure") }
        assertTrue(vm.patchItem(itemA.id, markDone))
        val warm = vm.state.value
        assertTrue(warm.hasLoadedSnapshot)
        assertTrue(warm.loadFailed)
        assertFalse(warm.loading)
        assertEquals("Warm failure", warm.loadError)
        assertEquals(listOf(itemA.copy(status = "done")), warm.items)
        assertNull(warm.actionError)
    }

    @Test
    fun `closing the sheet during create still resets the form on success`() = runTest {
        val gateway = Gateway()
        val started = CompletableDeferred<Unit>()
        val release = CompletableDeferred<Unit>()
        gateway.create = { request ->
            started.complete(Unit)
            release.await()
            gateway.items = listOf(itemA.copy(title = request.title))
        }
        val vm = BotLedgerViewModel(bot.id, gateway, backgroundScope)
        vm.setAddingItem(true)
        vm.setDraft(BotLedgerViewModel.NEW_ITEM_TITLE_DRAFT_ID, "  Prepare release  ")
        val sheet = launch { vm.createItem("  Prepare release  ", null) }
        started.await()
        sheet.cancelAndJoin()
        assertTrue(vm.state.value.creatingItem)

        release.complete(Unit)
        val settled = vm.state.first { !it.creatingItem }
        assertFalse(settled.addingItem)
        assertTrue(settled.drafts.isEmpty())
        assertEquals("Prepare release", settled.items.single().title)
    }

    @Test
    fun `a throwing write does not cancel its owner and owner cancellation unwinds a pending patch`() = runTest {
        val owner = Job()
        try {
            val gateway = Gateway(itemA)
            val vm = BotLedgerViewModel(bot.id, gateway, CoroutineScope(coroutineContext + owner))
            vm.refreshNow()
            vm.setAddingItem(true)
            vm.setDraft(BotLedgerViewModel.NEW_ITEM_TITLE_DRAFT_ID, "Example")
            assertFailsWith<IOException> { vm.createItem("Example", null) }
            assertTrue(owner.isActive)
            assertFalse(vm.state.value.creatingItem)
            assertTrue(vm.state.value.addingItem)
            assertEquals("Example", vm.state.value.drafts[BotLedgerViewModel.NEW_ITEM_TITLE_DRAFT_ID])

            val started = CompletableDeferred<Unit>()
            gateway.beforePatch = { _, _ ->
                started.complete(Unit)
                awaitCancellation()
            }
            val waiter = async { vm.patchItem(itemA.id, markDone) }
            started.await()
            owner.cancelAndJoin()
            assertFailsWith<CancellationException> { waiter.await() }
            assertTrue(vm.state.value.busyItems.isEmpty())
            assertEquals(listOf(itemA), vm.state.value.items)
            assertNull(vm.state.value.actionError)
        } finally {
            owner.cancel()
        }
    }

    @Test
    fun `an item ledger tick refreshes that item's log and keeps the pending patch on top`() = runTest {
        val gateway = Gateway(itemA, itemB)
        val vm = BotLedgerViewModel(bot.id, gateway, backgroundScope)
        vm.refreshNow()
        vm.loadItemEvents(itemA.id)
        vm.loadItemEvents(itemB.id)
        vm.state.first { current ->
            current.eventsByItem.keys == setOf(itemA.id, itemB.id) && current.eventsByItem.values.none { it.loading }
        }
        assertEquals(listOf(itemA.id, itemB.id), gateway.eventReads)

        // The hub says item A's log moved while A's patch has not come back yet.
        gateway.itemIds = setOf(itemA.id)
        val started = CompletableDeferred<Unit>()
        val release = CompletableDeferred<Unit>()
        gateway.beforePatch = { _, _ ->
            started.complete(Unit)
            release.await()
        }
        val patch = async { vm.patchItem(itemA.id, markDone) }
        started.await()

        vm.onLedgerTick()
        advanceUntilIdle()

        // Only the item the event named is read again; B's log is left alone.
        assertEquals(listOf(itemA.id, itemB.id, itemA.id), gateway.eventReads)
        // The optimistic patch still rides on top of the older snapshot the tick read.
        assertEquals("done", vm.state.value.items.first { it.id == itemA.id }.status)
        assertTrue(itemA.id in vm.state.value.busyItems)

        release.complete(Unit)
        assertTrue(patch.await())
        assertEquals("done", gateway.items.first { it.id == itemA.id }.status)
        assertTrue(vm.state.value.busyItems.isEmpty())
        assertNull(vm.state.value.actionError)
    }

    private class Gateway(vararg initialItems: BotItem) : BotLedgerGateway {
        var items = initialItems.toList()
        val patchCalls = mutableListOf<String>()
        var readBot: suspend () -> BotSummary = { bot }
        var readItems: suspend () -> List<BotItem> = { items }
        var beforePatch: suspend (String, UpdateBotItemRequest) -> Unit = { _, _ -> }
        var create: suspend (CreateBotItemRequest) -> Unit = { throw IOException("Create rejected") }

        /** The item ids the last ledger tick named (web `ledgerItemIds`). */
        var itemIds: Set<String> = emptySet()

        /** Every item whose log was read, in order. */
        val eventReads = mutableListOf<String>()

        override suspend fun getBot(botId: String) = readBot()
        override suspend fun listItems(botId: String) = readItems()
        override suspend fun getNeedsYou(botId: String) = emptyList<NeedsYouEntry>()
        override suspend fun listWorkers(botId: String) = emptyList<BotWorker>()
        override suspend fun listItemEvents(botId: String, itemId: String): List<BotItemEvent> {
            eventReads += itemId
            return emptyList()
        }
        override fun takeLedgerItemIds(botId: String): Set<String> = itemIds
        override suspend fun createItem(botId: String, request: CreateBotItemRequest) = create(request)
        override suspend fun archiveBot(botId: String) = Unit
        override suspend fun updatePaused(botId: String, paused: Boolean) = bot.copy(state = if (paused) "paused" else "active")
        override suspend fun commentItem(botId: String, itemId: String, text: String) = Unit

        override suspend fun updateItem(botId: String, itemId: String, request: UpdateBotItemRequest) {
            patchCalls += itemId
            beforePatch(itemId, request)
            items = items.map { if (it.id == itemId) it.copy(status = request.status ?: it.status) else it }
        }
    }

    private companion object {
        val bot = BotSummary("bot-id", "Ledger bot", machineId = "machine", homeDir = "/bot", agent = "claude", state = "active", updatedAt = 10)
        val itemA = BotItem("a", bot.id, "home", 1, "Build", status = "working")
        val itemB = BotItem("b", bot.id, "home", 2, "Review", status = "working")
        val markDone = UpdateBotItemRequest(status = "done")
    }
}
