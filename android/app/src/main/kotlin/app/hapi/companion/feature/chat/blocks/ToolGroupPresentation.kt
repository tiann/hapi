package app.hapi.companion.feature.chat.blocks

import android.content.res.Resources
import androidx.annotation.StringRes
import app.hapi.companion.R
import app.hapi.protocol.chat.ToolCallBlock
import app.hapi.protocol.chat.ToolGroupActionKind
import app.hapi.protocol.chat.ToolGroupBlock
import app.hapi.protocol.chat.ToolGroupSummary
import app.hapi.protocol.chat.ToolState
import app.hapi.protocol.chat.getInputStringAny
import app.hapi.protocol.chat.getToolGroupActionKind
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive

/** What a group of tools was doing (web `GroupedSummaryIntent`). */
internal enum class GroupedSummaryIntent {
    INSPECT_FILES, SEARCH_CONTENT, RUN_PROJECT_COMMAND, MODIFY_FILES, OPEN_WEB, GENERIC_COMMAND, GENERIC_TOOL,
}

private val FILE_INSPECTION_COMMAND_RE =
    Regex("""\b(get-childitem|ls|dir|get-content|cat|type|tree)\b|\bsed\s+-n\b""", RegexOption.IGNORE_CASE)
private val CONTENT_SEARCH_COMMAND_RE = Regex("""\b(rg|grep|select-string|findstr)\b""", RegexOption.IGNORE_CASE)
private val SAFE_PROJECT_COMMAND_RE = Regex(
    """^(?:(?:bun|npm|pnpm|yarn) (?:run )?(?:test|lint|build|typecheck)(?:[:\w.-]*)|git (?:status|diff|log)(?:\s+--?[\w.-]+)*|cargo (?:test|check)|go test(?:\s+\./\.\.\.)?|pytest(?:\s+-[\w-]+)*)""",
    RegexOption.IGNORE_CASE,
)
private val SENSITIVE_TEXT_RE = Regex(
    """(?:bearer\s+\S+|(?:api[_-]?key|token|password|secret)(?:\s*[:=]\s*\S+|\s+\S{12,})|(?:gh[pousr]_|github_pat_|sk-[a-z0-9_-]*|xox[baprs]-)[a-z0-9_-]{12,}|[a-f0-9]{32,}|[a-z0-9_+/=-]{40,})""",
    RegexOption.IGNORE_CASE,
)
private val SIMPLE_COMMAND_FORBIDDEN = Regex("""[;&|<>${'$'}`(){}\n\r]""")
private val LINE_SPEC = Regex("""^['"]?\d+(?:,\d+)?p['"]?$""")
private val SEARCH_EXECUTABLE = Regex("""^(?:rg|grep|select-string|findstr)$""", RegexOption.IGNORE_CASE)
private val WHITESPACE = Regex("\\s+")
private const val MAX_SPECIFIC_LABEL_LENGTH = 72
private val SEARCH_OPTIONS_WITH_VALUE = setOf(
    "-g", "--glob", "-t", "--type", "-A", "-B", "-C", "--context",
    "--before-context", "--after-context", "-m", "--max-count",
)

/** A label a card may show: nothing when it looks like a secret, 72 characters at most (web `safeGroupedLabelValue`). */
internal fun safeGroupedLabelValue(value: String?): String? {
    if (value == null || SENSITIVE_TEXT_RE.containsMatchIn(value)) return null
    val normalized = value.replace(WHITESPACE, " ").trim()
    return if (normalized.length > MAX_SPECIFIC_LABEL_LENGTH) {
        normalized.take(MAX_SPECIFIC_LABEL_LENGTH - 1) + "…"
    } else {
        normalized
    }
}

private fun basename(value: String): String =
    value.replace('\\', '/').split('/').filter { it.isNotEmpty() }.lastOrNull() ?: value

/** A command with no shell syntax in it, in words; null for anything with `;`, `|`, `$(`… in it. */
private fun simpleCommandParts(command: String): List<String>? {
    if (SIMPLE_COMMAND_FORBIDDEN.containsMatchIn(command)) return null
    return command.trim().split(WHITESPACE).filter { it.isNotEmpty() }
}

/** `^['"]|['"]$` in JavaScript: one quote off the front, one off the end. */
private fun unquote(value: String): String =
    value.removePrefix("'").removePrefix("\"").removeSuffix("'").removeSuffix("\"")

private fun inspectionCommandTarget(command: String): String? {
    val parts = simpleCommandParts(command) ?: return null
    if (parts.size < 2) return null
    val target = parts.asReversed().firstOrNull { !it.startsWith('-') && !LINE_SPEC.matches(it) } ?: return null
    if (target == parts[0]) return null
    return safeGroupedLabelValue(unquote(target))
}

private fun searchCommandPattern(command: String): String? {
    val parts = simpleCommandParts(command) ?: return null
    val executable = parts.indexOfFirst { SEARCH_EXECUTABLE.matches(it) }
    if (executable < 0) return null
    var index = executable + 1
    while (index < parts.size) {
        val part = parts[index]
        if (!part.startsWith('-')) return safeGroupedLabelValue(unquote(part))
        if (part in SEARCH_OPTIONS_WITH_VALUE) index++
        index++
    }
    return null
}

/** The command a tool ran: its `command` / `cmd` string, or its `command` words joined by spaces. */
internal fun commandText(input: JsonElement?): String? {
    val root = input as? JsonObject ?: return null
    getInputStringAny(root, listOf("command", "cmd"))?.takeIf { it.isNotEmpty() }?.let { return it }
    val command = root["command"] as? JsonArray ?: return null
    return command.mapNotNull { (it as? JsonPrimitive)?.takeIf { p -> p.isString }?.content }
        .filter { it.isNotEmpty() }
        .joinToString(" ")
        .ifEmpty { null }
}

internal fun inferGroupedSummaryIntent(tool: ToolCallBlock): GroupedSummaryIntent {
    val command = commandText(tool.tool.input)
    return when (getToolGroupActionKind(tool)) {
        ToolGroupActionKind.READ -> GroupedSummaryIntent.INSPECT_FILES
        ToolGroupActionKind.SEARCH -> GroupedSummaryIntent.SEARCH_CONTENT
        ToolGroupActionKind.MUTATION -> GroupedSummaryIntent.MODIFY_FILES
        ToolGroupActionKind.WEB -> GroupedSummaryIntent.OPEN_WEB
        ToolGroupActionKind.COMMAND -> when {
            command != null && FILE_INSPECTION_COMMAND_RE.containsMatchIn(command) -> GroupedSummaryIntent.INSPECT_FILES
            command != null && CONTENT_SEARCH_COMMAND_RE.containsMatchIn(command) -> GroupedSummaryIntent.SEARCH_CONTENT
            else -> GroupedSummaryIntent.RUN_PROJECT_COMMAND
        }
        else -> GroupedSummaryIntent.GENERIC_TOOL
    }
}

/** The intent most of the group's tools share; the first one seen wins a tie. */
private fun primaryIntent(block: ToolGroupBlock): GroupedSummaryIntent {
    val counts = LinkedHashMap<GroupedSummaryIntent, Int>()
    for (tool in block.tools) {
        val intent = inferGroupedSummaryIntent(tool)
        counts[intent] = (counts[intent] ?: 0) + 1
    }
    var primary = GroupedSummaryIntent.GENERIC_TOOL
    var most = -1
    for ((intent, count) in counts) {
        if (count > most) {
            primary = intent
            most = count
        }
    }
    return primary
}

@StringRes
private fun intentLabel(intent: GroupedSummaryIntent): Int = when (intent) {
    GroupedSummaryIntent.INSPECT_FILES -> R.string.chat_group_inspect_files
    GroupedSummaryIntent.SEARCH_CONTENT -> R.string.chat_group_search_content
    GroupedSummaryIntent.RUN_PROJECT_COMMAND -> R.string.chat_group_run_commands
    GroupedSummaryIntent.MODIFY_FILES -> R.string.chat_group_edit_files
    GroupedSummaryIntent.OPEN_WEB -> R.string.chat_group_open_web
    GroupedSummaryIntent.GENERIC_COMMAND -> R.string.chat_group_generic_command
    GroupedSummaryIntent.GENERIC_TOOL -> R.string.chat_group_generic_tool
}

/** A title for what the group did, from what its tools say they did; null when they do not say. */
private fun specificTitle(block: ToolGroupBlock, intent: GroupedSummaryIntent, res: Resources): String? {
    val matching = block.tools.filter { inferGroupedSummaryIntent(it) == intent }
    matching.firstNotNullOfOrNull { safeGroupedLabelValue(it.tool.description) }?.let { return it }

    if (intent == GroupedSummaryIntent.INSPECT_FILES || intent == GroupedSummaryIntent.MODIFY_FILES) {
        val format = if (intent == GroupedSummaryIntent.MODIFY_FILES) R.string.chat_group_edit_target else R.string.chat_group_inspect_target
        for (tool in matching) {
            val target = safeGroupedLabelValue(
                getInputStringAny(tool.tool.input, listOf("file_path", "path", "file", "filePath", "notebook_path")),
            )
            if (target != null) return res.getString(format, basename(target))
            if (intent == GroupedSummaryIntent.INSPECT_FILES) {
                commandText(tool.tool.input)?.let { command ->
                    inspectionCommandTarget(command)?.let { return res.getString(R.string.chat_group_inspect_target, basename(it)) }
                }
            }
        }
    }
    if (intent == GroupedSummaryIntent.SEARCH_CONTENT) {
        for (tool in matching) {
            safeGroupedLabelValue(getInputStringAny(tool.tool.input, listOf("pattern", "query")))
                ?.let { return res.getString(R.string.chat_group_search_target, it) }
            commandText(tool.tool.input)?.let { command ->
                searchCommandPattern(command)?.let { return res.getString(R.string.chat_group_search_target, it) }
            }
        }
    }
    if (intent == GroupedSummaryIntent.RUN_PROJECT_COMMAND) {
        for (tool in matching) {
            val command = safeGroupedLabelValue(commandText(tool.tool.input))
            if (command != null && SAFE_PROJECT_COMMAND_RE.matches(command)) {
                return res.getString(R.string.chat_group_run_target, command)
            }
        }
    }
    return null
}

/** Web `formatGroupedHeaderTitle`: what the group card is called. */
internal fun groupHeaderTitle(block: ToolGroupBlock, res: Resources): String {
    if (block.presentationMode == "codex-exploration") {
        val live = block.tools.any { it.tool.state == ToolState.RUNNING || it.tool.state == ToolState.PENDING }
        return res.getString(if (live) R.string.chat_group_exploring else R.string.chat_group_explored)
    }
    safeGroupedLabelValue(block.activityTitle)?.let { return it }
    val intent = primaryIntent(block)
    specificTitle(block, intent, res)?.let { return it }
    return if (intent == GroupedSummaryIntent.GENERIC_TOOL) res.getString(R.string.chat_group_title) else res.getString(intentLabel(intent))
}

/** `toolGroup.summary.<kind>` with its count; nothing for none of a kind. */
private fun count(res: Resources, kind: ToolGroupActionKind, n: Int): String? = if (n > 0) {
    res.getQuantityString(
        when (kind) {
            ToolGroupActionKind.COMMAND -> R.plurals.chat_group_commands
            ToolGroupActionKind.SEARCH -> R.plurals.chat_group_searches
            ToolGroupActionKind.READ -> R.plurals.chat_group_reads
            ToolGroupActionKind.MUTATION -> R.plurals.chat_group_edits
            ToolGroupActionKind.WEB -> R.plurals.chat_group_web_requests
            ToolGroupActionKind.OTHER -> R.plurals.chat_group_other_tools
        },
        n, n,
    )
} else {
    null
}

/** The group inspector's line of counts by kind. */
internal fun groupCategorySummary(summary: ToolGroupSummary, resources: Resources): String =
    listOf(ToolGroupActionKind.READ, ToolGroupActionKind.SEARCH, ToolGroupActionKind.COMMAND, ToolGroupActionKind.MUTATION, ToolGroupActionKind.WEB, ToolGroupActionKind.OTHER)
        .mapNotNull { count(resources, it, summary.countsByKind[it] ?: 0) }
        .joinToString(" · ")

/**
 * Web `formatGroupedHeaderSubtitle`, then `formatActionSummary` when it has
 * nothing (which is what the card does): the group's counts by kind, run first
 * for the header, edits first for the fallback.
 */
internal fun groupHeaderSubtitle(block: ToolGroupBlock, res: Resources): String? {
    if (block.presentationMode == "codex-exploration") return null
    val byKind = block.summary.countsByKind
    // The "other" count comes last, and only once something else was counted.
    fun sum(order: List<ToolGroupActionKind>): String? {
        val parts = order.filter { it != ToolGroupActionKind.OTHER }.mapNotNull { count(res, it, byKind[it] ?: 0) }
        val all = if (parts.isEmpty()) parts else parts + listOfNotNull(count(res, ToolGroupActionKind.OTHER, byKind[ToolGroupActionKind.OTHER] ?: 0))
        return all.takeIf { it.isNotEmpty() }?.joinToString(" · ")
    }
    return sum(listOf(ToolGroupActionKind.COMMAND, ToolGroupActionKind.SEARCH, ToolGroupActionKind.READ, ToolGroupActionKind.MUTATION, ToolGroupActionKind.WEB, ToolGroupActionKind.OTHER))
        ?: sum(listOf(ToolGroupActionKind.MUTATION, ToolGroupActionKind.READ, ToolGroupActionKind.COMMAND, ToolGroupActionKind.SEARCH, ToolGroupActionKind.WEB, ToolGroupActionKind.OTHER))
}
