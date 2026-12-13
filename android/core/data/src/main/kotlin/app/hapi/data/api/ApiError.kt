package app.hapi.data.api

import app.hapi.protocol.wire.AttachedJob
import app.hapi.protocol.wire.HapiJson
import app.hapi.protocol.wire.boolOrNull
import app.hapi.protocol.wire.objOrNull
import app.hapi.protocol.wire.stringOrNull
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonNull

/**
 * Non-2xx hub response (`docs/api/client-contract/errors.md`), the native twin
 * of the web `ApiError` (`web/src/api/client.ts`).
 *
 * Error bodies are `{error: string, code?: string}`. Branch on
 * `(status, code)` — [code] is the stable machine discriminator (e.g.
 * `session_inactive`, `rpc_target_missing`); when the body has no `code`, the
 * web reference falls back to the `error` string as a pseudo-code, mirrored
 * here — fine for logging, never for logic. [body] keeps the raw text for
 * detail views.
 */
class ApiError(
    val status: Int,
    val code: String? = null,
    val body: String? = null,
    message: String = "HTTP $status${if (body.isNullOrEmpty()) "" else ": $body"}",
) : Exception(message) {

    companion object {
        /** Builds an [ApiError] from a response's status + raw body text. */
        fun from(status: Int, body: String?): ApiError = ApiError(
            status = status,
            code = parseErrorCode(body),
            body = body?.takeIf { it.isNotEmpty() },
        )

        /**
         * `code` if present, else the `error` string as pseudo-code
         * (`parseErrorCode` in the web reference); null for non-JSON bodies.
         */
        fun parseErrorCode(body: String?): String? {
            if (body.isNullOrBlank()) return null
            val parsed = try {
                Json.parseToJsonElement(body)
            } catch (_: Exception) {
                return null
            }.objOrNull ?: return null
            return parsed["code"].stringOrNull ?: parsed["error"].stringOrNull
        }
    }
}

/**
 * The request went out and the client stopped waiting for its answer (web
 * `ApiTimeoutError`): thrown by [HapiApi] when an endpoint's graded
 * `callTimeout` expires, carrying how many seconds it waited.
 */
class RequestTimedOutException(val seconds: Long) :
    java.io.IOException("No answer from the hub within ${seconds}s")

/** The hub's stable code for "a running attached job outlives the session" (`DELETE /sessions/:id` 409). */
private const val ATTACHED_JOB_RUNNING_CODE = "attached_job_running"

/**
 * The same refusal as `DELETE /sessions/:id/jobs/:jobKey` words it — a **live
 * meter** the hub will not let go of (`DeleteSessionJobOutcome = 'live'`,
 * `hub/src/store/sessionJobs.ts`). Read here as well so one vocabulary covers
 * both routes: whichever code a hub sends, the client treats the 409 as a
 * live attached job rather than as a run-generation mismatch.
 */
private const val ATTACHED_JOB_LIVE_CODE = "attached_job_live"

/** Both codes of a hub refusing to let go of a **live** meter. */
private val LIVE_ATTACHED_JOB_CODES = setOf(ATTACHED_JOB_RUNNING_CODE, ATTACHED_JOB_LIVE_CODE)

/** "attached job", the phrase the hub's conflict sentences carry (web `/attached job/i`). */
private const val ATTACHED_JOB_PHRASE = "attached job"

/** The hub's own `error` sentence of an [ApiError] body (`{error: string}`), when it says one. */
private fun hubErrorSentence(body: String?): String? {
    if (body.isNullOrBlank()) return null
    val parsed = try {
        Json.parseToJsonElement(body)
    } catch (_: Exception) {
        return null
    }.objOrNull ?: return null
    return parsed["error"].stringOrNull?.trim()?.takeIf { it.isNotEmpty() }
}

/**
 * tiann/hapi#1404, the native twin of web `isAttachedJobDeleteConflict`
 * (`web/src/lib/deleteSessionError.ts`): the hub refuses
 * `DELETE /sessions/:id` with 409 while a running attached job outlives the
 * session — both in the route guard (`attached_job_running`) and in
 * `SyncEngine.deleteSession`, which maps the same sentence to a bare 409.
 *
 * The web tests the message `apiErrorMessage` would show — the hub's `error`
 * sentence, falling back to the code — for `attached job`. The code counts
 * wherever it lives ([ApiError.code], or the body of an error built by hand
 * that never derived one), with or without a `job.label`;
 * `session_active` never matches: that conflict is the archive flow's, and
 * its copy must not promise a job.
 */
fun isAttachedJobDeleteConflict(error: Throwable): Boolean {
    if (error !is ApiError || error.status != 409) return false
    val code = error.code ?: error.body?.let(ApiError::parseErrorCode)
    if (code in LIVE_ATTACHED_JOB_CODES) return true
    val said = hubErrorSentence(error.body) ?: code
    return said?.contains(ATTACHED_JOB_PHRASE, ignoreCase = true) == true
}

/**
 * The 409 of `DELETE /sessions/:id/jobs/:jobKey` when the row is still
 * reporting (`attached_job_running` — or `attached_job_live`, the same refusal
 * under its job-route name). The client never names a live meter on purpose;
 * this is the race where a row that looked stale started reporting again
 * between the list and the erase, and it must stop the session delete rather
 * than be swallowed as a generation mismatch.
 */
fun isLiveAttachedJobRefusal(error: Throwable): Boolean {
    if (error !is ApiError || error.status != 409) return false
    val code = error.code ?: error.body?.let(ApiError::parseErrorCode)
    return code in LIVE_ATTACHED_JOB_CODES
}

/**
 * What a 409 `attached_job_running` says of the job that kept the session from
 * being deleted (web `DeleteSessionDialog`'s `conflict`): the [job] itself.
 *
 * It carries no "may clear" flag any more. The hub's delete routes refuse over a
 * row that is **live** by the read that produced the refusal, so a
 * `canClearStale` there could only ever say `false`, and a client branch that read
 * `true` as "clear that record and retry" could never run (2026-12-11 audit, B).
 * "Does this session have a stale record at all?" is `GET /sessions/:id/jobs`'s
 * `primaryState`, and a record the restart plan named is removed through
 * `POST /sessions/:id/jobs/:key/clear-stale` — not through a delete.
 */
class AttachedJobDeleteConflict(val job: AttachedJob)

/**
 * The [AttachedJobDeleteConflict] a delete refusal names, or null when the
 * refusal is not that conflict or names no job the client can read (the
 * web's `parseAttachedJob` returning null falls through to the hub's own
 * sentence). Total: a half-shaped `job` is no job.
 */
fun attachedJobDeleteConflict(error: Throwable): AttachedJobDeleteConflict? {
    if (!isAttachedJobDeleteConflict(error) || error !is ApiError) return null
    val parsed = error.body?.let { body ->
        try {
            Json.parseToJsonElement(body).objOrNull
        } catch (_: Exception) {
            null
        }
    } ?: return null
    val jobElement = parsed["job"]?.takeUnless { it is JsonNull } ?: return null
    val job = try {
        HapiJson.decodeFromJsonElement(AttachedJob.serializer(), jobElement)
    } catch (_: Exception) {
        return null
    }
    return AttachedJobDeleteConflict(job)
}

/** The hub's stable code of a refused stale-job clearing: the record moved under the confirmation (`POST .../clear-stale` 409). */
private const val JOB_CHANGED_CODE = "job_changed"

/** The 409 `job_changed` of `clear-stale`: the job's generation or heartbeat no longer matches what the operator confirmed. */
fun isJobChanged(error: Throwable): Boolean =
    error is ApiError && error.status == 409 && error.code == JOB_CHANGED_CODE
