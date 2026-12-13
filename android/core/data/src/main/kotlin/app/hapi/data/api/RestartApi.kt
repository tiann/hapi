package app.hapi.data.api

import app.hapi.protocol.wire.HapiJson
import app.hapi.protocol.wire.SessionRestartCodes
import app.hapi.protocol.wire.SessionRestartRun
import app.hapi.protocol.wire.sessionRestartRunIdInProgress
import kotlinx.serialization.Serializable

/**
 * What the hub's answers to a restart mean to the page that asked
 * (`hub/src/web/routes/maintenance.ts`, `hub/src/web/routes/sessions.ts`,
 * 2026-12-10). The web twin is `runInProgressId` in
 * `web/src/hooks/useSessionRestartAll.ts` plus the `ApiError` branches of the
 * same hook; the codes themselves are in [SessionRestartCodes].
 */

/**
 * The run id a "one is already running" refusal (`409 run_in_progress`) points
 * at, or null when the refusal is another one — or names no readable run. The
 * page takes that run up instead of telling the operator their click failed:
 * the click's intent — these sessions restarted — is the running run's.
 */
fun sessionRestartRunInProgressId(error: Throwable): String? {
    if (error !is ApiError || error.status != 409 || error.code != SessionRestartCodes.RUN_IN_PROGRESS) return null
    return sessionRestartRunIdInProgress(error.body)
}

/**
 * `403`: restarting every session is the hub owner's call
 * (`namespace_forbidden`). The page says so in the operator's language rather
 * than as a generic failure — nothing is broken, this account is not the owner.
 */
fun isSessionRestartOwnerOnly(error: Throwable): Boolean =
    error is ApiError && error.status == 403

/** `409 run_not_running`: the run came to an end between the click and the cancel. */
fun isSessionRestartRunNotRunning(error: Throwable): Boolean =
    error is ApiError && error.status == 409 && error.code == SessionRestartCodes.RUN_NOT_RUNNING

/**
 * The hub's code of a run it dropped but remembers the end of (`410 Gone`,
 * `hub/src/web/routes/maintenance.ts` `runGone`). Not in [SessionRestartCodes]
 * yet: the page is the only place that reads the tombstone today.
 */
private const val RUN_EXPIRED: String = "run_expired"

/**
 * `404 run_not_found`: the hub no longer keeps the run (a restart of the hub, or
 * a run aged out). Asking again asks the same, so the page stops asking — the
 * end of a run that has a tombstone arrives as the `410` below, which is an
 * answer rather than this one (2026-12-11 audit, R2-01).
 */
fun isSessionRestartRunNotFound(error: Throwable): Boolean =
    error is ApiError && error.status == 404

/**
 * The run a `410 run_expired` carries (`{ code: "run_expired", run: {…} }`):
 * a run the hub no longer keeps, with how it ended and one row per session. The
 * page reads it as the run's own last word — it writes the run and its terminal
 * stage and stops polling — instead of retrying a question whose answer cannot
 * change (web `expiredSessionRestartRun`).
 *
 * Null unless the answer is exactly that: the `410` **and** the code **and** a
 * `run` this build can read **and** a run that has ended (a tombstone for a run
 * still going is not one, and settling on it would stop the watch on a run the
 * hub is still carrying out). Anything less is a failure the page says out loud,
 * never a run it invents.
 */
fun sessionRestartExpiredRun(error: Throwable): SessionRestartRun? {
    if (error !is ApiError || error.status != 410 || error.code != RUN_EXPIRED) return null
    val body = error.body ?: return null
    val run = try {
        HapiJson.decodeFromString(RestartExpiredBody.serializer(), body).run
    } catch (_: Exception) {
        null
    }
    return run?.takeIf { !it.isRunning }
}

/** The tombstone's envelope: `{ error, code, run }` — only the run is the page's. */
@Serializable
private data class RestartExpiredBody(val run: SessionRestartRun? = null)

/**
 * A poll that asking again will not improve: signed out (401 — the answer is
 * the same until the token is back) or a hub that cannot say what it is
 * running (503, `restart_disabled` included). Every other failure is tried
 * again a few times before the page stops asking.
 */
fun isSessionRestartPollFatal(error: Throwable): Boolean =
    error is ApiError && (error.status == 401 || error.status == 503)
