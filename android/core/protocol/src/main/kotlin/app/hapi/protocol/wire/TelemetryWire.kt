package app.hapi.protocol.wire

import kotlinx.serialization.EncodeDefault
import kotlinx.serialization.Serializable
import kotlinx.serialization.builtins.ListSerializer
import kotlinx.serialization.json.JsonObject

/**
 * Native port of the telemetry contract (`shared/src/telemetry.ts`) — the wire
 * envelope both the Android SDK and the hub ingest speak, plus the shared
 * constants, redaction net, path normalization and fingerprint used by both
 * sides of the pipe.
 *
 * Pipeline parity (web `lib/telemetry/index.ts`): capture → level/kind gate →
 * memory queue (threshold/age flush) → batched `POST /api/telemetry/events`
 * with the self-header; failures park in a disk outbox and retry with
 * exponential backoff. Everything here is fail-silent by contract: a
 * telemetry bug must never become an app bug.
 *
 * Redaction red lines (shared design): cliApiToken/JWT/password/AK-SK never
 * enter any telemetry field; whole URL query strings are stripped
 * ([normalizeApiPath]); conversation text/titles/search terms are never
 * captured (no such field exists in the kind registry).
 */
object TelemetryContract {

    /** Max events per batch (envelope zod + endpoint validation, same source). */
    const val MAX_EVENTS_PER_BATCH = 64

    /** Max serialized bytes of one event's `data` JSON. */
    const val MAX_EVENT_DATA_BYTES = 4 * 1024

    /** hono bodyLimit of `POST /api/telemetry/events`. */
    const val BODY_LIMIT_BYTES = 256 * 1024

    /** Cap of human-readable summary fields (messageHead etc.) after redaction+truncation. */
    const val MAX_MESSAGE_HEAD = 200

    /** Fingerprint cap. */
    const val MAX_FINGERPRINT = 120

    /** Lenient cap of input strings before redaction/truncation (CPU guard). */
    const val MAX_TEXT_FIELD = 1024

    /** The SDK sends this header; hub middleware and web fetch wrapper both exempt it (self-excitation guard). */
    const val SELF_HEADER = "x-hapi-telemetry"

    /** Web-generated, hub-echoed pairing key of the two perf planes. */
    const val TRACE_HEADER = "x-hapi-trace-id"

    // --- queue / flush constants (web `lib/telemetry/state.ts`) ---------------

    /** Memory queue hard cap; overflow drops the oldest events and counts them. */
    const val MAX_QUEUE_EVENTS = 500

    /** Flush when the queue holds at least this many events. */
    const val FLUSH_COUNT_THRESHOLD = 32

    /** Flush when accumulated serialized events reach this size. */
    const val FLUSH_BYTES_THRESHOLD = 24 * 1024

    /** Flush when the oldest queued event ages past this (L1). */
    const val FLUSH_AGE_MS_L1 = 60_000L

    /** L2+ is a debugging level: fresher data, 30s. */
    const val FLUSH_AGE_MS_L2PLUS = 30_000L

    /** Stop adding events to a normal batch here (headroom under [BODY_LIMIT_BYTES]). */
    const val BATCH_BYTES_CEILING = 200 * 1024

    /** Disk outbox hard cap; overflow drops the oldest events. */
    const val OUTBOX_MAX_BYTES = 256 * 1024

    /** Retry the `/api/features` capability probe this often (old-hub re-negotiation). */
    const val RETRY_PROBE_MS = 30 * 60_000L

    /** Refresh the negotiated level at most this often after a successful flush. */
    const val LEVEL_REFRESH_MS = 5 * 60_000L

    /** Exponential flush backoff: 1s → 2s → … capped at 5min (storm damping). */
    const val BACKOFF_START_MS = 1_000L
    const val BACKOFF_MAX_MS = 5 * 60_000L

    /**
     * Whole-event serialized size gate, in UTF-8 BYTES. The hub enforces
     * [MAX_EVENT_DATA_BYTES] on the wire encoding; 3900 leaves room for the
     * envelope (id/ts/seq/domain/kind/level ≈ 200 B) under the 4096 data cap
     * (CJK chars are 3 UTF-8 bytes but 1 UTF-16 unit — count bytes, not chars).
     */
    const val EVENT_TOTAL_BYTES_CEILING = 3900

    /** Plausible wall-clock floor for event `ts` (2000-01-01 UTC). */
    const val TS_MIN_MS = 946684800000L

    // --- redaction net (second net; the kind registry's whitelist is the first) --

    private val REDACTIONS: List<Pair<Regex, String>> = listOf(
        Regex("""Bearer\s+[A-Za-z0-9._~+/=-]{4,}""", RegexOption.IGNORE_CASE) to "Bearer [redacted]",
        Regex("""sk-[A-Za-z0-9_-]{6,}""") to "sk-[redacted]",
        Regex("""eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_.-]{4,}""") to "[redacted-jwt]",
        Regex("""eyJ[A-Za-z0-9._-]{16,}""") to "[redacted-jwt]",
        Regex("""([?&;\s"'_]token=)[^&\s"']+""", RegexOption.IGNORE_CASE) to "$1[redacted]",
    )

    /** Redact first, truncate second (truncating a redacted string cannot re-expose a credential). */
    fun sanitizeTelemetryText(input: String, maxLen: Int = MAX_MESSAGE_HEAD): String {
        var value = input
        for ((pattern, replacement) in REDACTIONS) value = pattern.replace(value, replacement)
        return if (value.length > maxLen) value.substring(0, maxLen) else value
    }

    // --- path normalization (client rows and hub rows join byte-for-byte) ------

    private val UUID_SEGMENT = Regex("""^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$""", RegexOption.IGNORE_CASE)
    private val LONG_HEX_SEGMENT = Regex("""^[0-9a-f]{16,}$""", RegexOption.IGNORE_CASE)
    private val LONG_NUMBER_SEGMENT = Regex("""^\d{4,}$""")

    /**
     * Strip the whole query string (a token in the query is a first-class red
     * line) and fold uuid / long hex / long numeric segments to `:id`.
     * [method] is accepted to pin the shared call signature; the template
     * itself never contains it.
     */
    fun normalizeApiPath(method: String, path: String): String {
        val noQuery = path.substringBefore('?').substringBefore('#')
        val segments = noQuery.split('/').map { segment ->
            when {
                segment.isEmpty() -> segment
                UUID_SEGMENT.matches(segment) || LONG_HEX_SEGMENT.matches(segment) ||
                    LONG_NUMBER_SEGMENT.matches(segment) -> ":id"
                else -> segment
            }
        }
        var template = segments.joinToString("/")
        if (template.length > 1 && template.endsWith("/")) template = template.dropLast(1)
        return if (template.length > 256) template.substring(0, 256) else template
    }

    // --- fingerprint (djb2, client-side; the server only stores it) ------------

    /**
     * Web `telemetryFingerprint`: djb2 over `name|detail`, rendered as
     * `<name-prefix>:<uint32-hex>`. The hash walks UTF-16 code units exactly
     * like the JS original so both platforms produce the same value.
     */
    fun fingerprint(name: String, detail: String = ""): String {
        val input = "$name|$detail"
        var hash = 5381
        for (i in input.indices) {
            hash = ((hash shl 5) + hash + input[i].code)
        }
        val unsigned = (hash.toLong() and 0xFFFFFFFFL).toString(16)
        val prefix = if (name.length > 64) name.substring(0, 64) else name
        return "$prefix:$unsigned".let { if (it.length > MAX_FINGERPRINT) it.substring(0, MAX_FINGERPRINT) else it }
    }

    /** Web `isPlausibleTelemetryTs`: finite, within [2000-01-01, now+366d] wall clock. */
    fun isPlausibleTs(ts: Long, nowMs: Long): Boolean =
        ts >= TS_MIN_MS && ts <= nowMs + 366L * 86_400_000L
}

/** Telemetry level: 0 off / 1 metadata (default) / 2 detailed+sampled / 3 full debug. */
enum class TelemetryLevel(val value: Int) {
    OFF(0),
    METADATA(1),
    DETAILED(2),
    DEBUG(3);

    companion object {
        fun fromValue(raw: Int?): TelemetryLevel = when {
            raw == null || raw <= 0 -> OFF
            raw == 1 -> METADATA
            raw == 2 -> DETAILED
            else -> DEBUG
        }
    }
}

/** Event domain — selects the hub-side table (ux/diag → telemetry_events, perf → perf_*). */
enum class TelemetryDomain(val wireId: String) {
    UX("ux"),
    DIAG("diag"),
    PERF("perf");

    companion object {
        fun fromWireId(raw: String?): TelemetryDomain? = entries.firstOrNull { it.wireId == raw }
    }
}

/**
 * One telemetry event (web `TelemetryEventSchema`). [id] is the idempotency
 * key (`INSERT OR IGNORE` hub-side — re-delivery after an unconfirmed flush
 * is harmless); [seq] is a device-local monotonic order hint.
 */
@Serializable
data class TelemetryEventWire(
    /** UUID — idempotency key, duplicate delivery ignored hub-side. */
    val id: String,
    /** Wall-clock ms of capture. */
    val ts: Long,
    /** Device-internal monotonic sequence (dropped-batch / reordering detection). */
    val seq: Long,
    val domain: String,
    val kind: String,
    val level: Int,
    val severity: String? = null,
    val sessionId: String? = null,
    val fingerprint: String? = null,
    /** Whitelisted per-kind payload; the hub validates against its registry. */
    val data: JsonObject = JsonObject(emptyMap()),
)

/** Device identity of the reporting client (web `TelemetryDeviceSchema`). */
@Serializable
data class TelemetryDeviceWire(
    /** Random once-per-install id; not a credential and not a cross-namespace tracker. */
    val id: String,
    /** Web: browser/pwa/berry/telegram. Android reports `berry`. */
    val kind: String,
    /** Web: direct/cf-orange/local. Android reports `direct`. */
    val origin: String,
    val dev: Boolean? = null,
)

/** Honest-delivery counters of a batch (web `TelemetryBatchSchema.meta`). */
@Serializable
data class TelemetryBatchMetaWire(
    val droppedOldest: Long? = null,
    val flushFailures: Long? = null,
    val serverRejected: Long? = null,
    val serverDroppedByLevel: Long? = null,
)

/**
 * `POST /api/telemetry/events` body. [schema] is pinned to 1 like the web;
 * [appVersion] is the client's own build label.
 */
@Serializable
data class TelemetryBatchWire(
    @EncodeDefault(EncodeDefault.Mode.ALWAYS)
    val schema: Int = 1,
    val device: TelemetryDeviceWire,
    val appVersion: String,
    val events: List<TelemetryEventWire>,
    val meta: TelemetryBatchMetaWire? = null,
)

/** `POST /api/telemetry/events` 200 body (accepted/rejected/droppedByLevel/level). */
@Serializable
data class TelemetryIngestResponseWire(
    val ok: Boolean = true,
    val accepted: Long = 0,
    val rejected: Long = 0,
    val droppedByLevel: Long = 0,
    val level: Int = 0,
)

/**
 * Kind registry — every legal `(domain, kind)` pair with the minimum level
 * the client must be at to capture it (the hub drops `minLevel > level`
 * events again, server-side). The data whitelist itself lives hub-side; the
 * native SDK only gates on domain/minLevel and its own byte ceiling.
 */
object TelemetryKinds {

    data class Spec(val domain: TelemetryDomain, val minLevel: Int)

    val REGISTRY: Map<String, Spec> = buildMap {
        fun kind(name: String, domain: TelemetryDomain, minLevel: Int) {
            put(name, Spec(domain, minLevel))
        }
        // ux domain → telemetry_events
        kind("session_open", TelemetryDomain.UX, 1)
        kind("session_close", TelemetryDomain.UX, 1)
        kind("data_loaded", TelemetryDomain.UX, 1)
        kind("session_open_trace", TelemetryDomain.UX, 1)
        kind("client_window_inventory", TelemetryDomain.UX, 1)
        kind("session_pause_resume", TelemetryDomain.UX, 2)
        kind("session_pin", TelemetryDomain.UX, 2)
        kind("session_switch", TelemetryDomain.UX, 2)
        // diag domain → telemetry_events
        kind("js_error", TelemetryDomain.DIAG, 1)
        kind("promise_rejection", TelemetryDomain.DIAG, 1)
        kind("render_error", TelemetryDomain.DIAG, 1)
        kind("sse_anomaly", TelemetryDomain.DIAG, 1)
        kind("load_incomplete", TelemetryDomain.DIAG, 1)
        kind("load_slow", TelemetryDomain.DIAG, 1)
        kind("send_stall", TelemetryDomain.DIAG, 1)
        kind("turn_latency", TelemetryDomain.DIAG, 1)
        kind("handled_error", TelemetryDomain.DIAG, 1)
        // perf domain → perf_* tables
        kind("http", TelemetryDomain.PERF, 1)
        kind("sse_episode", TelemetryDomain.PERF, 1)
        kind("web_vital", TelemetryDomain.PERF, 2)
    }

    fun spec(kind: String): Spec? = REGISTRY[kind]
}

/** Serializer reuse for the disk outbox (list of events, oldest first). */
val TelemetryEventListSerializer = ListSerializer(TelemetryEventWire.serializer())
