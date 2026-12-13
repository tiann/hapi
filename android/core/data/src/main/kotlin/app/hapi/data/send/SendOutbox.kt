package app.hapi.data.send

import app.hapi.protocol.wire.AttachmentMetadata
import app.hapi.protocol.wire.HapiJson
import app.hapi.protocol.wire.boolOrNull
import app.hapi.protocol.wire.longOrNull
import app.hapi.protocol.wire.stringOrNull
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.launch
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.serialization.KSerializer
import kotlinx.serialization.Serializable
import kotlinx.serialization.SerializationException
import kotlinx.serialization.builtins.ListSerializer
import kotlinx.serialization.descriptors.SerialDescriptor
import kotlinx.serialization.encoding.Decoder
import kotlinx.serialization.encoding.Encoder
import kotlinx.serialization.json.JsonDecoder
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonEncoder
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

/**
 * How many sends one device keeps here at most (web `SEND_OUTBOX_CAPACITY`). One more is not
 * carried by dropping the oldest — that may be a message the user has no other copy of — a send
 * is refused before it leaves the composer instead (see the chat's composer guard).
 */
const val SEND_OUTBOX_CAPACITY = 50

/**
 * Maximum inline `previewUrl` length kept when writing to disk (web
 * `MAX_PERSISTED_PREVIEW_URL_CHARS`): longer inline payloads are stripped before the write, so
 * one huge data URL cannot crowd the rest of the outbox out of the file.
 */
const val MAX_PERSISTED_PREVIEW_URL_CHARS = 32 * 1024

/**
 * A send as it left the composer (web `SendMessageInput`, minus the draft-store bookkeeping that
 * is the web page's own): everything the request needs, and the row its failed bubble is rebuilt
 * from after a restart.
 */
/**
 * Serialized in the web's own shape (web `lib/sendOutbox.ts` → `localStorage`):
 * `sessionId`/`text`/`localId`/`createdAt`/`deliveryMode`/`live` always written — the web's
 * `JSON.stringify` keeps them, defaults or not — `attachments` only when there are any, and
 * `scheduledAt` as a number or an explicit null, as the web's `scheduledAt ?? null` writes it.
 * Decoding is the lenient twin: absent means null, and a `deliveryMode`/`live` that is not
 * there falls back to the defaults.
 */
@Serializable(with = OutboxSendInputSerializer::class)
data class OutboxSendInput(
    val sessionId: String,
    val text: String,
    val localId: String,
    val createdAt: Long,
    val attachments: List<AttachmentMetadata>? = null,
    val scheduledAt: Long? = null,
    val deliveryMode: String = "queue",
    /** The session was live when the send started, so no resume step ran. */
    val live: Boolean = false,
)

/**
 * One send that left the composer and is not the hub's yet (web `OutboxedSend`). It stays until
 * its fate is no longer this device's to carry:
 *
 *  - the hub answered its request: the entry goes, the message is the hub's;
 *  - the request failed and the row stayed as a failed bubble: the entry stays, marked with the
 *    reason, and the bubble is brought back by a restart of the app;
 *  - the text went back into the composer, the user cancelled the send, or dropped the failed
 *    row: the entry goes.
 */
/**
 * Serialized in the web's own shape: `failed` is always written — null while the send is on
 * its way, as the web writes it, and as the web's reader demands (an entry without the key is
 * one its `parseEntriesRaw` filters out) — while `attemptedAt`/`keptFrom` are written only
 * once there is something to say, as the web's `JSON.stringify` of an undefined property.
 */
@Serializable(with = OutboxedSendSerializer::class)
data class OutboxedSend(
    val input: OutboxSendInput,
    /** Why the request failed, once it did; null while the send is on its way. */
    val failed: String? = null,
    /**
     * When its request left this device, once it did: what became of that request is then not
     * this device's to know, and the process that comes after a restart asks the hub before
     * sending it again (web `attemptedAt`).
     */
    val attemptedAt: Long? = null,
    /**
     * This is a copy kept for an edit of a send stopped on the wire, made under a new id since
     * the hub was told of a cancel for the old one. The old id: the message whose text this
     * carries. Should that message turn out to have gone out after all, the copy goes.
     */
    val keptFrom: String? = null,
)

/** [OutboxSendInput] as the web writes it (see the class doc). */
object OutboxSendInputSerializer : KSerializer<OutboxSendInput> {
    override val descriptor: SerialDescriptor =
        SerialDescriptor("app.hapi.data.send.OutboxSendInput", JsonObject.serializer().descriptor)

    override fun deserialize(decoder: Decoder): OutboxSendInput {
        val input = decoder as? JsonDecoder ?: throw SerializationException("OutboxSendInput supports JSON only")
        val obj = input.decodeJsonElement() as? JsonObject ?: throw SerializationException("OutboxSendInput must be a JSON object")
        fun long(name: String): Long? = obj[name].longOrNull
        return OutboxSendInput(
            sessionId = obj["sessionId"].stringOrNull ?: "",
            text = obj["text"].stringOrNull ?: "",
            localId = obj["localId"].stringOrNull ?: "",
            createdAt = long("createdAt") ?: 0L,
            attachments = obj["attachments"]?.let { element ->
                (element as? kotlinx.serialization.json.JsonArray)?.let { array ->
                    HapiJson.decodeFromJsonElement(ListSerializer(AttachmentMetadata.serializer()), array)
                }
            },
            scheduledAt = long("scheduledAt"),
            deliveryMode = obj["deliveryMode"].stringOrNull ?: "queue",
            live = obj["live"].boolOrNull ?: false,
        )
    }

    override fun serialize(encoder: Encoder, value: OutboxSendInput) {
        val output = encoder as? JsonEncoder ?: throw SerializationException("OutboxSendInput supports JSON only")
        output.encodeJsonElement(
            buildJsonObject {
                put("sessionId", value.sessionId)
                put("text", value.text)
                put("localId", value.localId)
                put("createdAt", value.createdAt)
                value.attachments?.let { attachments ->
                    put("attachments", HapiJson.encodeToJsonElement(ListSerializer(AttachmentMetadata.serializer()), attachments))
                }
                put("scheduledAt", value.scheduledAt)
                put("deliveryMode", value.deliveryMode)
                put("live", value.live)
            },
        )
    }
}

/** [OutboxedSend] as the web writes it (see the class doc). */
object OutboxedSendSerializer : KSerializer<OutboxedSend> {
    override val descriptor: SerialDescriptor =
        SerialDescriptor("app.hapi.data.send.OutboxedSend", JsonObject.serializer().descriptor)

    override fun deserialize(decoder: Decoder): OutboxedSend {
        val input = decoder as? JsonDecoder ?: throw SerializationException("OutboxedSend supports JSON only")
        val obj = input.decodeJsonElement() as? JsonObject ?: throw SerializationException("OutboxedSend must be a JSON object")
        val inputElement = obj["input"] ?: throw SerializationException("OutboxedSend must carry an input")
        return OutboxedSend(
            input = input.json.decodeFromJsonElement(OutboxSendInput.serializer(), inputElement),
            failed = obj["failed"].stringOrNull,
            attemptedAt = obj["attemptedAt"].longOrNull,
            keptFrom = obj["keptFrom"].stringOrNull,
        )
    }

    override fun serialize(encoder: Encoder, value: OutboxedSend) {
        val output = encoder as? JsonEncoder ?: throw SerializationException("OutboxedSend supports JSON only")
        output.encodeJsonElement(
            buildJsonObject {
                put("input", output.json.encodeToJsonElement(OutboxSendInput.serializer(), value.input))
                put("failed", value.failed)
                value.attemptedAt?.let { put("attemptedAt", it) }
                value.keptFrom?.let { put("keptFrom", it) }
            },
        )
    }
}

/** What became of the sends of one session, as the outbox holds them (web `SendLine`). */
data class SendOutboxLine(
    /**
     * Each send on its way, by local id, in the order they were posted in — the order the wire
     * posts them in, and posts them again in after a restart. A retry typed by hand was put
     * behind the line first, so that is where it is.
     */
    val onTheirWay: List<String>,
    /** Each send whose request failed and that has not been said again since. */
    val failed: Set<String>,
)

/** Where the outbox outlives the process (web: one `localStorage` key). */
interface SendOutboxStore {
    suspend fun load(): List<OutboxedSend>

    fun save(entries: List<OutboxedSend>)

    /** Nothing outlives this process. */
    class InMemory : SendOutboxStore {
        var entries: List<OutboxedSend> = emptyList()
            private set

        override suspend fun load(): List<OutboxedSend> = entries

        override fun save(entries: List<OutboxedSend>) {
            this.entries = entries
        }
    }

    /**
     * One JSON file, written whole and put in place under its name once it is all there. What
     * is there but cannot be read is treated as nothing — a storage that will not answer
     * leaves the entries working for this process.
     */
    class OnDisk(private val file: java.io.File) : SendOutboxStore {
        override suspend fun load(): List<OutboxedSend> {
            val text = runCatching { file.takeIf { it.isFile }?.readText() }.getOrNull() ?: return emptyList()
            return runCatching { HapiJson.decodeFromString(ListSerializer(OutboxedSend.serializer()), text) }
                .getOrElse { emptyList() }
        }

        override fun save(entries: List<OutboxedSend>) {
            runCatching {
                file.parentFile?.mkdirs()
                val temporary = java.io.File(file.parentFile, file.name + ".tmp")
                temporary.writeText(HapiJson.encodeToString(ListSerializer(OutboxedSend.serializer()), stripLargePreviews(entries)))
                check(temporary.renameTo(file)) { "Cannot keep the unsent messages" }
            }
        }

        private companion object {
            /** Strips oversized inline previews on the way to disk (web `sanitizeEntriesForPersistence`). */
            fun stripLargePreviews(entries: List<OutboxedSend>): List<OutboxedSend> = entries.map { entry ->
                val attachments = entry.input.attachments ?: return@map entry
                var changed = false
                val stripped = attachments.map { attachment ->
                    if ((attachment.previewUrl?.length ?: 0) > MAX_PERSISTED_PREVIEW_URL_CHARS) {
                        changed = true
                        attachment.copy(previewUrl = null)
                    } else attachment
                }
                if (!changed) entry
                else entry.copy(input = entry.input.copy(attachments = stripped))
            }
        }
    }
}

/**
 * Sends that left the composer and are not the hub's yet (web `lib/sendOutbox`).
 *
 * A message is accepted the moment it is sent: its row goes up and the composer is free for the
 * next one. Until the hub has answered its request, this device is the only one holding it, and
 * a second message typed behind a slow first one has not even left. A restart — or Android
 * discarding the process — used to lose such a message: its text was in neither the composer
 * nor the hub, and the row the window restored was dropped as one the hub did not know.
 *
 * So a send is written here when it leaves the composer, and stays until its fate is this
 * device's no longer (see [OutboxedSend]). The entries are this hub's for every chat of it, and
 * outlive the process. Every change is written through to the store and **is on disk when the
 * change returns** — Android has no moment that answers for "the page is going away", so a
 * send must already be carried the moment the composer lets go of it, and its request's having
 * left must already be carried the moment the request goes out: a death between the composer
 * clearing and the write would lose the message, and one between the request and the write
 * would leave the send looking like no request of it had ever left — sent again without the
 * hub being asked first (web `localStorage`, whose writes answer in the same breath; the
 * web's `markSendAttempted` before `fetch` for the second). What is written fails silently; a
 * storage that will not answer leaves the entries working for this process.
 *
 * Reads are synchronous and may run while a view renders; [version] moves whenever the entries
 * change in a way a view can see, so the rows are read again.
 */
class SendOutbox(
    private val store: SendOutboxStore,
    scope: CoroutineScope,
    private val capacity: Int = SEND_OUTBOX_CAPACITY,
    private val now: () -> Long = System::currentTimeMillis,
) {
    private val lock = Any()
    private val entries = ArrayList<OutboxedSend>()
    private val mutableVersion = MutableStateFlow(0L)
    private val loaded = CompletableDeferred<Unit>()

    init {
        scope.launch {
            val kept = runCatching { store.load().filter { it.input.sessionId.isNotBlank() && it.input.localId.isNotBlank() } }
                .getOrElse { emptyList() }
            synchronized(lock) {
                entries.addAll(kept)
                changed()
            }
            loaded.complete(Unit)
        }
    }

    /** When what was kept before this process is in (what the store would not say is left out). */
    suspend fun whenLoaded() = loaded.await()

    /** Moved whenever the entries change in a way a view can see. */
    val version: StateFlow<Long> = mutableVersion.asStateFlow()

    /**
     * A send left the composer: it is the hub's once its request is answered, and this
     * device's until then (web `rememberSend`). Nothing is dropped to make room for it; a
     * full outbox refuses the send before this, so that no message is lost by being the
     * oldest. The write is on disk when this returns.
     *
     * Sent again — a retry, or a send found in the outbox — the request of its earlier attempt
     * may have reached the hub. That is still so while it waits for the wire here: a process
     * that comes meanwhile asks the hub about it before sending it again (see `attemptedAt`),
     * so what the entry already carries stays with it, and it stays where it was in the line:
     * what was typed after it is still after it.
     */
    suspend fun remember(input: OutboxSendInput, keptFrom: String? = null): Boolean {
        whenLoaded()
        synchronized(lock) {
            val index = entries.indexOfFirst { it.input.sessionId == input.sessionId && it.input.localId == input.localId }
            val before = index.takeIf { it >= 0 }?.let { entries[it] }
            val again = OutboxedSend(
                input = input,
                failed = null,
                attemptedAt = before?.attemptedAt,
                keptFrom = keptFrom ?: before?.keptFrom,
            )
            if (before != null) {
                entries[index] = again
            } else {
                // A new entry is not carried by letting an older one go, which may be a
                // message the user has no other copy of: at capacity it is refused, for the
                // caller to hand its text back (web refuses before the composer lets go;
                // this is the net under that, for two sends racing the check).
                if (entries.size >= capacity) return false
                entries.add(again)
            }
            changed()
            writeThrough()
            return true
        }
    }

    /**
     * A failed send said again by the user's own hand — its row's retry — takes its place at
     * the end of the line, behind every send of this session waiting here: the wire posts it
     * there, behind what was typed since, so its entry goes there first, and a process that
     * comes after a restart finds it there, in that order (web `putSendBehindTheLine`). What
     * the entry carries stays with it.
     */
    suspend fun putBehindTheLine(sessionId: String, localId: String) {
        whenLoaded()
        synchronized(lock) {
            val index = entries.indexOfFirst { it.input.sessionId == sessionId && it.input.localId == localId }
            if (index == -1 || index == entries.size - 1) return
            val entry = entries.removeAt(index)
            entries.add(entry)
            changed()
            writeThrough()
        }
    }

    /**
     * A send's entry moves to the session it now belongs to — a resume that answered with
     * another id — keeping everything it already carries: its attempt, its failure, its
     * kept-from (web: `input.sessionId` of the retried send is the resumed one, and the entry
     * is carried under it from then on). Capacity-neutral: one entry moves, none is added.
     */
    suspend fun rekey(fromSessionId: String, toSessionId: String, localId: String, input: OutboxSendInput) {
        whenLoaded()
        synchronized(lock) {
            val index = entries.indexOfFirst { it.input.sessionId == fromSessionId && it.input.localId == localId }
            if (index == -1) return
            entries[index] = entries[index].copy(input = input.copy(sessionId = toSessionId))
            changed()
            writeThrough()
        }
    }

    /** The copies kept for an edit of the message sent under this local id (web `keptCopiesOf`). */
    fun keptCopiesOf(sessionId: String, localId: String): List<OutboxedSend> = synchronized(lock) {
        entries.filter { it.input.sessionId == sessionId && it.keptFrom == localId }.map { it.copy() }
    }

    /** Whether this device carries as many sends as it keeps: another is refused, not an older one dropped (web `outboxIsFull`). */
    fun isFull(): Boolean = synchronized(lock) { entries.size >= capacity }

    /** How many sends are carried now. */
    fun size(): Int = synchronized(lock) { entries.size }

    /**
     * The send's request is leaving this device: a process that comes after a restart will not
     * know what it came to (web `markSendAttempted`) — and this must be on disk before the
     * request goes out, or such a process would take the send for one no request of which had
     * ever left, and post it again without asking the hub first. On disk when this returns.
     */
    suspend fun markAttempted(sessionId: String, localId: String) {
        whenLoaded()
        synchronized(lock) {
            val index = entries.indexOfFirst { it.input.sessionId == sessionId && it.input.localId == localId }
            if (index == -1) return
            entries[index] = entries[index].copy(attemptedAt = now())
            changed()
            writeThrough()
        }
    }

    /**
     * Its request failed and the row stayed in the thread: it must come back as that failed
     * row (web `markSendFailed`). [reason] is why it failed, in the hub's or the line's own
     * words, or null for one only said to have failed. On disk when this returns.
     */
    suspend fun markFailed(sessionId: String, localId: String, reason: String?) {
        whenLoaded()
        synchronized(lock) {
            val index = entries.indexOfFirst { it.input.sessionId == sessionId && it.input.localId == localId }
            if (index == -1) return
            entries[index] = entries[index].copy(failed = reason)
            changed()
            writeThrough()
        }
    }

    /**
     * Its fate is no longer this device's to carry: the hub has it, the composer has it, or it
     * is dropped (web `forgetSend`). On disk when this returns.
     */
    suspend fun forget(sessionId: String, localId: String) {
        whenLoaded()
        synchronized(lock) {
            val index = entries.indexOfFirst { it.input.sessionId == sessionId && it.input.localId == localId }
            if (index == -1) return
            entries.removeAt(index)
            changed()
            writeThrough()
        }
    }

    /** What this session still has here, oldest first (web `listSends`). */
    fun list(sessionId: String): List<OutboxedSend> = synchronized(lock) {
        entries.filter { it.input.sessionId == sessionId }.map { it.copy() }
    }

    /** The sessions that still have a send here. */
    fun sessions(): List<String> = synchronized(lock) { entries.mapTo(LinkedHashSet()) { it.input.sessionId }.toList() }

    /**
     * What became of the sends of one session, as the outbox holds them: on their way (and
     * where in the line), or failed (web `sendOrderRank` + `failedSends`).
     *
     * An entry leaves the outbox when the hub answers its request, a moment before the hub's
     * echo of the row reaches the window with its sequence number; and it stays, saying it
     * failed, when the request failed. So a row still without a sequence number is in one of
     * three states as far as the outbox knows: answered and not echoed yet (no entry), on its
     * way (an entry, and a place in the line), or failed and not said again since ([SendOutboxLine.failed]).
     */
    fun line(sessionId: String): SendOutboxLine = synchronized(lock) {
        val onTheirWay = ArrayList<String>()
        val failed = LinkedHashSet<String>()
        for (entry in entries) {
            if (entry.input.sessionId != sessionId) continue
            if (entry.failed != null) failed += entry.input.localId
            else onTheirWay += entry.input.localId
        }
        SendOutboxLine(onTheirWay = onTheirWay, failed = failed)
    }

    /** Nothing is waiting (web `resetSendOutbox`): the entries of every session go, from here and from disk. */
    suspend fun reset() {
        whenLoaded()
        synchronized(lock) {
            entries.clear()
            changed()
            writeThrough()
        }
    }

    // -------------------------------------------------------- internals --

    /**
     * The write-through, under the same lock as the change: the saves of two changes cannot
     * land out of order, and what a change returned is already what the next process reads.
     * A store that will not answer leaves the entries working for this process.
     */
    private fun writeThrough() {
        runCatching { store.save(entries.toList()) }
    }

    private fun changed() {
        mutableVersion.value += 1
    }
}
