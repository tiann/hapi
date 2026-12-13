package app.hapi.data.telemetry

import app.hapi.protocol.wire.TelemetryBatchWire
import app.hapi.protocol.wire.TelemetryContract
import app.hapi.protocol.wire.TelemetryIngestResponseWire
import app.hapi.protocol.wire.TelemetryLevel
import app.hapi.protocol.wire.HapiJson
import kotlin.coroutines.cancellation.CancellationException
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody

/**
 * `POST {baseUrl}/api/telemetry/events` — the Android uplink of the web SDK's
 * `lib/telemetry/uplink.ts`. Carries the self-header
 * ([TelemetryContract.SELF_HEADER]) so the hub's perf middleware and any
 * wrapped client both exempt the SDK's own traffic (self-excitation guard),
 * and the Bearer JWT (never a token in the query — that is the red line the
 * whole design pins).
 */
interface TelemetryUplink {
    /** The batch POST outcome; the caller owns retry/terminal policy. */
    sealed interface Result {
        /** 200 — the hub's ingest counters and negotiated level. */
        data class Accepted(val ingest: TelemetryIngestResponseWire) : Result

        /** A definitive refusal: 400 (bad envelope) / 413 (oversized body). Never retried. */
        data class Rejected(val status: Int) : Result

        /** 404/410 — the endpoint is gone (old hub): disable until the next probe. */
        data class Gone(val status: Int) : Result

        /** 401/429/5xx/transport — retryable with backoff; keeps the negotiated state. */
        data class Retryable(val status: Int?, val message: String?) : Result
    }

    suspend fun post(batch: TelemetryBatchWire): Result
}

/**
 * Production uplink over OkHttp. The client is the caller's: on Android the
 * hub's plain API client (no observation loop exists there, so the web's
 * raw-fetch-vs-authProxy split has no equivalent — the self-header still
 * belts-and-suspenders any wrapped path).
 */
class OkHttpTelemetryUplink(
    private val baseUrl: String,
    private val tokenProvider: suspend () -> String?,
    private val client: OkHttpClient,
    private val ioDispatcher: CoroutineDispatcher = Dispatchers.IO,
) : TelemetryUplink {

    override suspend fun post(batch: TelemetryBatchWire): TelemetryUplink.Result = withContext(ioDispatcher) {
        val body = HapiJson.encodeToString(TelemetryBatchWire.serializer(), batch)
            .toRequestBody(JSON_MEDIA_TYPE)
        val builder = Request.Builder()
            .url("$baseUrl/api/telemetry/events")
            .header("content-type", "application/json")
            .header(TelemetryContract.SELF_HEADER, "1")
        val token = try {
            tokenProvider()
        } catch (cancellation: CancellationException) {
            throw cancellation
        } catch (_: Exception) {
            null
        }
        if (token != null) builder.header("authorization", "Bearer $token")
        try {
            client.newCall(builder.post(body).build()).execute().use { response ->
                when {
                    response.isSuccessful -> {
                        val text = response.body?.string().orEmpty()
                        val ingest = runCatching {
                            HapiJson.decodeFromString(TelemetryIngestResponseWire.serializer(), text)
                        }.getOrDefault(TelemetryIngestResponseWire())
                        TelemetryUplink.Result.Accepted(ingest)
                    }
                    response.code == 400 || response.code == 413 -> TelemetryUplink.Result.Rejected(response.code)
                    response.code == 404 || response.code == 410 -> TelemetryUplink.Result.Gone(response.code)
                    else -> TelemetryUplink.Result.Retryable(response.code, response.message)
                }
            }
        } catch (cancellation: CancellationException) {
            throw cancellation
        } catch (error: Exception) {
            TelemetryUplink.Result.Retryable(null, error.message)
        }
    }

    private companion object {
        val JSON_MEDIA_TYPE = "application/json; charset=utf-8".toMediaType()
    }
}

/** The negotiated level the hub's ingest response carries back (adopted directly, like the web). */
fun TelemetryIngestResponseWire.levelValue(): TelemetryLevel = TelemetryLevel.fromValue(level)
