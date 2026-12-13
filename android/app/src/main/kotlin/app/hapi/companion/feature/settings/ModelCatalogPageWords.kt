package app.hapi.companion.feature.settings

import androidx.annotation.StringRes
import app.hapi.companion.R
import app.hapi.data.api.ApiError
import app.hapi.protocol.wire.ModelCallAuditRow
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import app.hapi.protocol.wire.HapiJson
import app.hapi.protocol.wire.ModelCatalogMachineStatus
import app.hapi.protocol.wire.ModelCatalogModel
import app.hapi.protocol.wire.ModelCatalogSourceView
import java.util.Locale

/**
 * What the model page says of a machine and of a call that went through the hub
 * — the native twin of `web/src/components/settings/ModelCatalogMachines.tsx`,
 * `ModelCatalogCalls.tsx` and `web/src/lib/modelCatalogLabels.ts`.
 *
 * The hub writes codes and the page has the words: a call's `reasonCode`, the
 * `code` of a failed read, and the `end` a call came to. A code this version has
 * not learned falls back to the hub's own sentence where it wrote one, and to
 * the code itself otherwise — never to a made-up translation.
 */

/** Why a read of a machine failed, in the page's words; a code it has no words for is shown as the code. */
@StringRes
internal fun modelCatalogReadErrorRes(code: String?): Int? = when (code) {
    "timeout" -> R.string.settings_models_machine_read_error_timeout
    "runner-not-connected" -> R.string.settings_models_machine_read_error_runner_not_connected
    "bad-answer" -> R.string.settings_models_machine_read_error_bad_answer
    "runner-error" -> R.string.settings_models_machine_read_error_runner_error
    "busy" -> R.string.settings_models_machine_read_error_busy
    "not-capable" -> R.string.settings_models_machine_read_error_not_capable
    else -> null
}

/**
 * The chip's short reason for a probe's code, under a model's row (web
 * `formatChipUnavailableReason`): a refused key, a gateway the machine cannot
 * connect to, no key anywhere, a machine that is away, a hapi that cannot relay
 * — and "can't use" for a code this build has no words of its own for, as the
 * web says it too. `null`/blank keeps the generic words.
 */
@StringRes
internal fun modelCatalogChipReasonRes(reasonCode: String?): Int = when (reasonCode) {
    "http-401", "http-403" -> R.string.settings_models_chip_reason_bad_key
    "network", "timeout" -> R.string.settings_models_chip_reason_unreachable
    "no-key" -> R.string.settings_models_chip_reason_no_key
    "machine-offline" -> R.string.settings_models_chip_reason_machine_offline
    "machine-old-runner" -> R.string.settings_models_chip_reason_machine_old_runner
    else -> R.string.settings_models_chip_reason_unavailable
}

/** The hub's code of a refused model-list action that is not a failure (`web MACHINE_ACTION_WORDS`). */
internal const val MACHINE_HANDLERS_NOT_REGISTERED: String = "handlers-not-registered"

/**
 * The name of an agent as the page calls it — `Claude Code`, `DSH` — for the
 * key-holder line that says whose key it is (`AGENT_LABEL_KEY` on the web).
 */
@StringRes
internal fun modelCatalogAgentLabelRes(agent: String): Int =
    if (agent == "dsh") R.string.settings_models_flavor_dsh else R.string.settings_models_flavor_claude

/**
 * Whether a key holder is online or away, in the page's words (P6w): the
 * machine row's own `Online` / `Offline`, decided by [modelCatalogKeyHolderOnline]
 * — the hub's `online` flag and nothing else, so a machine whose relay is down
 * still reads online here, as the web's holder dot does.
 */
@StringRes
internal fun modelCatalogKeyHolderStateRes(machine: ModelCatalogMachineStatus): Int =
    if (modelCatalogKeyHolderOnline(machine)) {
        R.string.settings_models_machine_online
    } else {
        R.string.settings_models_machine_offline
    }

/**
 * When any of a machine's gateways was last tried from it, as the hub's status
 * has it (-1 when none was): a note that a machine's runner is "not back yet" is
 * true against this, and goes once the status shows a later moment (web
 * `machineLastTriedAt`).
 */
internal fun machineLastTriedAt(machine: ModelCatalogMachineStatus): Long =
    machine.reachability.values.fold(-1L) { latest, entry -> maxOf(latest, entry.checkedAt ?: -1L) }

/** What an ask of a machine came to: a failure, or an answer that is merely a note. */
internal sealed interface MachineActionOutcome {
    /** The hub's own sentence (or the page's when there is none), said as a failure. */
    data class Error(val message: String) : MachineActionOutcome

    /**
     * Not a failure: the machine's runner is not connected yet, nothing was tried,
     * and its gateways are tried again on their own once it is (the hub's
     * `handlers-not-registered`). Said under the row, and gone once the machine's
     * last `checkedAt` moves.
     */
    data object NotYetConnected : MachineActionOutcome
}

/**
 * What an ask of a machine came to, by the hub's refusal code (web
 * `machineActionOutcome`): the one code that is not a failure is a note; anything
 * else is an error, said in the hub's own sentence where its body carries one
 * (`{error: …}`) and in the ask's fallback where it does not.
 */
internal fun machineActionOutcome(error: Throwable, fallback: String): MachineActionOutcome =
    if (error is ApiError && error.code == MACHINE_HANDLERS_NOT_REGISTERED) {
        MachineActionOutcome.NotYetConnected
    } else {
        // Only the hub's answer is worth quoting. A socket that closed has a Java sentence for a reader of stack
        // traces, not for an operator: the page's own words stand in.
        MachineActionOutcome.Error(
            (error as? ApiError)
                ?.let { hubSentence(it.body) ?: it.message?.takeIf { message -> message.isNotBlank() } }
                ?: fallback,
        )
    }

/** The hub's own `error` sentence of a refusal body, when it wrote one. */
private fun hubSentence(body: String?): String? {
    if (body.isNullOrBlank()) return null
    val parsed = try {
        HapiJson.parseToJsonElement(body)
    } catch (_: Exception) {
        return null
    } as? JsonObject ?: return null
    return (parsed["error"] as? JsonPrimitive)?.content?.trim()?.takeIf { it.isNotEmpty() }
}

/**
 * How a call ended, in the page's words: `Done`, `Cancelled`, `Failed`, or
 * `Refused` for one the hub would not pass on at all (web `calls.end.*`).
 */
@StringRes
internal fun modelCatalogCallEndRes(tone: String): Int = when (tone) {
    "ok" -> R.string.settings_models_calls_end_ok
    "cancelled" -> R.string.settings_models_calls_end_cancelled
    "error" -> R.string.settings_models_calls_end_error
    "refused" -> R.string.settings_models_calls_end_refused
    else -> R.string.settings_models_calls_end_ok
}

/** `gateway-<status>`: the hub kept only the status the gateway answered with, in the code. */
private val GATEWAY_STATUS_CODE = Regex("^gateway-(\\d{3})$")

/**
 * The status the gateway answered with, when the hub has one for the call: from
 * the row, or from the code of a row that kept only that. Null when nothing was
 * heard from the gateway (web `callGatewayStatus`).
 */
internal fun modelCatalogCallGatewayStatus(call: ModelCallAuditRow): Int? {
    call.status?.let { return it }
    val code = call.reasonCode ?: return null
    return GATEWAY_STATUS_CODE.matchEntire(code)?.groupValues?.get(1)?.toIntOrNull()
}

/**
 * Why the call did not end well, by the hub's reason code (web `REASON_KEY_OF`,
 * the 23 codes the hub keeps a row for). Null when the gateway's status says it
 * all (`gateway-<status>`) and when there is no code at all — the caller then
 * says the hub's own sentence, which is what a row from before the hub kept
 * codes has.
 */
@StringRes
internal fun modelCatalogCallReasonRes(code: String?): Int? = when (code) {
    null -> null
    "token-unknown" -> R.string.settings_models_calls_reason_token_unknown
    "token-expired" -> R.string.settings_models_calls_reason_token_expired
    "gateway-not-given" -> R.string.settings_models_calls_reason_gateway_not_given
    "gateway-unknown" -> R.string.settings_models_calls_reason_gateway_unknown
    "body-too-large" -> R.string.settings_models_calls_reason_body_too_large
    "holder-offline" -> R.string.settings_models_calls_reason_holder_offline
    "holder-relay-disconnected" -> R.string.settings_models_calls_reason_holder_relay_disconnected
    "holder-not-connected" -> R.string.settings_models_calls_reason_holder_not_connected
    "runner-not-admitted" -> R.string.settings_models_calls_reason_runner_not_admitted
    "runner-no-key" -> R.string.settings_models_calls_reason_runner_no_key
    "runner-ack-timeout" -> R.string.settings_models_calls_reason_runner_ack_timeout
    "gateway-unreachable" -> R.string.settings_models_calls_reason_gateway_unreachable
    "gateway-unreachable-timeout" -> R.string.settings_models_calls_reason_gateway_unreachable_timeout
    "gateway-unreachable-tls" -> R.string.settings_models_calls_reason_gateway_unreachable_tls
    "gateway-first-byte-timeout" -> R.string.settings_models_calls_reason_gateway_first_byte_timeout
    "gateway-stream-idle-timeout" -> R.string.settings_models_calls_reason_gateway_stream_idle_timeout
    "holder-went-away" -> R.string.settings_models_calls_reason_holder_went_away
    "holder-frame-dropped" -> R.string.settings_models_calls_reason_holder_frame_dropped
    "hub-time-limit" -> R.string.settings_models_calls_reason_hub_time_limit
    "catalog-switched-off" -> R.string.settings_models_calls_reason_catalog_switched_off
    "runner-error" -> R.string.settings_models_calls_reason_runner_error
    "cancelled" -> R.string.settings_models_calls_reason_cancelled
    else -> null
}

/** A call's reason as the page can say it: its own words, or text the hub wrote (which is never translated here). */
internal sealed interface ModelCallReasonText {
    /** A sentence of this app's own, resolved by the caller (a composable resolves it, a test reads its id). */
    data class Words(@StringRes val res: Int) : ModelCallReasonText

    /** The hub's own sentence, or the bare code when it wrote none. */
    data class Raw(val text: String) : ModelCallReasonText
}

/**
 * Why a call did not end well (web `callReasonText`): the page's words for the
 * hub's code, the hub's own sentence for a code this version has not learned, and
 * the code itself when the hub wrote neither. Null when the gateway's status says
 * it all (`gateway-<status>`) and when there is no code at all.
 */
internal fun modelCatalogCallReasonText(call: ModelCallAuditRow): ModelCallReasonText? {
    val code = call.reasonCode
    if (code == null) return call.reason?.takeIf { it.isNotBlank() }?.let(ModelCallReasonText::Raw)
    if (GATEWAY_STATUS_CODE.matches(code)) return null
    modelCatalogCallReasonRes(code)?.let { return ModelCallReasonText.Words(it) }
    return ModelCallReasonText.Raw(call.reason?.takeIf { it.isNotBlank() } ?: code)
}

/** `ms` under a second, and as long as it took above one (`820 ms`, `8.2 s`, `2 min 5 s`). */
internal fun modelCatalogCallDuration(ms: Long): String = when {
    ms < 1_000L -> "$ms ms"
    ms < 60_000L -> "${(ms / 100L).toDouble() / 10} s"
    else -> "${ms / 60_000L} min ${(ms % 60_000L) / 1_000L} s"
}

// ----------------------------------------------------------- the filter --

/**
 * Whether a model answers the page's filter (P6y), lower-cased once by the
 * caller: its own id, the name the operator gave it, **the Claude model it hands
 * to the agent** (what a reader sees in a session, not on this page), or **the
 * name of the gateway it belongs to** — an empty filter answers everything.
 *
 * The last two are the paths a reader actually types: `claude-sonnet` finds the
 * models the agent will run even where the row is titled "Sonnet (work)", and
 * `work` finds every model of the gateway named "Work" without knowing which of
 * its rows to look at first.
 */
internal fun modelCatalogModelMatches(
    model: ModelCatalogModel,
    source: ModelCatalogSourceView?,
    query: String,
): Boolean {
    if (query.isEmpty()) return true
    if (model.model.lowercase(Locale.ROOT).contains(query)) return true
    if (model.name?.lowercase(Locale.ROOT)?.contains(query) == true) return true
    if (model.claudeModel?.lowercase(Locale.ROOT)?.contains(query) == true) return true
    return source?.name?.lowercase(Locale.ROOT)?.contains(query) == true
}

/**
 * The models the filter keeps, grouped by the gateway they belong to (the list
 * the page draws, `modelsBySource` on the web).
 *
 * [sources] is read, not just the models: a search that hits a gateway's *name*
 * keeps that gateway's rows, so the grouping cannot be remembered on the models
 * alone — a gateway renamed while a filter was typed would otherwise keep
 * matching (or stop matching) on its old name.
 */
internal fun modelCatalogModelsBySource(
    models: List<ModelCatalogModel>,
    sources: List<ModelCatalogSourceView>,
    query: String,
): Map<String, List<ModelCatalogModel>> {
    val byId = sources.associateBy { it.id }
    return models
        .filter { model -> modelCatalogModelMatches(model, byId[model.sourceId], query) }
        .groupBy { it.sourceId }
}

// ---------------------------------------------------- refused changes --

/** The hub's code of the one refusal the page has words of its own for (web `NAME_TAKEN_CODE`). */
internal const val MODEL_CATALOG_NAME_TAKEN: String = "name-taken"

/**
 * Why the hub refused a change of the list: the page's own words, or the hub's
 * sentence. Public because the page's state carries it out of the view model.
 */
sealed interface CatalogChangeErrorText {
    /** A sentence of this app's own ([res]), resolved by the composable that shows it. */
    data class Words(@StringRes val res: Int) : CatalogChangeErrorText

    /** The hub's own sentence, or the ask's fallback when it wrote none. */
    data class Raw(val text: String) : CatalogChangeErrorText
}

/**
 * Why the hub refused a change of the list (web `catalogChangeErrorMessage`): a
 * gateway given the name of another is answered in the page's own language —
 * every language has that sentence — and everything else keeps the hub's
 * sentence from the refusal's body (`{error: …}`), falling back to [fallback]
 * when it carried none.
 *
 * [fallback] is the caller's own words for a failure with nothing to quote; the
 * page passes none and says its generic sentence itself, which is what the
 * screen does when the returned text is empty.
 */
internal fun catalogChangeErrorMessage(error: ApiError, fallback: String = ""): CatalogChangeErrorText {
    if (error.code == MODEL_CATALOG_NAME_TAKEN) {
        return CatalogChangeErrorText.Words(R.string.settings_models_error_name_taken)
    }
    // The hub's own sentence, then its code, then the caller's words — never the status line, which a reader
    // gains nothing from (web `apiErrorMessage`: `parseErrorDisplay(body) ?? code ?? fallback`).
    val hub = hubSentence(error.body)
    return CatalogChangeErrorText.Raw(hub ?: error.code?.takeIf { it.isNotBlank() } ?: fallback)
}

/**
 * The same for anything a mutation threw: the hub's refusal goes through
 * [catalogChangeErrorMessage] (its code and its sentence), and an answer that
 * never came — a socket that closed, a read that timed out — leaves [fallback],
 * because only the hub's own answer is worth putting in front of an operator.
 */
internal fun catalogChangeErrorText(error: Throwable, fallback: String = ""): CatalogChangeErrorText =
    if (error is ApiError) {
        catalogChangeErrorMessage(error, fallback)
    } else {
        // Only the hub's answer is worth quoting. A socket that closed has a Java sentence for a reader of
        // stack traces, not for an operator: no words reach the page, which says its own generic sentence.
        CatalogChangeErrorText.Raw(fallback)
    }
