package app.hapi.protocol.chat

import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.doubleOrNull
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive

/*
 * Parsers for the DSH `workflow` tool call — a port of
 * `web/src/components/ToolCard/workflowParse.ts`.
 *
 * Input shape (rawInput of the tool_call):
 *   { args, meta: { name, description, phases: [{ title, detail }] },
 *     run_in_background, script: <JavaScript> }
 *
 * Result shape (tool-call-result text):
 *   - blocking run, success:  workflow "NAME" completed (N agents)
 *                             Return value:
 *                             ```json ... ``` (or bare JSON)
 *   - blocking run, failure:  Error: <message>
 *   - background run:         workflow "NAME" started in the background as
 *                             job workflow-<hex>
 */

data class WorkflowPhase(
    val title: String,
    val detail: String?,
    /** Agent labels declared inside this phase (script `label: '...'` opts). */
    val agents: List<String>,
)

data class WorkflowPlan(
    val name: String?,
    val description: String?,
    /** True when the invocation asked for run_in_background. */
    val background: Boolean,
    val phases: List<WorkflowPhase>,
    /** Agent labels with no phase sibling (rendered outside the checklist). */
    val strayAgents: List<String>,
    /** True when the script carried a `[hapi: truncated N chars]` marker. */
    val truncated: Boolean,
)

sealed interface WorkflowOutcome {
    data class Completed(val name: String?, val agents: Int, val returnValue: String?) : WorkflowOutcome
    data class Background(val name: String?, val jobId: String) : WorkflowOutcome
    data class Error(val message: String) : WorkflowOutcome
}

/** Truncation markers injected when the runner clips oversized payloads. */
private val TRUNCATION_MARKER_RE = Regex("""\[hapi:\s*truncated\s+\d+\s+chars?\s*\]""", RegexOption.IGNORE_CASE)

fun stripWorkflowTruncationMarkers(script: String): Pair<String, Boolean> {
    if (!TRUNCATION_MARKER_RE.containsMatchIn(script)) return script to false
    return script.replace(TRUNCATION_MARKER_RE, "") to true
}

private fun unescapeJsStringLiteral(value: String): String =
    value.replace(Regex("""\\(['"`\\])""")) { it.groupValues[1] }

private const val QUOTED = """((?:\\.|(?!\1)[^\\\n])*)"""
private val PHASE_CALL_RE = Regex("""\bphase\s*\(\s*(["'])""" + QUOTED + """\1""")
private val LABEL_RE = Regex("""\blabel\s*:\s*(["'])((?:\\.|(?!\1)[^\\\n]){1,60})\1""")
// Used via one find() on one opts literal at a time.
private val PHASE_SIBLING_RE = Regex("""\bphase\s*:\s*(["'])""" + QUOTED + """\1""")

private data class ScriptAgent(val label: String, val phaseTitle: String?)

private fun scanScriptAgents(script: String): Pair<List<String>, List<ScriptAgent>> {
    val phaseTitles = ArrayList<String>()
    for (match in PHASE_CALL_RE.findAll(script)) {
        val title = unescapeJsStringLiteral(match.groupValues[2]).trim()
        if (title.isNotEmpty() && title !in phaseTitles) phaseTitles += title
    }

    val agents = ArrayList<ScriptAgent>()
    for (match in LABEL_RE.findAll(script)) {
        val label = unescapeJsStringLiteral(match.groupValues[2]).trim()
        if (label.isEmpty()) continue

        // A `label:` option sits inside its agent's opts object; restrict the
        // `phase:` sibling search to that enclosing {...} literal so adjacent
        // agent() calls (and phase() calls elsewhere) do not bleed in.
        val open = script.lastIndexOf('{', match.range.first)
        val close = if (open >= 0) script.indexOf('}', match.range.first) else -1
        var phaseTitle: String? = null
        if (open >= 0 && close > match.range.first) {
            val opts = script.substring(open, close)
            val sibling = PHASE_SIBLING_RE.find(opts)
            if (sibling != null) phaseTitle = unescapeJsStringLiteral(sibling.groupValues[2]).trim().ifEmpty { null }
        }
        agents += ScriptAgent(label, phaseTitle)
    }
    return phaseTitles to agents
}

private fun findPhaseIndex(phases: List<WorkflowPhase>, title: String): Int {
    val exact = phases.indexOfFirst { it.title == title }
    if (exact >= 0) return exact
    val folded = title.lowercase()
    return phases.indexOfFirst { it.title.lowercase() == folded }
}

fun parseWorkflowInput(input: JsonElement?): WorkflowPlan? {
    val record = input as? JsonObject ?: return null
    val meta = record["meta"] as? JsonObject
    val rawScript = record.stringValue("script")
    if (meta == null && rawScript == null) return null

    val (script, truncated) = if (rawScript != null) stripWorkflowTruncationMarkers(rawScript) else "" to false

    val name = meta?.stringValue("name")?.trim()?.takeIf { it.isNotEmpty() }
    val description = meta?.stringValue("description")?.trim()?.takeIf { it.isNotEmpty() }

    val phases = ArrayList<WorkflowPhase>()
    (meta?.get("phases") as? JsonArray)?.forEach { entry ->
        val phase = entry as? JsonObject ?: return@forEach
        val title = phase.stringValue("title")?.trim().takeUnless { it.isNullOrEmpty() } ?: return@forEach
        val detail = phase.stringValue("detail")?.trim()?.takeIf { it.isNotEmpty() }
        phases += WorkflowPhase(title = title, detail = detail, agents = emptyList())
    }

    val (scannedPhases, scannedAgents) = scanScriptAgents(script)
    if (phases.isEmpty()) {
        for (title in scannedPhases) phases += WorkflowPhase(title = title, detail = null, agents = emptyList())
    }

    val strayAgents = ArrayList<String>()
    for (agent in scannedAgents) {
        val index = if (agent.phaseTitle != null) findPhaseIndex(phases, agent.phaseTitle) else -1
        val phase = phases.getOrNull(index)
        if (phase != null) {
            if (agent.label !in phase.agents) {
                phases[index] = phase.copy(agents = phase.agents + agent.label)
            }
        } else if (agent.phaseTitle != null) {
            // A label names a phase the structured meta did not declare; keep
            // the grouping instead of dropping it on the floor.
            phases += WorkflowPhase(title = agent.phaseTitle, detail = null, agents = listOf(agent.label))
        } else if (agent.label !in strayAgents) {
            strayAgents += agent.label
        }
    }

    return WorkflowPlan(
        name = name,
        description = description,
        background = (record["run_in_background"] as? JsonPrimitive)?.takeIf { !it.isString }?.content == "true",
        phases = phases,
        strayAgents = strayAgents,
        truncated = truncated,
    )
}

/** Only unwrap documented result/text containers; arbitrary objects are not searched. */
internal fun extractWorkflowResultText(result: JsonElement?, depth: Int = 0): String? {
    if (depth > 4 || result == null) return null
    result.stringValue()?.let { return it }
    if (result is JsonArray) {
        val parts = result.mapNotNull { block ->
            (block as? JsonObject)?.stringValue("text")?.takeIf { it.isNotEmpty() }
        }
        return if (parts.isNotEmpty()) parts.joinToString("\n") else null
    }
    val record = result as? JsonObject ?: return null
    for (key in listOf("content", "text", "output", "error", "message")) {
        record[key].stringValue()?.let { return it }
    }
    for (key in listOf("result", "output", "content")) {
        val nested = record[key]
        if (nested is JsonObject || nested is JsonArray) {
            return extractWorkflowResultText(nested, depth + 1)
        }
    }
    return null
}

private val BACKGROUND_JOB_RE = Regex("""workflow\s+"([^"]*)"\s+started in the background as job\s+(workflow-[0-9a-fA-F]+)""", RegexOption.IGNORE_CASE)
private val COMPLETED_RE = Regex("""workflow\s+"([^"]*)"\s+completed\s+\((\d+)\s+agents?\)""", RegexOption.IGNORE_CASE)
private val RETURN_VALUE_RE = Regex("""return value\s*:""", RegexOption.IGNORE_CASE)
private val FENCE_OPEN_RE = Regex("""^```[^\n]*\n""")
private val FENCE_CLOSE_RE = Regex("""\n```\s*$""")

private fun extractReturnValue(text: String): String? {
    val marker = RETURN_VALUE_RE.find(text) ?: return null
    var rest = text.substring(marker.range.last + 1).trim()
    if (rest.isEmpty()) return null
    if (FENCE_OPEN_RE.containsMatchIn(rest)) rest = FENCE_OPEN_RE.replace(rest, "")
    rest = FENCE_CLOSE_RE.replace(rest, "")
    rest = stripWorkflowTruncationMarkers(rest.trim()).first.trim()
    return rest.ifEmpty { null }
}

fun parseWorkflowResult(result: JsonElement?): WorkflowOutcome? {
    if (result == null || result is JsonNull) return null
    val text = extractWorkflowResultText(result)?.takeIf { it.isNotBlank() } ?: return null
    val trimmed = text.trim()

    if (trimmed.startsWith("Error:")) {
        val message = trimmed.removePrefix("Error:").trim()
        return WorkflowOutcome.Error(message.ifEmpty { trimmed })
    }

    BACKGROUND_JOB_RE.find(trimmed)?.let { background ->
        return WorkflowOutcome.Background(background.groupValues[1].ifEmpty { null }, background.groupValues[2])
    }

    COMPLETED_RE.find(trimmed)?.let { completed ->
        return WorkflowOutcome.Completed(
            name = completed.groupValues[1].ifEmpty { null },
            agents = completed.groupValues[2].toIntOrNull() ?: 0,
            returnValue = extractReturnValue(trimmed),
        )
    }

    return null
}

/** `ChecklistStatus` as the web's checklist module types it: the three states a row can be drawn in. */
enum class ChecklistStatus { PENDING, IN_PROGRESS, COMPLETED }

/** Map plan phases onto checklist statuses for the current tool state. */
fun workflowPhaseStatus(index: Int, running: Boolean, outcome: WorkflowOutcome?): ChecklistStatus {
    if (outcome is WorkflowOutcome.Completed) return ChecklistStatus.COMPLETED
    // A background workflow only just queued its job; nothing has finished
    // locally, so every phase reads as queued while the job chip carries the
    // live status.
    if (running || outcome is WorkflowOutcome.Background) {
        return if (index == 0) ChecklistStatus.IN_PROGRESS else ChecklistStatus.PENDING
    }
    return ChecklistStatus.PENDING
}

// ------------------------------------------------------------- json helpers --

/** A JSON string's content, or null for anything else (web `typeof x === 'string'`). */
internal fun JsonElement?.stringValue(): String? = (this as? JsonPrimitive)?.takeIf { it.isString }?.content

/** The same of one member of an object. */
internal fun JsonObject.stringValue(key: String): String? = this[key].stringValue()

/** A finite JSON number as the web's `typeof x === 'number'` sees it. */
internal fun JsonElement?.numberValue(): Double? {
    val primitive = this as? JsonPrimitive ?: return null
    if (primitive.isString) return null
    val value = primitive.doubleOrNull ?: return null
    return if (value.isFinite()) value else null
}

internal fun JsonObject.hasKey(key: String): Boolean = containsKey(key)
