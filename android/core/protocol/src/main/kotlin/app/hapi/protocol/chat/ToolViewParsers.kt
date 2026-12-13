package app.hapi.protocol.chat

import app.hapi.protocol.wire.HapiJson
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive

/*
 * Parsers for the DSH `run_code` and `plugin_manager` tool calls and the
 * goal tools — ports of `web/src/components/ToolCard/views/RunCodeView.tsx`,
 * `views/PluginManagerView.tsx` and `goalTools.ts` (the workflow one is
 * `WorkflowParse.kt`).
 */

// --------------------------------------------------------------- run_code --

data class RunCodeOutcome(
    val logs: List<String>,
    /** The program's printed/returned value — rendered text or stringified JSON. */
    val resultText: String?,
)

/** Web `renderRunCodeValue` over `safeStringify`: a string as it is, anything else pretty-printed two spaces in. */
private fun renderRunCodeValue(value: JsonElement?): String? {
    if (value == null || value is JsonNull) return null
    value.stringValue()?.let { return it }
    return prettyPrintJson(value)
}

private fun parseStructuredRunCode(parsed: JsonObject): RunCodeOutcome? {
    val logs = (parsed["logs"] as? JsonArray) ?: return null
    return RunCodeOutcome(
        logs = logs.mapNotNull { it.stringValue()?.takeIf { line -> line.isNotEmpty() } },
        resultText = renderRunCodeValue(parsed["result"]),
    )
}

fun parseRunCodeResult(result: JsonElement?): RunCodeOutcome? {
    if (result == null || result is JsonNull) return null

    if (result is JsonObject) {
        parseStructuredRunCode(result)?.let { return it }
    }

    val text = result.stringValue()?.trim()
    if (text != null) {
        if (text.isEmpty()) return null
        // Some bridges ship the structured payload as its JSON text; accept
        // that too before falling back to the rendered-text reading.
        val parsed = runCatching { HapiJson.parseToJsonElement(text) }.getOrNull()
        if (parsed is JsonObject) {
            parseStructuredRunCode(parsed)?.let { return it }
        }
        return RunCodeOutcome(logs = emptyList(), resultText = text)
    }

    return null
}

// ---------------------------------------------------------- plugin_manager --

sealed interface PluginManagerOutcome {
    data class Listed(val total: Int, val shown: Int, val nextOffset: Int?) : PluginManagerOutcome
    data class Exemptions(val runtimeVersion: String?) : PluginManagerOutcome
    data class Changed(val application: String, val nextStep: String?, val detail: String?) : PluginManagerOutcome
    data class Text(val message: String) : PluginManagerOutcome
}

private val prettyPrintFormat = Json(from = HapiJson) { prettyPrint = true; prettyPrintIndent = "  " }

/**
 * `JSON.stringify(parsed, null, 2)` — the web's own pretty printing, for a
 * payload no dedicated shape was found in.
 */
fun prettyPrintJson(element: JsonElement): String = prettyPrintFormat.encodeToString(JsonElement.serializer(), element)

fun parsePluginManagerResult(result: JsonElement?): PluginManagerOutcome? {
    if (result == null || result is JsonNull) return null

    var parsed: JsonElement? = result
    result.stringValue()?.let { text ->
        val trimmed = text.trim()
        if (trimmed.isEmpty()) return null
        parsed = runCatching { HapiJson.parseToJsonElement(trimmed) }.getOrNull()
            ?: return PluginManagerOutcome.Text(trimmed)
    }
    val record = parsed as? JsonObject ?: return null

    val entries = record["entries"] as? JsonArray
    val total = record["total"].numberValue()
    if (entries != null && total != null) {
        return PluginManagerOutcome.Listed(
            total = total.toInt(),
            shown = entries.size,
            nextOffset = record["nextOffset"].numberValue()?.toInt(),
        )
    }

    record.stringValue("application")?.let { application ->
        val nextStep = record.stringValue("nextStep")?.trim()?.takeIf { it.isNotEmpty() }
        // Failure payloads carry the refusal code and the package-manager
        // failure kind; surface both when present.
        val details = ArrayList<String>()
        (record["error"] as? JsonObject)?.stringValue("code")?.let { details += "error: $it" }
        (record["packageResult"] as? JsonObject)?.stringValue("kind")?.let { details += "package: $it" }
        record.stringValue("restartReason")?.let { details += "restart: $it" }
        return PluginManagerOutcome.Changed(
            application = application,
            nextStep = nextStep,
            detail = details.joinToString(" · ").ifEmpty { null },
        )
    }

    // Web: `typeof parsed.runtimeVersion === 'string' || typeof parsed.exemptions === 'object'`
    // (an array or a null there counts as an object; an absent one does not).
    val exemptions = record["exemptions"]
    val exemptionsIsObjectLike = exemptions is JsonObject || exemptions is JsonArray || exemptions is JsonNull
    if (record.stringValue("runtimeVersion") != null || exemptionsIsObjectLike) {
        return PluginManagerOutcome.Exemptions(runtimeVersion = record.stringValue("runtimeVersion"))
    }

    return PluginManagerOutcome.Text(prettyPrintJson(record))
}

// ------------------------------------------------------------------- goal --

val GOAL_TOOL_NAMES: List<String> = listOf("create_goal", "get_goal", "update_goal")

/** Web `getGoalToolName`: the goal tool a name names, `functions.` prefix aside; null for any other. */
fun getGoalToolName(name: String): String? {
    val candidate = name.removePrefix("functions.")
    return candidate.takeIf { it in GOAL_TOOL_NAMES }
}

fun isGoalToolName(name: String): Boolean = getGoalToolName(name) != null

/** A goal's token budget: a number, an explicit `null` (no limit), or nothing said. */
sealed interface GoalTokenBudget {
    data class Limited(val tokens: Long) : GoalTokenBudget
    data object Unlimited : GoalTokenBudget
    data object Unspecified : GoalTokenBudget
}

data class GoalSnapshot(
    val objective: String,
    val status: String,
    val threadId: String? = null,
    val tokenBudget: GoalTokenBudget = GoalTokenBudget.Unspecified,
    val tokensUsed: Long? = null,
    val timeUsedSeconds: Long? = null,
    val createdAt: Long? = null,
    val updatedAt: Long? = null,
    val roundsStarted: Long? = null,
    val maxGoalRounds: Long? = null,
)

sealed interface GoalResult {
    data class Goal(val goal: GoalSnapshot) : GoalResult
    data object Empty : GoalResult
}

/** Web's `typeof x === 'number' && Number.isFinite(x) && x >= 0`: what a goal's counters accept. */
private fun JsonElement?.nonNegativeNumber(): Double? = numberValue()?.takeIf { it >= 0 }

private fun JsonObject.readField(camel: String, snake: String): JsonElement? =
    if (hasKey(camel)) this[camel] else this[snake]

private fun parseSnapshot(value: JsonElement?): GoalSnapshot? {
    val record = value as? JsonObject ?: return null
    val objective = record.stringValue("objective")?.takeIf { it.isNotBlank() } ?: return null
    // DSH goal tools report the lifecycle as `phase` (active/paused/blocked/
    // complete — a subset of the ThreadGoalStatus enum); accept it as an alias
    // for `status`, with an explicit `status` still winning when both exist.
    val status = record.stringValue("status")?.takeIf { it.isNotBlank() }
        ?: record.stringValue("phase")?.takeIf { it.isNotBlank() }
        ?: return null

    val threadId = record.readField("threadId", "thread_id").stringValue()?.takeIf { it.isNotBlank() }
    fun number(camel: String, snake: String): JsonElement? = record.readField(camel, snake)
    return GoalSnapshot(
        objective = objective,
        status = status,
        threadId = threadId,
        // An explicit null is "no limit"; a number is the limit; anything else says nothing.
        tokenBudget = when (val budget = number("tokenBudget", "token_budget")) {
            null -> GoalTokenBudget.Unspecified
            is JsonNull -> GoalTokenBudget.Unlimited
            else -> budget.nonNegativeNumber()?.let { GoalTokenBudget.Limited(it.toLong()) } ?: GoalTokenBudget.Unspecified
        },
        tokensUsed = number("tokensUsed", "tokens_used").nonNegativeNumber()?.toLong(),
        timeUsedSeconds = number("timeUsedSeconds", "time_used_seconds").nonNegativeNumber()?.toLong(),
        createdAt = number("createdAt", "created_at").nonNegativeNumber()?.toLong(),
        updatedAt = number("updatedAt", "updated_at").nonNegativeNumber()?.toLong(),
        roundsStarted = number("roundsStarted", "rounds_started").nonNegativeNumber()?.toLong(),
        maxGoalRounds = number("maxGoalRounds", "max_goal_rounds").nonNegativeNumber()?.toLong(),
    )
}

/** Only unwrap documented result/text containers; arbitrary objects are not searched. */
fun parseGoalToolResult(result: JsonElement?, depth: Int = 0): GoalResult? {
    if (depth > 4 || result == null) return null
    result.stringValue()?.let { text ->
        val trimmed = text.trim()
        if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return null
        val parsed = runCatching { HapiJson.parseToJsonElement(trimmed) }.getOrNull() ?: return null
        return parseGoalToolResult(parsed, depth)
    }
    if (result is JsonArray) {
        val texts = result.map { block ->
            (block as? JsonObject)?.takeIf { it.stringValue("type") == "text" }?.stringValue("text")
        }
        if (result.isEmpty() || texts.any { it == null }) return null
        return parseGoalToolResult(JsonPrimitive(texts.filterNotNull().joinToString("\n")), depth + 1)
    }
    val record = result as? JsonObject ?: return null
    val isTrue = { element: JsonElement? -> (element as? JsonPrimitive)?.takeIf { !it.isString }?.content == "true" }
    val error = record["error"]
    if (isTrue(record["isError"]) || isTrue(record["is_error"]) || (record.hasKey("error") && error != null && error !is JsonNull)) return null

    if (record.hasKey("goal")) {
        val goal = record["goal"]
        if (goal == null || goal is JsonNull) return GoalResult.Empty
        return parseSnapshot(goal)?.let { GoalResult.Goal(it) }
    }
    parseSnapshot(record)?.let { return GoalResult.Goal(it) }
    for (key in listOf("result", "output", "content", "text")) {
        if (record.hasKey(key)) return parseGoalToolResult(record[key], depth + 1)
    }
    return null
}

data class PendingGoalRequest(val kind: Kind, val text: String) {
    enum class Kind { OBJECTIVE, STATUS }
}

fun getPendingGoalRequest(input: JsonElement?): PendingGoalRequest? {
    val record = input as? JsonObject ?: return null
    record.stringValue("objective")?.takeIf { it.isNotBlank() }?.let { return PendingGoalRequest(PendingGoalRequest.Kind.OBJECTIVE, it) }
    return record.stringValue("status")?.takeIf { it.isNotBlank() }?.let { PendingGoalRequest(PendingGoalRequest.Kind.STATUS, it) }
}

/** Whether the goal view has something to show of a call: not an error; a result it can read once completed; else a request in the input. */
fun canShowGoalPreview(state: String, input: JsonElement?, result: JsonElement?): Boolean {
    if (state == "error") return false
    if (state == "completed") return parseGoalToolResult(result) != null
    return getPendingGoalRequest(input) != null
}
