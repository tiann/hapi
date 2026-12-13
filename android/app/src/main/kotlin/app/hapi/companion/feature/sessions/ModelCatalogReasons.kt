package app.hapi.companion.feature.sessions

import android.content.Context
import app.hapi.companion.R

/**
 * Why a model of the hub's catalog cannot be used where the session runs, in
 * the page's words (web `formatModelUnavailableReason` over
 * `modelCatalog.reason.*`). The hub gives a code — on a picker row
 * (`unavailableReason`), or in the refusal of a switch (`reasonCode`) — and
 * the same code is the same sentence in both places:
 *
 * - `http-401` / `http-403`: the gateway refused the key;
 * - `network` / `timeout`: the machine cannot connect;
 * - `machine-offline`: the key is on another machine, and no machine holding
 *   one is connected;
 * - `machine-old-runner`: one is, but its hapi is of a build that cannot make
 *   the call;
 * - `session-started-before-catalog`: the session's agent process was started
 *   before the catalog existed and cannot be moved (a refusal only);
 * - `session-started-locally`: the session was resumed from a terminal, so it
 *   has no way to call another machine's gateway (a refusal only);
 * - `model-missing`: ticked by the owner, so listed, but the gateway did not
 *   offer it the last time the catalog was read — the thing to do is read
 *   the machine again, not bring a machine online;
 * - `catalog-unavailable`: a create named a model of the catalog and the hub
 *   could not get the plan that puts it on its gateway (a refused create
 *   only);
 * - anything else, `no-key` and `not-mounted` included: this machine cannot
 *   use it.
 */
fun modelUnavailableReasonRes(reasonCode: String?): Int = when (reasonCode) {
    "http-401", "http-403" -> R.string.model_catalog_reason_bad_key
    "network", "timeout" -> R.string.model_catalog_reason_unreachable
    "machine-offline" -> R.string.model_catalog_reason_machine_offline
    "machine-old-runner" -> R.string.model_catalog_reason_machine_old_runner
    "session-started-before-catalog" -> R.string.model_catalog_reason_started_before_catalog
    "session-started-locally" -> R.string.model_catalog_reason_started_locally
    "model-missing" -> R.string.model_catalog_reason_model_missing
    "catalog-unavailable" -> R.string.model_catalog_reason_catalog_unavailable
    else -> R.string.model_catalog_reason_unavailable
}

/** [modelUnavailableReasonRes] said in the page's language. */
fun modelUnavailableReason(context: Context, reasonCode: String?): String =
    context.getString(modelUnavailableReasonRes(reasonCode))

/**
 * The same sentences in English (the web's `en.ts`), for a seam that has no
 * `Context` to resolve a resource in (`NewSessionStrings` in JVM tests).
 * `ModelCatalogStringsTest` holds them to the app's English table.
 */
fun modelUnavailableReasonEn(reasonCode: String?): String = when (reasonCode) {
    "http-401", "http-403" -> "Wrong key"
    "network", "timeout" -> "This machine can't connect"
    "machine-offline" -> "That machine is offline"
    "machine-old-runner" -> "That machine's hapi needs an update"
    "session-started-before-catalog" ->
        "This session was started before the model list existed. Reopen it once to switch to a model of another gateway."
    "session-started-locally" ->
        "This session was resumed from a terminal. Reopen it once to switch to a model of another gateway."
    "model-missing" -> "The gateway did not list this model last time"
    "catalog-unavailable" ->
        "The model list could not answer right now. Try again in a moment, or pick a model of this machine's own."
    else -> "This machine can't use it"
}
