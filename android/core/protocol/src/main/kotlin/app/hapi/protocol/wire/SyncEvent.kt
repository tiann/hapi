package app.hapi.protocol.wire

import kotlinx.serialization.DeserializationStrategy
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject

/**
 * The SSE event union (`SyncEventSchema`, `shared/src/schemas.ts`;
 * `docs/api/client-contract/sse.md` — 13 types, discriminated on `type`).
 * Decode with [SyncEvents.parse]; there is no polymorphic serializer because
 * frames arrive one JSON document per SSE `data:` line and unknown /
 * malformed frames must degrade to [Unknown] instead of throwing.
 *
 * `session-updated` / `session-added` / `machine-updated` keep their `data`
 * raw: resolving full-object vs patch is the caller's job (full [Session] /
 * [Machine] via [HapiJson], patch via [SessionPatches.parse] /
 * [MachinePatches.parse], anything else → REST refetch fallback).
 */
sealed interface SyncEvent {
    val namespace: String?

    @Serializable
    data class SessionAdded(
        override val namespace: String? = null,
        val sessionId: String,
        val data: JsonElement? = null,
    ) : SyncEvent

    @Serializable
    data class SessionUpdated(
        override val namespace: String? = null,
        val sessionId: String,
        /** Full `Session` or `SessionPatch`; absent/unparseable ⇒ refetch. */
        val data: JsonElement? = null,
    ) : SyncEvent

    @Serializable
    data class SessionRemoved(
        override val namespace: String? = null,
        val sessionId: String,
    ) : SyncEvent

    @Serializable
    data class MessageReceived(
        override val namespace: String? = null,
        val sessionId: String,
        val message: DecryptedMessage,
    ) : SyncEvent

    /**
     * The session's repeat and queue tasks changed (`session-tasks-changed`).
     * It names the session only — the tasks themselves are read again
     * (web `useSSE.ts` invalidates `queryKeys.sessionTasks`).
     */
    @Serializable
    data class SessionTasksChanged(
        override val namespace: String? = null,
        val sessionId: String,
    ) : SyncEvent

    /** A bot was created, changed, paused, or archived (`bots-changed`). */
    @Serializable
    data class BotsChanged(
        override val namespace: String? = null,
        val botId: String? = null,
    ) : SyncEvent

    /** A bot's ledger changed (`bot-items-changed`). */
    @Serializable
    data class BotItemsChanged(
        override val namespace: String? = null,
        val sessionId: String,
        val botId: String,
        val itemId: String? = null,
    ) : SyncEvent

    /**
     * History changed structurally (rewind/fork/import/clear): drop the
     * window, tail-sync.
     *
     * A rewind names the boundary it cut from — `reason: 'rewind'` plus the
     * local id of the first row it removed ([truncateFromLocalId]). Everything
     * before that row is still the history the reader has, so the window keeps
     * that prefix and only demands an authoritative latest page underneath it
     * (web `rewindMessageWindow`). Every other invalidation — no reason, or one
     * this client does not know — keeps no rows: it says only that the window
     * is no longer the session.
     */
    @Serializable
    data class MessagesInvalidated(
        override val namespace: String? = null,
        val sessionId: String,
        /** `'rewind'` for a history cut; null for fork/import/clear (and for hubs that predate the field). */
        val reason: String? = null,
        /** Rewind only: the local id of the first removed row — the cut's client boundary. */
        val truncateFromLocalId: String? = null,
    ) : SyncEvent {
        /**
         * The frame is a rewind this client can slice: the hub named both the
         * reason and the boundary. A rewind naming no boundary is dropped by
         * [SyncEvents.parse] (the schema demands one), so a decoded event that
         * is not a rewind is an ordinary invalidation.
         */
        val isRewind: Boolean get() = reason == REASON_REWIND && truncateFromLocalId != null

        companion object {
            /** The one reason `shared/src/schemas.ts` accepts (`z.literal('rewind')`). */
            const val REASON_REWIND: String = "rewind"
        }
    }

    @Serializable
    data class ScheduledMatured(
        override val namespace: String? = null,
        val sessionId: String,
    ) : SyncEvent

    @Serializable
    data class SessionEnded(
        override val namespace: String? = null,
        val sessionId: String,
        /** `'completed' | 'terminated' | 'error' | 'handoff' | 'cleared'`. */
        val reason: String? = null,
    ) : SyncEvent

    /**
     * Not `@Serializable`: built by hand in [SyncEvents.parse] because `data`
     * is tri-state — `Present(JsonNull)` = machine **removed**,
     * `Present(object)` = full `Machine` or `MachinePatch`, [OptionalField.Absent]
     * = refetch machines (`docs/api/client-contract/sse.md`). A nullable
     * `JsonElement?` property would collapse the first and last cases.
     */
    data class MachineUpdated(
        override val namespace: String? = null,
        val machineId: String,
        val data: OptionalField<JsonElement> = OptionalField.Absent,
    ) : SyncEvent

    /**
     * The machine's cached agy model catalog changed. Carries only [machineId]
     * — clients refetch the `GET /api/machines/:id/agy-models` route (see
     * `MachineAgyModelsUpdatedSchema`, `shared/src/schemas.ts`).
     */
    @Serializable
    data class AgyModelsUpdated(
        override val namespace: String? = null,
        val machineId: String,
    ) : SyncEvent

    @Serializable
    data class Toast(
        override val namespace: String? = null,
        val data: Data,
    ) : SyncEvent {
        @Serializable
        data class Data(
            val title: String,
            val body: String,
            val sessionId: String,
            val url: String,
        )
    }

    /** The agent consumed queued user messages: stamp `invokedAt`, leave the queued bar. */
    @Serializable
    data class MessagesConsumed(
        override val namespace: String? = null,
        val sessionId: String,
        val localIds: List<String>,
        val invokedAt: Long,
        /**
         * Live-only: true when the messages were steered into an active turn
         * (not a normal queue drain) — the hub omits the key unless true
         * (`shared/src/schemas.ts:621-623`).
         */
        val steered: Boolean = false,
    ) : SyncEvent

    @Serializable
    data class MessagesIndeterminate(
        override val namespace: String? = null,
        val sessionId: String,
        val localIds: List<String>,
        /**
         * Live marker that the CLI is delivering these rows into the active
         * turn right now (`dispatching: z.literal(true).optional()`,
         * `shared/src/schemas.ts`): the rows are marked "delivery pending"
         * rather than "outcome unknown", and offer no manual retry. Older
         * hubs omit the key — clients conservatively keep the unresolved
         * wording, so absent means false here, not null.
         */
        val dispatching: Boolean = false,
    ) : SyncEvent

    @Serializable
    data class MessagesRequeued(
        override val namespace: String? = null,
        val sessionId: String,
        val localIds: List<String>,
    ) : SyncEvent

    @Serializable
    data class MessageCancelled(
        override val namespace: String? = null,
        val sessionId: String,
        val messageId: String,
        val localId: String? = null,
    ) : SyncEvent

    /** Incremental delta chunk for an in-flight text/reasoning stream (`R3-08`). */
    @Serializable
    data class StreamDelta(
        override val namespace: String? = null,
        val sessionId: String,
        val streamId: String,
        /** `'text' | 'reasoning'`. */
        val kind: String,
        val seq: Long,
        val offset: Int,
        val delta: String,
        val createdAt: Long? = null,
    ) : SyncEvent

    /** Full accumulated baseline sent to a newly subscribed `streamDelta=1` client (`R3-08`). */
    @Serializable
    data class StreamBaseline(
        override val namespace: String? = null,
        val sessionId: String,
        val streamId: String,
        /** `'text' | 'reasoning'`. */
        val kind: String,
        val seq: Long,
        val offset: Int,
        val text: String,
        val createdAt: Long? = null,
    ) : SyncEvent

    /** Terminal marker closing an active delta stream (`R3-08`). */
    @Serializable
    data class StreamEnd(
        override val namespace: String? = null,
        val sessionId: String,
        val streamId: String,
        /** `'text' | 'reasoning'`. */
        val kind: String,
        val finalText: String? = null,
        val localId: String? = null,
        /** `'completed' | 'idle-timeout' | 'session-ended' | 'overflow'`. */
        val reason: String? = null,
    ) : SyncEvent

    /** Staleness-watchdog food; carries no SSE `id`. */
    @Serializable
    data class Heartbeat(
        override val namespace: String? = null,
        val data: Data? = null,
    ) : SyncEvent {
        @Serializable
        data class Data(
            val timestamp: Long,
        )
    }

    /** Subscribe handshake; carries no SSE `id`. */
    @Serializable
    data class ConnectionChanged(
        override val namespace: String? = null,
        val data: Data? = null,
    ) : SyncEvent {
        @Serializable
        data class Data(
            val status: String,
            /** Needed for `POST /api/visibility` reporting. */
            val subscriptionId: String? = null,
            /** `'ok'` = replay is complete, skip resync; `'gap'`/absent = full REST resync. */
            val resume: String? = null,
        )
    }

    /**
     * Unrecognized `type`, or a known `type` whose payload failed to decode
     * (the web reference likewise drops frames failing `safeParse`). Callers
     * treat it as a no-op; [raw] is retained for diagnostics.
     */
    data class Unknown(
        val type: String?,
        val raw: JsonObject? = null,
    ) : SyncEvent {
        override val namespace: String? get() = raw?.get("namespace").stringOrNull
    }
}

object SyncEvents {
    /**
     * Total decode of one SSE `data:` payload. Never throws: invalid JSON,
     * non-object frames, unknown `type`s, and malformed known-type payloads
     * all become [SyncEvent.Unknown].
     */
    fun parse(json: String): SyncEvent {
        val element = try {
            HapiJson.parseToJsonElement(json)
        } catch (_: Exception) {
            return SyncEvent.Unknown(type = null, raw = null)
        }
        return parse(element)
    }

    fun parse(element: JsonElement): SyncEvent {
        val obj = element as? JsonObject ?: return SyncEvent.Unknown(type = null, raw = null)
        val type = obj["type"].stringOrNull ?: return SyncEvent.Unknown(type = null, raw = obj)
        val strategy: DeserializationStrategy<SyncEvent> = when (type) {
            "session-added" -> SyncEvent.SessionAdded.serializer()
            "session-updated" -> SyncEvent.SessionUpdated.serializer()
            "session-removed" -> SyncEvent.SessionRemoved.serializer()
            "message-received" -> SyncEvent.MessageReceived.serializer()
            "messages-invalidated" -> SyncEvent.MessagesInvalidated.serializer()
            "scheduled-matured" -> SyncEvent.ScheduledMatured.serializer()
            "session-ended" -> SyncEvent.SessionEnded.serializer()
            "machine-updated" -> return parseMachineUpdated(obj)
            "machine-agy-models-updated" -> SyncEvent.AgyModelsUpdated.serializer()
            "session-tasks-changed" -> SyncEvent.SessionTasksChanged.serializer()
            "bots-changed" -> SyncEvent.BotsChanged.serializer()
            "bot-items-changed" -> SyncEvent.BotItemsChanged.serializer()
            "toast" -> SyncEvent.Toast.serializer()
            "messages-consumed" -> SyncEvent.MessagesConsumed.serializer()
            "messages-indeterminate" -> SyncEvent.MessagesIndeterminate.serializer()
            "messages-requeued" -> SyncEvent.MessagesRequeued.serializer()
            "message-cancelled" -> SyncEvent.MessageCancelled.serializer()
            "stream-delta" -> SyncEvent.StreamDelta.serializer()
            "stream-baseline" -> SyncEvent.StreamBaseline.serializer()
            "stream-end" -> SyncEvent.StreamEnd.serializer()
            "heartbeat" -> SyncEvent.Heartbeat.serializer()
            "connection-changed" -> SyncEvent.ConnectionChanged.serializer()
            else -> return SyncEvent.Unknown(type = type, raw = obj)
        }
        return try {
            val decoded = normalize(HapiJson.decodeFromJsonElement(strategy, obj))
            if (!isValidStreamEvent(decoded)) {
                SyncEvent.Unknown(type = type, raw = obj)
            } else {
                decoded
            }
        } catch (_: Exception) {
            SyncEvent.Unknown(type = type, raw = obj)
        }
    }

    /**
     * Field-level repairs applied before [isValidStreamEvent]: a rewind whose
     * boundary id is empty (`truncateFromLocalId: ''`) is not a cut this
     * client can slice — the schema demands `min(1)`, so the boundary half of
     * the frame is dropped and the invalidation itself is kept. Dropping the
     * whole frame, as web `safeParse` would, would leave rows the hub already
     * removed on screen.
     */
    private fun normalize(event: SyncEvent): SyncEvent = when (event) {
        is SyncEvent.MessagesInvalidated ->
            if (event.truncateFromLocalId.isNullOrEmpty()) {
                event.copy(truncateFromLocalId = null)
            } else {
                event
            }
        else -> event
    }

    private fun isValidStreamEvent(event: SyncEvent): Boolean = when (event) {
        is SyncEvent.StreamDelta ->
            event.streamId.isNotEmpty()
                && (event.kind == "text" || event.kind == "reasoning")
                && event.seq >= 0L
                && event.offset >= 0
        is SyncEvent.StreamBaseline ->
            event.streamId.isNotEmpty()
                && (event.kind == "text" || event.kind == "reasoning")
                && event.seq >= 0L
                && event.offset >= 0
        is SyncEvent.StreamEnd ->
            event.streamId.isNotEmpty()
                && (event.kind == "text" || event.kind == "reasoning")
        else -> true
    }

    private fun parseMachineUpdated(obj: JsonObject): SyncEvent {
        val machineId = obj["machineId"].stringOrNull
            ?: return SyncEvent.Unknown(type = "machine-updated", raw = obj)
        return SyncEvent.MachineUpdated(
            namespace = obj["namespace"].stringOrNull,
            machineId = machineId,
            data = if (obj.containsKey("data")) {
                OptionalField.Present(obj.getValue("data"))
            } else {
                OptionalField.Absent
            },
        )
    }
}
