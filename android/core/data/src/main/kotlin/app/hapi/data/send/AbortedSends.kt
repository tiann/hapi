package app.hapi.data.send

import app.hapi.data.api.AbortedSendApi
import app.hapi.data.store.MessageWindowStore
import app.hapi.protocol.wire.AttachmentMetadata
import app.hapi.protocol.wire.HapiJson
import app.hapi.protocol.window.MessageStatus
import app.hapi.protocol.window.WindowMessage
import app.hapi.protocol.window.asWindowMessage
import app.hapi.protocol.window.buildOptimisticMessage
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.collect
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.flatMapLatest
import kotlinx.coroutines.flow.flowOf
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.serialization.Serializable
import kotlinx.serialization.builtins.ListSerializer
import java.util.UUID

/** How long a send stopped on the wire is remembered when nothing settles it (web `ABORTED_SEND_MAX_AGE_MS`). */
const val ABORTED_SEND_MAX_AGE_MS: Long = 10 * 60_000

/** What the hub has said of a send stopped on the wire (web `AbortedSendWord`). */
@Serializable
enum class AbortedSendWord {
    /** A row of it was cancelled, and the user was told. */
    CANCELLED,
    /** The agent took it before the cancel could matter, and the user was told. */
    TAKEN,
    /** The hub took a cancel of a message it has no row of: its word that the cancel stands, and nothing to tell of. */
    ACCEPTED,
}

/**
 * A copy kept for an edit of a send stopped on the wire, until the composer has its text (web
 * `keepStoppedSend`). Under a new id, not the one it was sent under: the hub was told of a
 * cancel for that one, and a retry under it would be turned away as cancelled before its
 * arrival.
 *
 * [keptAsFailed]: the composer could not take the text — it holds a draft of the user's, or the
 * chat was left — so the copy is the message's failed row, to be sent again or edited from
 * there.
 */
@Serializable
data class KeptSend(
    val id: String,
    val text: String,
    val createdAt: Long,
    val attachments: List<AttachmentMetadata>? = null,
    val scheduledAt: Long? = null,
    val deliveryMode: String = "queue",
    val keptAsFailed: Boolean = false,
) {
    /** The copy as the failed row the thread shows for it (web `createOptimisticMessage(…, 'failed')`). */
    fun failedRow(): WindowMessage = buildOptimisticMessage(
        localId = id, text = text, createdAt = createdAt, attachments = attachments,
        scheduledAt = scheduledAt, deliveryMode = deliveryMode, status = MessageStatus.Failed,
    )
}

/** One send the user stopped while its request was on the wire (web `AbortedSend`). */
@Serializable
data class AbortedSend(
    val sessionId: String,
    val localId: String,
    /** When it was stopped, by the wall clock. */
    val at: Long,
    /**
     * The message had been sent before — a retry — so one more request of it may be on its way
     * to the hub, or already there and not yet a row: the hub's answer for one row of it is then
     * not the end.
     */
    val again: Boolean = false,
    /** What the hub has said of it; null while it has said nothing. */
    val word: AbortedSendWord? = null,
    /** The copy kept for an edit of it, while the composer does not have its text. */
    val kept: KeptSend? = null,
)

/** What is said of a send stopped on the wire (web `Notice` in `useAbortedSendReconciler`). */
enum class AbortedSendNotice {
    /** The hub's word is that the message will not be had. */
    CANCELLED,
    /** The hub dropped its row with no agent side reachable to confirm cancellation. */
    CANCELLED_UNCONFIRMED,
    /** The hub has no such message yet; it is asked again. */
    CANCEL_PENDING,
    /** The agent took it before the cancel could matter. */
    CANCEL_TOO_LATE,
    /** The hub could not cancel it: its row is back, for the user to see. */
    CANCEL_FAILED,
    /** The hub could not be asked; it is asked again. */
    CANCEL_NOT_REACHED,
    /** Ten minutes and no word of the hub: the cancel was never confirmed. */
    CANCEL_UNCONFIRMED,
}

/** A saying, for the chat of its session: told once for each send. */
data class AbortedSendSaying(val sessionId: String, val localId: String, val notice: AbortedSendNotice)

/** Where the ledger outlives the page (web: one key in local storage per entry). */
interface AbortedSendStore {
    suspend fun load(): List<AbortedSend>

    suspend fun save(entries: List<AbortedSend>)

    /** Nothing outlives this process. */
    class InMemory : AbortedSendStore {
        var entries: List<AbortedSend> = emptyList()
            private set

        override suspend fun load(): List<AbortedSend> = entries

        override suspend fun save(entries: List<AbortedSend>) {
            this.entries = entries
        }
    }

    /** One JSON file, written whole and put in place under its name once it is all there. */
    class OnDisk(private val file: java.io.File) : AbortedSendStore {
        override suspend fun load(): List<AbortedSend> {
            val text = runCatching { file.takeIf { it.isFile }?.readText() }.getOrNull() ?: return emptyList()
            return runCatching { HapiJson.decodeFromString(ListSerializer(AbortedSend.serializer()), text) }.getOrDefault(emptyList())
        }

        override suspend fun save(entries: List<AbortedSend>) {
            runCatching {
                file.parentFile?.mkdirs()
                val temporary = java.io.File(file.parentFile, file.name + ".tmp")
                temporary.writeText(HapiJson.encodeToString(ListSerializer(AbortedSend.serializer()), entries))
                check(temporary.renameTo(file)) { "Cannot keep the stopped sends" }
            }
        }
    }
}

/**
 * Sends the user cancelled while their POST was still on the wire (web `lib/abortedSends`).
 *
 * Cancelling a row the hub has already echoed is one DELETE. Cancelling one that is still in
 * flight can only stop the request on this device: the hub may already be holding the bytes and
 * insert the row a moment later, and the echo then shows a message the user has already
 * cancelled. Such a send is remembered here until its fate is known:
 *
 *  - while it is remembered, the conversation leaves its rows out;
 *  - when the hub's row turns up (still waiting for the agent) it is cancelled for real, and
 *    when it turns up already taken it is a sent message like any other (see
 *    [AbortedSendReconciler]);
 *  - an entry that nothing resolved is dropped after [ABORTED_SEND_MAX_AGE_MS], and the user is
 *    told the cancel was never confirmed.
 *
 * The entries are this app's for every chat of the hub, and outlive the app: a cancel followed
 * by closing the app still takes effect.
 *
 * Reads are synchronous and may run while a view renders; every change is written through, and
 * what is written fails silently — a storage that will not answer leaves the entries working
 * for this process.
 */
class AbortedSendLedger(
    private val store: AbortedSendStore,
    private val scope: CoroutineScope,
    private val now: () -> Long = System::currentTimeMillis,
    private val maxAgeMs: Long = ABORTED_SEND_MAX_AGE_MS,
) {
    private val lock = Any()
    private val entries = LinkedHashMap<String, AbortedSend>()
    private val expired = ArrayList<AbortedSend>()
    private val mutableVersion = MutableStateFlow(0L)
    private val loaded = CompletableDeferred<Unit>()
    private val saves = Channel<Unit>(Channel.CONFLATED)
    private val untold = HashMap<String, ArrayList<AbortedSendSaying>>()
    private val listeners = HashMap<String, (AbortedSendSaying) -> Unit>()

    init {
        scope.launch {
            val kept = store.load().map { entry ->
                // A copy still waiting for the hub's word when the app went: nothing is to hand its
                // text back now. It comes back as its failed row.
                if (entry.kept != null && !entry.kept.keptAsFailed) entry.copy(kept = entry.kept.copy(keptAsFailed = true)) else entry
            }
            synchronized(lock) {
                for (entry in kept) entries[key(entry.sessionId, entry.localId)] = entry
                changed()
            }
            loaded.complete(Unit)
        }
        scope.launch {
            for (ignored in saves) {
                val snapshot = synchronized(lock) { entries.values.toList() }
                store.save(snapshot)
            }
        }
    }

    /** When what was kept before this process is in (what the store would not say is left out). */
    suspend fun whenLoaded() = loaded.await()

    /** Moved whenever the remembered set changes in a way a view can see. */
    val version: StateFlow<Long> = mutableVersion.asStateFlow()

    /** The local ids remembered as stopped for this session, and not too old to matter. */
    fun abortedOf(sessionId: String): Set<String> = synchronized(lock) {
        val time = now()
        entries.values.filter { it.sessionId == sessionId && !isExpired(it, time) }.mapTo(HashSet()) { it.localId }
    }

    /** Whether a send is remembered as cancelled in flight for this session, and not too old to matter. */
    fun isAborted(sessionId: String, localId: String?): Boolean {
        if (localId == null) return false
        return synchronized(lock) { entries[key(sessionId, localId)]?.let { !isExpired(it, now()) } == true }
    }

    /**
     * Whether a send is remembered as cancelled in flight and the hub has said nothing of it
     * yet. A copy kept for an edit of it is not to be sent again until then.
     */
    fun isUnsettled(sessionId: String, localId: String): Boolean = synchronized(lock) {
        val entry = entries[key(sessionId, localId)] ?: return false
        !isExpired(entry, now()) && entry.word == null
    }

    /** Remember a send cancelled in flight. Saying it again for the same send only refreshes its time. */
    fun mark(sessionId: String, localId: String, again: Boolean = false) {
        synchronized(lock) {
            val time = now()
            val id = key(sessionId, localId)
            val known = entries[id]
            pruneExpired(time)
            entries[id] = AbortedSend(
                sessionId = sessionId, localId = localId, at = time,
                again = again || known?.again == true,
                word = known?.word,
                kept = known?.kept,
            )
            changed()
        }
        write()
    }

    /** The hub answered for a send that is still remembered; kept with the entry. */
    fun noteWord(sessionId: String, localId: String, word: AbortedSendWord) {
        synchronized(lock) {
            val id = key(sessionId, localId)
            val entry = entries[id] ?: return
            if (entry.word == word) return
            entries[id] = entry.copy(word = word)
        }
        write()
    }

    /** Its fate is settled — cancelled on the hub, or taken by the agent: stop hiding its rows. */
    fun forget(sessionId: String, localId: String) {
        synchronized(lock) {
            if (entries.remove(key(sessionId, localId)) == null) return
            changed()
        }
        write()
    }

    /**
     * The sends cancelled in flight for this session that are still awaiting their fate, in the
     * order they were stopped. Entries too old to matter are dropped on the way.
     */
    fun list(sessionId: String): List<AbortedSend> = synchronized(lock) {
        pruneExpired(now())
        entries.values.filter { it.sessionId == sessionId }
    }

    /** The sessions that have a send to settle, as the last [list] left them. */
    fun sessions(): List<String> = synchronized(lock) { entries.values.mapTo(LinkedHashSet()) { it.sessionId }.toList() }

    /** The entries of this session dropped as too old since this was last asked, oldest first. */
    fun takeExpired(sessionId: String): List<AbortedSend> = synchronized(lock) {
        val taken = expired.filter { it.sessionId == sessionId }
        expired.removeAll { it.sessionId == sessionId }
        taken
    }

    // ------------------------------------------------------- kept copies --

    /** The entry whose kept copy is this one, with the copy. */
    fun keptOf(keptId: String): Pair<AbortedSend, KeptSend>? = synchronized(lock) {
        entries.values.firstOrNull { it.kept?.id == keptId }?.let { it to it.kept!! }
    }

    /** Keeps [copy] for the send [localId] of this session; false when there is no such entry. */
    fun keepCopy(sessionId: String, localId: String, copy: KeptSend): Boolean {
        synchronized(lock) {
            val id = key(sessionId, localId)
            val entry = entries[id] ?: return false
            entries[id] = entry.copy(kept = copy)
        }
        write()
        return true
    }

    /** The composer holds the text of the copy, or the copy has nowhere to be: it is let go of. */
    fun letGoOfKept(sessionId: String, keptId: String) {
        synchronized(lock) {
            val entry = entriesOf(sessionId).firstOrNull { it.kept?.id == keptId } ?: return
            entries[key(sessionId, entry.localId)] = entry.copy(kept = null)
        }
        write()
    }

    /** The copy could not be handed back: from now on it is the message's failed row. */
    fun keepCopyAsFailed(sessionId: String, keptId: String) {
        synchronized(lock) {
            val entry = entries.values.firstOrNull { it.sessionId == sessionId && it.kept?.id == keptId } ?: return
            entries[key(sessionId, entry.localId)] = entry.copy(kept = entry.kept?.copy(keptAsFailed = true))
        }
        write()
    }

    /** Every copy kept for the message [localId] of this session. */
    fun keptCopiesOf(sessionId: String, localId: String): List<KeptSend> = synchronized(lock) {
        val entry = entries[key(sessionId, localId)] ?: return emptyList()
        listOfNotNull(entry.kept)
    }

    /** The message went out after all: its copies go, since there is nothing left of them to retry. */
    fun dropKeptCopiesOf(sessionId: String, localId: String): List<KeptSend> {
        val dropped = synchronized(lock) {
            val id = key(sessionId, localId)
            val entry = entries[id] ?: return emptyList()
            val copy = entry.kept ?: return emptyList()
            entries[id] = entry.copy(kept = null)
            listOf(copy)
        }
        write()
        return dropped
    }

    /** The copies kept as failed rows for this session, whether or not their original is still remembered. */
    fun failedCopiesOf(sessionId: String): List<KeptSend> = synchronized(lock) {
        entries.values.filter { it.sessionId == sessionId }.mapNotNull { it.kept?.takeIf { it.keptAsFailed } }
    }

    // ---------------------------------------------------------- the told --

    /**
     * The chat of the session takes what is said of its stopped sends from now on. What was said
     * while nobody listened is told first.
     */
    fun watch(sessionId: String, listener: (AbortedSendSaying) -> Unit): () -> Unit {
        val pending = synchronized(lock) {
            listeners[sessionId] = listener
            untold.remove(sessionId) ?: emptyList()
        }
        pending.forEach(listener)
        return { synchronized(lock) { if (listeners[sessionId] === listener) listeners.remove(sessionId) } }
    }

    /** Says it to the chat of its session, or keeps it for that chat; [AbortedSendReconciler] says each thing once. */
    internal fun say(saying: AbortedSendSaying) {
        val listener = synchronized(lock) { listeners[saying.sessionId] }
        if (listener != null) listener(saying) else synchronized(lock) { untold.getOrPut(saying.sessionId) { ArrayList() }.add(saying) }
    }

    // -------------------------------------------------------- internals --

    private fun key(sessionId: String, localId: String) = "$sessionId\u0000$localId"

    /** The entries of one session, in the order they were stopped. */
    private fun entriesOf(sessionId: String): List<AbortedSend> = entries.values.filter { it.sessionId == sessionId }

    private fun isExpired(entry: AbortedSend, time: Long) = time - entry.at > maxAgeMs

    /** Takes out the entries too old to matter, and keeps them for their sessions to hear of. */
    private fun pruneExpired(time: Long) {
        val gone = entries.values.filter { isExpired(it, time) }
        if (gone.isEmpty()) return
        for (entry in gone) entries.remove(key(entry.sessionId, entry.localId))
        expired.addAll(gone)
        while (expired.size > EXPIRED_KEEP) expired.removeAt(0)
        changed()
    }

    private fun changed() {
        mutableVersion.value += 1
    }

    private fun write() {
        saves.trySend(Unit)
    }

    private companion object {
        const val EXPIRED_KEEP = 50
    }
}

/**
 * Settles the sends the user cancelled while their POST was in flight (web
 * `useAbortedSendReconciler`).
 *
 * Stopping the request cannot recall what the hub may already hold, so the cancel is not a
 * fact until the hub has answered for it. Three ways that answer comes, whichever first:
 *
 *  - the hub's row turns up in the conversation's window: still waiting for the agent, it is
 *    cancelled for real; already taken, the message was sent after all;
 *  - the hub is asked by local id — after [probeDelayMs], and again when it had nothing of the
 *    message yet or its cancel was not answered, each time after a longer wait. Asked when the
 *    hub has nothing of it, the hub is told of the cancel as well: on a hub that remembers
 *    cancels, a request of the message landing afterwards is not taken in;
 *  - the hub does not answer for it in [ABORTED_SEND_MAX_AGE_MS]: the entry is dropped, and the
 *    user is told the cancel was never confirmed. The hub's having nothing of the message is
 *    not an answer: it stands as cancelled only once the hub has taken the cancel.
 *
 * Every request made here is the page's own, not the user's hand, and is marked so. Either way
 * the user is told how it went, because a cancelled message that still goes out is the one
 * failure they cannot see for themselves; the same news is told once.
 *
 * One runs for every session that has a send to settle, for as long as the app lives: leaving a
 * chat does not leave its cancelled send unwatched. A session whose window is open also settles
 * by what turns up in it ([attach]).
 */
class AbortedSendReconciler(
    private val ledger: AbortedSendLedger,
    private val api: AbortedSendApi,
    private val scope: CoroutineScope,
    /** How long after a cancel before the hub is first asked (web `ABORTED_SEND_PROBE_DELAY_MS`). */
    private val probeDelayMs: Long = ABORTED_SEND_PROBE_DELAY_MS,
    /** How long before it is asked again about a send it said it did not have; the last wait repeats (web `ABORTED_SEND_PROBE_AGAIN_MS`). */
    private val probeAgainMs: List<Long> = ABORTED_SEND_PROBE_AGAIN_MS,
) {
    private val lock = Any()
    private val watches = HashMap<String, SessionWatch>()
    private val attached = HashMap<String, MessageWindowStore>()
    private var job: Job? = null

    /** Watches every session that has a send to settle, from the moment the ledger is in. */
    fun start() {
        if (job != null) return
        job = scope.launch {
            ledger.whenLoaded()
            ledger.version.collect { syncWatches() }
        }
    }

    fun stop() {
        job?.cancel()
        job = null
        synchronized(lock) {
            watches.values.forEach { it.dispose() }
            watches.clear()
        }
    }

    /** The chat of the session is open, and its window is [window]: what turns up in it settles a stopped send at once. */
    fun attach(sessionId: String, window: MessageWindowStore) {
        val watch = synchronized(lock) {
            attached[sessionId] = window
            watches[sessionId]
        }
        watch?.windowChanged()
    }

    fun detach(sessionId: String, window: MessageWindowStore) {
        val watch = synchronized(lock) {
            if (attached[sessionId] === window) attached.remove(sessionId)
            watches[sessionId]
        }
        watch?.windowChanged()
    }

    private fun syncWatches() {
        val sessions = ledger.sessions()
        val started = ArrayList<SessionWatch>()
        val stopped = ArrayList<SessionWatch>()
        synchronized(lock) {
            for (sessionId in sessions) {
                if (sessionId in watches) continue
                SessionWatch(sessionId).also { watches[sessionId] = it; started += it }
            }
            val iterator = watches.entries.iterator()
            while (iterator.hasNext()) {
                val (sessionId, watch) = iterator.next()
                if (sessionId in sessions) continue
                iterator.remove()
                stopped += watch
            }
        }
        stopped.forEach { it.dispose() }
        started.forEach { it.start() }
    }

    /** Brings back, into a conversation just opened, the copies kept as failed rows for an edit of a stopped send. */
    suspend fun bringBackKeptCopies(sessionId: String, window: MessageWindowStore) {
        ledger.whenLoaded()
        for (copy in ledger.failedCopiesOf(sessionId)) {
            if (window.state.value.messages.any { it.id == copy.id || it.localId == copy.id }) continue
            window.appendOptimistic(copy.failedRow())
        }
    }

    private companion object {
        const val ABORTED_SEND_PROBE_DELAY_MS = 1_500L
        val ABORTED_SEND_PROBE_AGAIN_MS = listOf(4_000L, 10_000L, 30_000L, 60_000L)
    }

    /** One session's stopped sends, and what has been said and asked of each. */
    private inner class SessionWatch(val sessionId: String) {
        /** Local ids with a request of the hub out, so a second notification does not repeat it. */
        val cancelling = HashSet<String>()
        /** Sends whose row could not be cancelled — the request did not reach the hub; left to the questions below, each after a longer wait. */
        val unreachable = HashSet<String>()
        /** What the user was told of each send, so the same news is told once. */
        val told = HashMap<String, HashSet<AbortedSendNotice>>()
        var unansweredProbes = 0
        var slowProbes = 0
        var probeTimer: Job? = null
        var disposed = false
        var lastVersion = -1L
        val mutex = Mutex()

        /** The conversation's window while its chat is open; what turns up in it settles a stopped send at once. */
        val window = MutableStateFlow<MessageWindowStore?>(null)
        lateinit var listening: Job

        @OptIn(kotlinx.coroutines.ExperimentalCoroutinesApi::class)
        fun start() {
            window.value = synchronized(lock) { attached[sessionId] }
            listening = scope.launch {
                combine(ledger.version, window.flatMapLatest { it?.state ?: flowOf(null) }) { version, _ -> version }
                    .collect { version ->
                        reconcile()
                        mutex.withLock {
                            // A send was just stopped, or one stopped before was let go of: asked of at the
                            // usual pace, and the slow pace starts over.
                            if (version != lastVersion) scheduleProbe()
                            lastVersion = version
                        }
                    }
            }
        }

        /** The chat of the session opened or closed. */
        fun windowChanged() {
            window.value = synchronized(lock) { attached[sessionId] }
        }

        fun dispose() {
            disposed = true
            listening.cancel()
            probeTimer?.cancel()
        }

        private fun say(notice: AbortedSendNotice, localId: String) {
            val said = told.getOrPut(localId) { HashSet() }
            if (!said.add(notice)) return
            ledger.say(AbortedSendSaying(sessionId, localId, notice))
        }

        /**
         * An entry grew too old. Unless the hub answered for it — took its cancel, or said how a
         * row of it went — the user is told the cancel was never confirmed: the hub's having
         * nothing of the message, over and over, does not make the cancel so.
         */
        private fun reportExpired() {
            for (entry in ledger.takeExpired(sessionId)) {
                if (entry.word != null) continue
                say(AbortedSendNotice.CANCEL_UNCONFIRMED, entry.localId)
            }
        }

        /** The message went out after all: its kept copies go, and their rows with them. */
        private suspend fun dropKeptCopiesOf(localId: String) {
            val store = window.value
            for (copy in ledger.dropKeptCopiesOf(sessionId, localId)) store?.removeMessage(copy.id)
        }

        /** A request sent once is over with the hub's word; one sent again stays watched, with the word kept. */
        private fun settledBy(localId: String, entry: AbortedSend, word: AbortedSendWord) {
            if (entry.again) ledger.noteWord(sessionId, localId, word) else ledger.forget(sessionId, localId)
        }

        /** Taken before the cancel could matter: a sent message like any other. */
        private suspend fun taken(localId: String, entry: AbortedSend) {
            dropKeptCopiesOf(localId)
            if (entry.word != AbortedSendWord.TAKEN) say(AbortedSendNotice.CANCEL_TOO_LATE, localId)
            settledBy(localId, entry, AbortedSendWord.TAKEN)
        }

        /**
         * The hub answered for a row of the send: told how it went, once. A message sent once is
         * over with that. One sent again is not — another request of it may land as a new row — so
         * its entry stays, with what was said of the row kept with it.
         */
        private suspend fun rowAnswered(
            localId: String,
            entry: AbortedSend,
            result: app.hapi.protocol.wire.CancelMessageResponse,
        ) {
            val word = when (result.status) {
                "invoked" -> AbortedSendWord.TAKEN
                "cancelled" -> AbortedSendWord.CANCELLED
                else -> null
            }
            if (word == null) {
                // The hub could not cancel it: the row is back for the user to see, with its cancel.
                say(AbortedSendNotice.CANCEL_FAILED, localId)
                ledger.forget(sessionId, localId)
                return
            }
            if (word == AbortedSendWord.TAKEN) dropKeptCopiesOf(localId)
            val unconfirmed = result.isUnconfirmedCancel
            if (word != entry.word) {
                val notice = when {
                    word == AbortedSendWord.TAKEN -> AbortedSendNotice.CANCEL_TOO_LATE
                    unconfirmed -> AbortedSendNotice.CANCELLED_UNCONFIRMED
                    else -> AbortedSendNotice.CANCELLED
                }
                say(notice, localId)
            }
            settledBy(localId, entry, word)
        }

        /** A row the hub could not make out whether it was delivered: back in the window as one whose outcome is unknown, for the user to resolve. */
        private suspend fun holdRow(store: MessageWindowStore?, localId: String, row: WindowMessage) {
            store?.appendOptimistic(row.copy(status = MessageStatus.Indeterminate))
            // Asked of the hub once: taken meanwhile, the row says so.
            runCatching {
                api.getQueuedState(sessionId, listOf(localId)).invokedLocalMessages
                    .firstOrNull { it.localId == localId }?.let { store?.markConsumed(listOf(localId), it.invokedAt) }
            }
        }

        /**
         * The hub's row is in the window: cancelled for real through the page's own request,
         * which also puts the window right.
         */
        private suspend fun cancelRow(row: WindowMessage, entry: AbortedSend) {
            val localId = entry.localId
            val store = window.value
            store?.removeMessage(localId)
            var answer: app.hapi.protocol.wire.CancelMessageResponse? = null
            try {
                val result = api.cancelMessageOfThePage(sessionId, row.id)
                answer = result
                val taken = result.message
                when {
                    result.status == "invoked" && taken != null ->
                        store?.appendOptimistic(taken.asWindowMessage(MessageStatus.Sent))
                    result.status != "cancelled" -> holdRow(store, localId, row)
                }
            } catch (cancellation: CancellationException) {
                throw cancellation
            } catch (ignored: Exception) {
                // The request did not reach the hub: the row goes back.
                store?.appendOptimistic(row)
            }
            mutex.withLock {
                cancelling -= localId
                if (disposed) return
                if (answer == null) {
                    // What became of the message is not known, so the entry stays, and the questions
                    // go on asking for it, each after a longer wait.
                    unreachable += localId
                    say(AbortedSendNotice.CANCEL_NOT_REACHED, localId)
                    scheduleAgain()
                    return
                }
                unreachable -= localId
                if (!ledger.isAborted(sessionId, localId)) return
                rowAnswered(localId, entry, answer)
            }
        }

        /** The hub's row is in the window: what became of it settles the send. */
        suspend fun reconcile() {
            mutex.withLock {
                if (disposed) return
                reportExpired()
                for (entry in ledger.list(sessionId)) {
                    val localId = entry.localId
                    if (localId in cancelling || localId in unreachable) continue
                    // No row yet, or still the device's own copy: the hub's answer is the probe's to get.
                    val row = window.value?.state?.value?.messages?.firstOrNull { it.localId == localId } ?: continue
                    if (row.isOptimistic) continue
                    if (row.invokedAtOrNull != null) {
                        // Taken before the cancel could matter: a sent message like any other.
                        taken(localId, entry)
                        continue
                    }
                    cancelling += localId
                    val snapshot = row
                    scope.launch { cancelRow(snapshot, entry) }
                }
            }
        }

        /** Asks the hub, by local id, about every send still waiting for an answer. */
        suspend fun probe() {
            mutex.withLock {
                if (disposed) return
                val entries = ledger.list(sessionId)
                val localIds = entries.map { it.localId }.filter { it !in cancelling }
                reportExpired()
                if (localIds.isEmpty()) {
                    // Everything still here is having its cancel asked of the hub right now. That request
                    // can hang, and fail once this pass is over: what became of it is asked about again.
                    if (ledger.list(sessionId).isNotEmpty()) scheduleAgain()
                    return
                }
                var state: app.hapi.protocol.wire.QueuedStateResponse? = null
                try {
                    state = api.getQueuedState(sessionId, localIds)
                } catch (cancellation: CancellationException) {
                    throw cancellation
                } catch (ignored: Exception) {
                    // Not answered. The question stands: asked again soon, each time after a longer
                    // wait — and the user is told, once for each send, that the hub could not be reached.
                }
                if (state == null) {
                    for (localId in localIds) say(AbortedSendNotice.CANCEL_NOT_REACHED, localId)
                    if (unansweredProbes < 3) {
                        var sooner = probeDelayMs
                        repeat(unansweredProbes) { sooner *= 4 }
                        scheduleProbe(sooner)
                    } else {
                        scheduleAgain()
                    }
                    unansweredProbes += 1
                    return
                }
                unansweredProbes = 0
                for (localId in localIds) {
                    if (!ledger.isAborted(sessionId, localId) || localId in cancelling) continue
                    val entry = entries.firstOrNull { it.localId == localId } ?: continue
                    if (state.invokedLocalMessages.any { it.localId == localId }) {
                        taken(localId, entry)
                        continue
                    }
                    if (localId in state.cancelledBeforeArrivalLocalIds) {
                        // The hub remembers a cancel of it — the one made on the wire, or the one that
                        // removed its row — so it will not be had, even if a request of it lands later.
                        // A row of it may still be in the window: the hub's word is that the message
                        // will not be had, and no row of it is one to keep.
                        window.value?.removeMessage(localId)
                        // Unless that was told already, by the row action that had the hub drop a row of it.
                        if (entry.word != AbortedSendWord.CANCELLED) say(AbortedSendNotice.CANCELLED, localId)
                        ledger.forget(sessionId, localId)
                        continue
                    }
                    cancelling += localId
                    // The hub has a row of it (waiting, or of unknown delivery), or nothing of it yet.
                    val waiting = localId in state.queuedLocalIds || localId in state.indeterminateLocalIds
                    if (!waiting && entry.word == null) {
                        // The hub has no such message yet. That is its first word, not its last: on a slow
                        // line the request could still be on its way. Said as what it is.
                        say(AbortedSendNotice.CANCEL_PENDING, localId)
                    }
                    val snapshot = window.value?.state?.value?.messages?.firstOrNull { it.localId == localId && !it.isOptimistic }
                    scope.launch { askTheHub(localId, entry, waiting, snapshot) }
                }
                // Something is still unsettled: the hub had nothing of it yet, or its cancel is out or
                // was not answered. Asked about again, later, until it is settled or too old to matter;
                // the hub may be a while: it translates one prompt of a session at a time.
                if (ledger.list(sessionId).isNotEmpty()) scheduleAgain()
            }
        }

        /**
         * One question of the hub about [entry], by local id — the hub knows a row by its local id
         * as well as by its own.
         *
         * [waiting]: the hub holds a row of it, so this is its cancel, and what the hub says of it is
         * the send's answer. Otherwise the hub has nothing of the message yet: it is told of the
         * cancel here, so that the message is not taken in should its request land — and its taking
         * it is kept with the entry, as the word that stands when the entry expires.
         */
        private suspend fun askTheHub(localId: String, entry: AbortedSend, waiting: Boolean, row: WindowMessage?) {
            val store = window.value
            var answer: app.hapi.protocol.wire.CancelMessageResponse? = null
            try {
                val result = api.cancelMessageOfThePage(sessionId, localId)
                answer = result
                // The hub's row is in the window: its word of the row puts the window right, as the
                // cancel of a row that turned up does (the hub's own `message-cancelled` may be late).
                if (waiting && row != null) {
                    val taken = result.message
                    when {
                        result.status == "invoked" && taken != null -> {
                            store?.removeMessage(localId)
                            store?.appendOptimistic(taken.asWindowMessage(MessageStatus.Sent))
                        }
                        result.status == "cancelled" -> store?.removeMessage(localId)
                        else -> holdRow(store, localId, row)
                    }
                }
            } catch (cancellation: CancellationException) {
                throw cancellation
            } catch (ignored: Exception) {
                // Not answered: told again on a later pass, which the end of this one schedules.
            }
            mutex.withLock {
                cancelling -= localId
                if (disposed) return
                if (!waiting) {
                    // The hub's having nothing of the message is its first word, not its last: the entry
                    // stays until it expires. Its taking the cancel is what stands when it does.
                    when (answer?.status) {
                        "cancelled" -> ledger.noteWord(sessionId, localId, AbortedSendWord.ACCEPTED)
                        "invoked" -> {
                            ledger.noteWord(sessionId, localId, AbortedSendWord.TAKEN)
                            dropKeptCopiesOf(localId)
                        }
                    }
                    return
                }
                if (answer != null) unreachable -= localId
                if (!ledger.isAborted(sessionId, localId)) return
                // Not answered: asked about again on the next pass, which the end of this one schedules.
                if (answer != null) rowAnswered(localId, entry, answer)
            }
        }

        fun scheduleProbe(delayMs: Long = probeDelayMs) {
            // Asked at the usual pace (a send was just stopped): the slow pace starts over.
            if (delayMs == probeDelayMs) slowProbes = 0
            probeTimer?.cancel()
            probeTimer = scope.launch {
                delay(delayMs)
                probeTimer = null
                probe()
            }
        }

        /** Asks again at the slow pace: each wait longer than the one before, down to the last, which repeats. */
        fun scheduleAgain() {
            scheduleProbe(probeAgainMs[minOf(slowProbes, probeAgainMs.size - 1)])
            slowProbes += 1
        }
    }
}

/**
 * The two together, one for a hub: what is remembered, and what settles it. Lives with the
 * hub's other stores, for as long as the app does.
 */
class AbortedSends(
    api: AbortedSendApi,
    store: AbortedSendStore,
    scope: CoroutineScope,
    now: () -> Long = System::currentTimeMillis,
    probeDelayMs: Long = 1_500L,
    probeAgainMs: List<Long> = listOf(4_000L, 10_000L, 30_000L, 60_000L),
) {
    val ledger = AbortedSendLedger(store, scope, now)

    private val reconciler = AbortedSendReconciler(
        ledger = ledger, api = api, scope = scope,
        probeDelayMs = probeDelayMs, probeAgainMs = probeAgainMs,
    )

    /** Starts watching what is remembered, and what comes to be. */
    fun start() = reconciler.start()

    fun stop() = reconciler.stop()

    /** The chat of the session is open: what turns up in its window settles a stopped send at once. */
    fun attach(sessionId: String, window: MessageWindowStore) = reconciler.attach(sessionId, window)

    fun detach(sessionId: String, window: MessageWindowStore) = reconciler.detach(sessionId, window)

    /** The conversation just opened: the copies kept as failed rows for an edit of a stopped send are brought back. */
    suspend fun bringBackKeptCopies(sessionId: String, window: MessageWindowStore) = reconciler.bringBackKeptCopies(sessionId, window)
}
