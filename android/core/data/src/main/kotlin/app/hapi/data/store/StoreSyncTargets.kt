package app.hapi.data.store

import app.hapi.data.sse.SseSubscriptionKey
import app.hapi.data.sse.SyncTargets
import app.hapi.protocol.wire.SyncEvent
import kotlin.coroutines.cancellation.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.launch

/**
 * Wires `SyncEventRouter` to the stores, mirroring the scope rules of
 * `web/src/hooks/useSSE.ts`:
 *
 * - session lifecycle events → [SessionListStore.applySessionEvent]; a
 *   `session-removed` additionally clears that session's message window;
 * - `machine-updated` → [MachineListStore.applyMachineEvent];
 * - global-scope message-stream events refresh the session list where the web
 *   invalidates it (`messages-invalidated`, `messages-consumed`,
 *   `message-cancelled`, `scheduled-matured`, and a `message-received`
 *   carrying `scheduledAt` — they all move the hub-computed scheduled/queued
 *   fields the client cannot derive);
 * - message-stream events also reach an **open** [MessageWindowStore]
 *   ([messageWindows], the M2c half): the session pipe ingests everything;
 *   the global pipe performs only queued/optimistic bookkeeping
 *   (`messages-consumed`, `messages-indeterminate`, `messages-requeued`,
 *   `message-cancelled`) — per the web reference it never ingests
 *   `message-received` nor clears the window. A replayable delivery event
 *   routed on both pipes mutates the window only once;
 * - a `gap` handshake verdict triggers the full REST resync, plus — on a
 *   session-scoped pipe — that window's catch-up tail sync.
 *
 * Window deliveries are funneled through an unbounded [Channel] consumed by a
 * single coroutine, so bookkeeping applies in SSE arrival order even though
 * the store calls suspend.
 */
class StoreSyncTargets(
    private val sessions: SessionListStore,
    private val machines: MachineListStore,
    private val scope: CoroutineScope,
    private val messageWindows: MessageWindowStores? = null,
    private val onToastEvent: (SyncEvent.Toast) -> Unit = {},
    /** Handshake hook (subscription id per pipe) — feeds visibility reporting. */
    private val onHandshakeEvent: (SseSubscriptionKey, String?) -> Unit = { _, _ -> },
    /** Resync lifecycle hook (true = started, false = finished) — feeds the Syncing banner. */
    private val onResyncEvent: (Boolean) -> Unit = {},
    /**
     * The sessions' repeat and queue tasks (web `useSessionTasks`): read again on
     * `session-tasks-changed` and after a gap, dropped with a removed session. null ⇒ no
     * task UI (tests without a store).
     */
    private val tasks: SessionTaskStore? = null,
    private val bots: BotStore? = null,
    /**
     * The agy catalogs pickers still hold (`machine-agy-models-updated`, and
     * the full re-read a gap handshake owes them, web `refreshAllAgyCatalogs`).
     * null ⇒ announcements are dropped (tests without a picker).
     */
    private val agyCatalogs: AgyCatalogAnnouncements? = null,
    internal val resyncQueue: GapResyncQueue = GapResyncQueue(scope),
) : SyncTargets {

    private data class WindowDelivery(val scope: SseSubscriptionKey, val event: SyncEvent, val eventId: String? = null)

    private val windowEvents: Channel<WindowDelivery>? =
        if (messageWindows == null) null else Channel(Channel.UNLIMITED)

    /** Numeric Hub ids are ordered within a hub epoch and namespace; opaque ids deduplicate only exact repeats. */
    private data class QueueEventLane(val epochOrEventId: String, val namespaceTag: String? = null)
    private data class QueueEventCursor(val lane: QueueEventLane, val sequence: Long)
    private data class QueueEventTarget(val lane: QueueEventLane, val sessionId: String, val rowId: String)

    private data class AppliedQueueDelivery(
        val latestSequence: Long,
        val consumedSequence: Long? = null,
        val steered: Boolean = false,
        val cancelledSequence: Long? = null,
    ) {
        fun accepts(event: SyncEvent, sequence: Long): Boolean {
            if (cancelledSequence != null && sequence <= cancelledSequence) return false
            return when (event) {
                // An acknowledgement can reach this row after a newer UNKNOWN frame;
                // that frame cannot disprove delivery. A distinct Steer ACK can add its badge.
                is SyncEvent.MessagesConsumed -> consumedSequence == null || sequence > consumedSequence || (event.steered && !steered)
                is SyncEvent.MessageCancelled -> consumedSequence == null
                else -> consumedSequence == null && sequence > latestSequence
            }
        }

        fun record(event: SyncEvent, sequence: Long): AppliedQueueDelivery {
            val latest = maxOf(latestSequence, sequence)
            return when (event) {
                is SyncEvent.MessagesConsumed -> copy(
                    latestSequence = latest,
                    consumedSequence = maxOf(consumedSequence ?: sequence, sequence),
                    steered = steered || event.steered,
                )
                is SyncEvent.MessageCancelled -> AppliedQueueDelivery(latest, cancelledSequence = sequence)
                else -> copy(latestSequence = latest)
            }
        }
    }

    /** Shared across both pipes; read and written only by the window-events consumer. */
    private val appliedQueueCursors = LinkedHashMap<QueueEventTarget, AppliedQueueDelivery>()

    private fun queueEventCursor(eventId: String): QueueEventCursor {
        val parts = eventId.split(':', limit = 4)
        val seq = parts.getOrNull(1)?.toLongOrNull()
        return if (parts.size == 3 && parts[0].isNotEmpty() && parts[2].isNotEmpty() && seq != null && seq >= 0) {
            QueueEventCursor(QueueEventLane(parts[0], parts[2]), seq)
        } else {
            QueueEventCursor(QueueEventLane(eventId), 0)
        }
    }

    init {
        val channel = windowEvents
        val windows = messageWindows
        if (channel != null && windows != null) {
            scope.launch {
                for ((eventScope, event, eventId) in channel) {
                    try {
                        deliverToWindow(windows, eventScope, event, eventId)
                    } catch (cancellation: CancellationException) {
                        throw cancellation
                    } catch (_: Exception) {
                        // A failed tail sync inside onMessageEvent surfaces as
                        // the window's own warning state; keep consuming.
                    }
                }
            }
        }
    }

    override fun onSessionEvent(scope: SseSubscriptionKey, event: SyncEvent) {
        sessions.applySessionEvent(scope, event)
        if (event is SyncEvent.SessionRemoved) {
            windowEvents?.trySend(WindowDelivery(scope, event))
            tasks?.remove(event.sessionId)
        }
    }

    override fun onMachineEvent(scope: SseSubscriptionKey, event: SyncEvent.MachineUpdated) {
        machines.applyMachineEvent(event)
    }

    /** Both pipes deliver the same replayable event, with the same hub event id. */
    override fun onSessionTasksChanged(scope: SseSubscriptionKey, event: SyncEvent.SessionTasksChanged, eventId: String?) {
        tasks?.onTasksChanged(event.sessionId, eventId)
    }

    override fun onMessageEvent(scope: SseSubscriptionKey, event: SyncEvent) =
        onMessageEvent(scope, event, eventId = null)

    override fun onMessageEvent(scope: SseSubscriptionKey, event: SyncEvent, eventId: String?) {
        windowEvents?.trySend(WindowDelivery(scope, event, eventId))

        // Session-list bookkeeping is a global-pipe concern only.
        if (scope !is SseSubscriptionKey.Global) return
        when (event) {
            is SyncEvent.MessagesInvalidated,
            is SyncEvent.MessagesConsumed,
            is SyncEvent.MessagesIndeterminate,
            is SyncEvent.MessagesRequeued,
            is SyncEvent.MessageCancelled,
            is SyncEvent.ScheduledMatured,
            -> sessions.scheduleRefresh()

            is SyncEvent.MessageReceived -> {
                if (event.message.scheduledAt != null) sessions.scheduleRefresh()
            }

            else -> Unit
        }
    }

    override fun onToast(event: SyncEvent.Toast) {
        onToastEvent(event)
    }

    /**
     * Web `applyAgyCatalogAnnouncement` in `useSSE.ts:1263-1265`: the machine's
     * cached listing moved, so every picker showing that machine reads it
     * again. Debounced per machine, and only pickers that are open collect it —
     * an announcement for a machine no form has open asks for nothing.
     */
    override fun onAgyModelsUpdated(machineId: String) {
        agyCatalogs?.announce(machineId)
    }

    override fun onHandshake(scope: SseSubscriptionKey, subscriptionId: String?) {
        onHandshakeEvent(scope, subscriptionId)
    }

    override fun onBotsChanged(scope: SseSubscriptionKey, event: SyncEvent.BotsChanged) {
        bots?.scheduleRefresh()
    }

    /** The item the event names is the log that moved; a bot-level change names none (`web` `queueBotLedgerInvalidation`). */
    override fun onBotItemsChanged(scope: SseSubscriptionKey, event: SyncEvent.BotItemsChanged) {
        bots?.notifyLedgerChanged(event.botId, event.itemId)
    }

    override fun requestFullResync(scope: SseSubscriptionKey) {
        this.scope.launch {
            onResyncEvent(true)
            try {
                val batch = buildList {
                    when (scope) {
                        is SseSubscriptionKey.Session -> {
                            val sid = scope.sessionId
                            val store = messageWindows?.peek(sid)
                            if (store != null) {
                                add(
                                    GapResyncTask(
                                        key = "messages:$sid",
                                        priority = GapResyncPriority.MESSAGES,
                                        run = { store.recoverAfterGapResume() },
                                    ),
                                )
                                add(
                                    GapResyncTask(
                                        key = "queued-state:$sid",
                                        priority = GapResyncPriority.MESSAGES,
                                        run = { store.reconcileQueuedState() },
                                    ),
                                )
                            }
                            if (sessions is SessionDetailStore) {
                                add(
                                    GapResyncTask(
                                        key = "session-detail:$sid",
                                        priority = GapResyncPriority.DETAIL,
                                        run = { sessions.loadSessionDetail(sid) },
                                    ),
                                )
                            }
                            add(
                                GapResyncTask(
                                    key = "sessions-list",
                                    priority = GapResyncPriority.NORMAL,
                                    run = { sessions.refresh() },
                                ),
                            )
                            add(
                                GapResyncTask(
                                    key = "machines",
                                    priority = GapResyncPriority.NORMAL,
                                    run = { machines.refresh() },
                                ),
                            )
                            if (tasks != null) {
                                add(
                                    GapResyncTask(
                                        key = "tasks:$sid",
                                        priority = GapResyncPriority.NORMAL,
                                        run = { tasks.refreshAfterGap(sid) },
                                    ),
                                )
                            }
                        }

                        is SseSubscriptionKey.Global -> {
                            add(
                                GapResyncTask(
                                    key = "sessions-list",
                                    priority = GapResyncPriority.NORMAL,
                                    run = { sessions.refresh() },
                                ),
                            )
                            add(
                                GapResyncTask(
                                    key = "machines",
                                    priority = GapResyncPriority.NORMAL,
                                    run = { machines.refresh() },
                                ),
                            )
                            tasks?.knownSessionIds()?.forEach { sid ->
                                add(
                                    GapResyncTask(
                                        key = "tasks:$sid",
                                        priority = GapResyncPriority.BACKGROUND,
                                        run = { tasks.refreshAfterGap(sid) },
                                    ),
                                )
                            }
                            if (bots != null) {
                                add(
                                    GapResyncTask(
                                        key = "bots",
                                        priority = GapResyncPriority.NORMAL,
                                        run = { bots.refresh() },
                                    ),
                                )
                            }
                        }
                    }
                    // Web `App.tsx:479` (`refreshAllAgyCatalogs`): the announcements made
                    // during the gap are gone, so every agy catalog still open is read again —
                    // the one correction those pickers get, on either pipe's gap.
                    val announcements = agyCatalogs
                    if (announcements != null) {
                        add(
                            GapResyncTask(
                                key = "agy-catalogs",
                                priority = GapResyncPriority.NORMAL,
                                run = { announcements.announceAll() },
                            ),
                        )
                    }
                }
                val jobs = resyncQueue.enqueueBatch(batch)
                jobs.awaitAll()
            } finally {
                onResyncEvent(false)
            }
        }
    }

    private suspend fun deliverToWindow(
        windows: MessageWindowStores,
        eventScope: SseSubscriptionKey,
        event: SyncEvent,
        eventId: String?,
    ) {
        val sessionId = event.sessionIdOrNull() ?: return
        if (event is SyncEvent.SessionRemoved) {
            // Web `clearMessageWindow(sessionId)` — whichever pipe delivered it.
            windows.clear(sessionId)
            return
        }
        val sharedQueueEvent = when (event) {
            is SyncEvent.MessagesConsumed,
            is SyncEvent.MessagesIndeterminate,
            is SyncEvent.MessagesRequeued,
            is SyncEvent.MessageCancelled -> true
            else -> false
        }
        if (eventScope is SseSubscriptionKey.Global && !sharedQueueEvent) return
        // A delivery must be eligible for window application before remembering
        // its id; an ignored global frame or a closed window applied nothing.
        val store = windows.peek(sessionId) ?: return
        val cursor = eventId?.takeIf { it.isNotEmpty() }?.let(::queueEventCursor)
        if (sharedQueueEvent && cursor != null) {
            store.applyQueueDelivery(
                event = event,
                canApply = { rowId ->
                    val previous = appliedQueueCursors[QueueEventTarget(cursor.lane, sessionId, rowId)]
                    previous == null || previous.accepts(event, cursor.sequence)
                },
                onApplied = { rowIds ->
                    for (rowId in rowIds) {
                        val key = QueueEventTarget(cursor.lane, sessionId, rowId)
                        // Keep recently advanced rows at the end of the bounded map.
                        val previous = appliedQueueCursors.remove(key) ?: AppliedQueueDelivery(cursor.sequence)
                        appliedQueueCursors[key] = previous.record(event, cursor.sequence)
                        if (appliedQueueCursors.size > QUEUE_TARGET_CURSOR_LIMIT) {
                            appliedQueueCursors.remove(appliedQueueCursors.keys.first())
                        }
                    }
                },
            )
            return
        }
        if (event is SyncEvent.MessageReceived && cursor != null) {
            val rowId = event.message.localId ?: event.message.id
            val delivery = appliedQueueCursors[QueueEventTarget(cursor.lane, sessionId, rowId)]
            // A newer echo may be a legitimate reuse of a task's local id.
            if (delivery?.cancelledSequence?.let { cursor.sequence < it } == true) return
            if (delivery != null && cursor.sequence < delivery.latestSequence) {
                // Global delivery can update an optimistic row before the
                // slower session pipe brings its older enqueue echo.
                store.ingestEarlierMessageEcho(event.message)
                return
            }
        }
        store.onMessageEvent(event)
    }

    private fun SyncEvent.sessionIdOrNull(): String? = when (this) {
        is SyncEvent.MessageReceived -> sessionId
        is SyncEvent.MessagesConsumed -> sessionId
        is SyncEvent.MessagesIndeterminate -> sessionId
        is SyncEvent.MessagesRequeued -> sessionId
        is SyncEvent.MessageCancelled -> sessionId
        is SyncEvent.MessagesInvalidated -> sessionId
        is SyncEvent.ScheduledMatured -> sessionId
        is SyncEvent.StreamDelta -> sessionId
        is SyncEvent.StreamBaseline -> sessionId
        is SyncEvent.StreamEnd -> sessionId
        is SyncEvent.SessionRemoved -> sessionId
        else -> null
    }
}

/** Limit retained row cursors across sessions and hub epochs. */
private const val QUEUE_TARGET_CURSOR_LIMIT = 4096
