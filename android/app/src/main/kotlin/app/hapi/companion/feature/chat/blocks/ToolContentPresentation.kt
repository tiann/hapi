package app.hapi.companion.feature.chat.blocks

import app.hapi.protocol.catalog.ClaudeModels
import app.hapi.protocol.chat.AgentEventBlock
import app.hapi.protocol.chat.AgentReasoningBlock
import app.hapi.protocol.chat.AgentTextBlock
import app.hapi.protocol.chat.ChatBlock
import app.hapi.protocol.chat.ChatToolCall
import app.hapi.protocol.chat.CliOutputBlock
import app.hapi.protocol.chat.CodexReviewBlock
import app.hapi.protocol.chat.ToolCallBlock
import app.hapi.protocol.chat.ToolState
import app.hapi.protocol.chat.VisibleChatBlock
import app.hapi.protocol.chat.getInputString
import app.hapi.protocol.chat.getInputStringAny
import app.hapi.protocol.chat.isSubagentToolName
import app.hapi.protocol.chat.truncate
import app.hapi.protocol.git.DiffFile
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive

/**
 * Presentation aliases only; never rewrite the recorded call or grouping input.
 * DSH emits raw lowercase snake tool names (kind `'other'`, title = the
 * verbatim name) and hermes names its builtins terminal/read_file/write_file/
 * patch/search_files/web_search/web_extract/todo_list (titles arrive as
 * "<name>: <preview>" and are stripped to the bare name at derivation);
 * alias them onto their capitalized twins so the cards, bodies and result
 * styles render richly (web `knownTools.tsx` lowercase entries + the
 * `_all`/`_results` view registries). The branches degrade safely on
 * foreign shapes — every rich view falls back to the generic JSON/title path
 * when its expected input keys are missing.
 */
internal fun toolPresentationName(name: String): String = when (val local = name.removePrefix("functions.")) {
    "exec_command" -> "Bash"
    "apply_patch" -> "CodexPatch"
    "bash" -> "Bash"
    "terminal" -> "Bash"
    "read" -> "Read"
    "read_file" -> "Read"
    "edit" -> "Edit"
    "write" -> "Write"
    "write_file" -> "Write"
    "grep" -> "Grep"
    "glob" -> "Glob"
    "ls" -> "LS"
    "search_files" -> "Glob"
    "web_fetch" -> "WebFetch"
    "web_extract" -> "WebFetch"
    "web_search" -> "WebSearch"
    "todo_write" -> "TodoWrite"
    "todo_list" -> "TodoWrite"
    "patch" -> "CodexPatch"
    else -> local
}

internal val TERMINAL_TOOLS = setOf("Bash", "CodexBash", "shell_command", "run_shell_command", "write_stdin")

internal fun toolSourceInput(input: JsonElement?, keys: List<String>): String? =
    input.textValue() ?: getInputStringAny(input, keys)

private fun JsonElement?.textValue(): String? = (this as? JsonPrimitive)?.takeIf { it.isString }?.content

internal fun isPlanProposalTool(name: String): Boolean = name == "ExitPlanMode" || name == "exit_plan_mode"

// ------------------------------------------------ line lists and reasoning (P6s) --

/**
 * Web `_results.tsx:1082-1122`: the tools whose result is a list of lines — the
 * hits of a search, the files of a glob, a directory's entries — and which the
 * web draws as a line list rather than in a terminal box. Aliases count: a
 * flavor that sends `grep`/`glob`/`ls` in lower case is the same card.
 */
internal fun isLineListTool(name: String): Boolean = when (toolPresentationName(name)) {
    "Glob", "Grep", "LS" -> true
    else -> false
}

/** Web `isProbablyMarkdownList`: a result that already reads as a list is Markdown, and rendered as such. */
internal fun looksLikeMarkdownList(text: String): Boolean {
    val trimmed = text.trimStart()
    return trimmed.startsWith("- ") || trimmed.startsWith("* ") || trimmed.startsWith("1. ")
}

/** Web `extractLineList`: one trimmed, non-empty line per row. */
internal fun lineListLines(text: String): List<String> =
    text.split('\n').map { it.trim() }.filter { it.isNotEmpty() }

/**
 * Web `CodexReasoningResultView` (:771-790): Codex's own reasoning result is
 * prose, drawn through the Markdown renderer (`renderText`'s `auto` mode), not
 * as a terminal block.
 */
internal fun isReasoningResultTool(name: String): Boolean = toolPresentationName(name) == "CodexReasoning"

/** A to-do or plan tool: its checklist (when it has one) is drawn in the card itself, as on the web (`TodoWriteView`, `UpdatePlanView`). */
internal fun isChecklistTool(name: String): Boolean = name == "TodoWrite" || name == "update_plan"

/** Whether a to-do or plan tool carries items to draw. */
internal fun hasChecklist(input: JsonElement?): Boolean = checklistItems(input).isNotEmpty()

/** A proposal is input.plan Markdown, not update_plan's checklist or a result. */
internal fun planProposalMarkdown(tool: ChatToolCall): String? =
    if (isPlanProposalTool(tool.name)) (tool.input as? JsonObject)?.get("plan").textValue()?.takeIf { it.isNotBlank() }
    else null

internal fun planProposalShowsResult(tool: ChatToolCall): Boolean {
    if (tool.state == "error") return true
    val result = tool.result ?: return false
    if (result is JsonNull) return false
    return result.textValue()?.isNotBlank() ?: true
}

/**
 * Web `parseToolUseError` (`_results.tsx`:27-41): a refused tool call's result
 * arrives wrapped in the CLI's own `<tool_use_error>` tags, which are markup,
 * not words — the sentence inside is what the card shows.
 */
private val TOOL_USE_ERROR = Regex("<tool_use_error>(.*?)</tool_use_error>", setOf(RegexOption.DOT_MATCHES_ALL))

internal fun stripToolUseError(text: String): String =
    TOOL_USE_ERROR.find(text)?.groupValues?.getOrNull(1)?.trim() ?: text

/** Mixed content stays JSON, rather than silently discarding images/resources. */
internal fun extractResultText(result: JsonElement, depth: Int = 0): String? {
    if (depth > 4) return null
    return when (result) {
        is JsonPrimitive -> result.textValue()?.let(::stripToolUseError)
        is JsonArray -> {
            val texts = result.map { entry ->
                entry.textValue() ?: run {
                    val obj = entry as? JsonObject ?: return null
                    if (obj["type"] != null && obj["type"].textValue() != "text") return null
                    obj["text"].textValue() ?: return null
                }
            }
            texts.joinToString("\n")
        }
        is JsonObject -> {
            val stdout = result["stdout"].textValue()
            val stderr = result["stderr"].textValue()
            if (stdout != null || stderr != null) {
                val parts = mutableListOf<String>()
                stdout?.takeIf { it.isNotEmpty() }?.let(parts::add)
                stderr?.takeIf { it.isNotEmpty() }?.let { parts.add("stderr:\n$it") }
                if (parts.isNotEmpty()) return parts.joinToString("\n\n")
            }
            (result["file"] as? JsonObject)?.get("content").textValue()?.let { return it }
            var emptyText: String? = null
            for (key in listOf("content", "text", "output", "error", "message", "result", "data")) {
                val value = result[key] ?: continue
                if (value is JsonNull) continue
                val text = extractResultText(value, depth + 1)
                if (!text.isNullOrEmpty()) return text
                if (text != null) emptyText = ""
                if (key == "content" && value is JsonArray && text == null) return null
            }
            if (stdout != null || stderr != null) "" else emptyText
        }
    }
}

internal sealed interface ToolResultStyle {
    data object Terminal : ToolResultStyle
    /**
     * Source-shaped output: a file read (web `ReadResultView`) or a document
     * too large for prose. [path] is the file whose extension names the
     * language, and [numbered] carries the agy read's own line numbers (web
     * `nativeKind === 'agy-numbered-read'`).
     */
    data class Code(val language: String?, val path: String? = null, val numbered: Boolean = false) : ToolResultStyle
    data object Markdown : ToolResultStyle
}

internal fun toolResultStyle(tool: ChatToolCall): ToolResultStyle {
    val name = toolPresentationName(tool.name)
    if (tool.state == "error") return ToolResultStyle.Terminal
    val parsed = ((tool.input as? JsonObject)?.get("parsed_cmd") as? JsonArray)?.singleOrNull()
    val readCommand = name == "CodexBash" && getInputStringAny(parsed, listOf("type")) == "read"
    if (name in setOf("Read", "NotebookRead") || readCommand) {
        val file = (tool.result as? JsonObject)?.get("file")
        val path = getInputStringAny(file, listOf("filePath", "file_path"))
            ?: getInputStringAny(tool.input, listOf("file_path", "path", "file", "notebook_path"))
            ?: if (readCommand) getInputStringAny(parsed, listOf("name", "path", "file_path")) else null
        return ToolResultStyle.Code(languageForPath(path), path, tool.nativeKind == "agy-numbered-read")
    }
    if (name in setOf("WebFetch", "WebSearch", "Task", "Agent", "Skill", "ExitPlanMode", "exit_plan_mode")) {
        return ToolResultStyle.Markdown
    }
    return ToolResultStyle.Terminal
}

internal const val TOOL_TEXT_PAGE_SIZE = 20_000

/** No truncation; page boundaries never split UTF-16 surrogate pairs. */
internal fun toolTextPages(text: String): List<String> = buildList {
    var start = 0
    while (start < text.length) {
        var end = minOf(start + TOOL_TEXT_PAGE_SIZE, text.length)
        if (end < text.length && Character.isHighSurrogate(text[end - 1]) && Character.isLowSurrogate(text[end])) end--
        add(text.substring(start, end))
        start = end
    }
}

internal fun toolQuestionOptionText(option: JsonElement): String {
    option.textValue()?.let { return it }
    val label = getInputStringAny(option, listOf("label", "value")) ?: return prettyJson(option)
    val description = getInputStringAny(option, listOf("description"))
    return if (description.isNullOrEmpty()) label else "$label — $description"
}

/** Exit/status information remains visible even when stdout is empty. */
internal fun toolResultMetadata(result: JsonElement?, depth: Int = 0): List<String> {
    if (depth > 4) return emptyList()
    val obj = result as? JsonObject ?: return emptyList()
    val fields = listOf("exit_code" to listOf("exit_code", "exitCode"), "status" to listOf("status"),
        "session_id" to listOf("session_id"), "wall_time_seconds" to listOf("wall_time_seconds"))
    val metadata = fields.mapNotNull { (label, keys) ->
        val value = keys.firstNotNullOfOrNull { key ->
            (obj[key] as? JsonPrimitive)?.takeIf { it !is JsonNull &&
                (it.isString && it.content.isNotEmpty() || !it.isString && it.content.toDoubleOrNull() != null) }
        }
        value?.let { "$label: ${it.content}" }
    }
    if (metadata.isNotEmpty()) return metadata
    for (key in listOf("output", "result", "data")) {
        val nested = toolResultMetadata(obj[key], depth + 1)
        if (nested.isNotEmpty()) return nested
    }
    return emptyList()
}

// --------------------------------------- Codex diffs inside the card (P6t) --
// Web `_all.tsx` draws `CodexPatch` and `CodexDiff` in the card itself
// (`CodexPatchView` / `CodexDiffCompactView`): the changed files under the
// summary row, not only in the details page. The phone keeps that shape for a
// diff small enough to read at a glance, and folds a larger one away to the
// page the reader opens on purpose — the fold is the card's, so a tap on the
// diff itself never leaves the thread.

/** A diff at or past this many characters is folded to the details page. */
internal const val INLINE_DIFF_MAX_CHARS = 2_000

/** A diff at or past this many lines is folded to the details page. */
internal const val INLINE_DIFF_MAX_LINES = 50

/** Whether a diff source is small enough for a card's body (lines counted as the document has them). */
internal fun diffFitsInline(text: String): Boolean =
    text.length < INLINE_DIFF_MAX_CHARS && splitDiffLines(text).size < INLINE_DIFF_MAX_LINES

/** What a patch/diff call carries: the path a file is titled with (null for a whole-input diff) and its source. */
internal fun toolDiffSources(tool: ChatToolCall): List<Pair<String?, String>> = when (toolPresentationName(tool.name)) {
    "CodexPatch" -> {
        val changes = codexPatchFiles(tool.input).mapNotNull { change -> change.diff?.let { change.path to it } }
        if (changes.isNotEmpty()) {
            changes
        } else {
            toolSourceInput(tool.input, listOf("patch", "input", "command"))?.let { listOf(null to it) }.orEmpty()
        }
    }
    "CodexDiff" -> listOfNotNull(getInputString(tool.input, "unified_diff")?.let { null to it })
    else -> emptyList()
}

/** One file of a diff source, parsed the way the card and the details page both draw it. */
private fun parseDiffSource(path: String?, text: String): List<DiffFile> =
    if (path != null) {
        codexPatchDiff(text, path)?.let(::listOf).orEmpty()
    } else {
        tryParseDiff(text).orEmpty()
    }

/**
 * What a card does with a call's diff: [files] are the parsed files it draws
 * in its body (empty when the diff is folded, or when the source is not a diff
 * anybody can draw), [folded] says the details page holds it instead.
 */
internal data class ToolDiffPreview(
    val files: List<DiffFile>,
    val folded: Boolean,
)

/** Null when the call carries no diff at all: the card then draws nothing new. */
internal fun toolDiffPreview(tool: ChatToolCall): ToolDiffPreview? {
    val sources = toolDiffSources(tool)
    if (sources.isEmpty()) return null
    val files = sources.flatMap { (path, text) -> parseDiffSource(path, text) }
    val folded = files.isEmpty() || sources.any { (_, text) -> !diffFitsInline(text) }
    return ToolDiffPreview(files = if (folded) emptyList() else files, folded = folded)
}

// ------------------------------------------- subagent cards and their trace --
// A Task/Agent card draws its last few child calls under the header, with the
// model the subagent ran under (web `ToolCard.tsx` `getTaskSummaryChildren` /
// `getSubagentModel`, `helpers.tsx` `formatTaskChildLabel`), and its details
// page draws all of them under one summary line (web `trace.tsx`). All of it
// reads the children the reducer put under the card — never the card's own
// `model`, which is the calling session's.

/** The child calls a subagent card shows under its header (web: `children.slice(-3)`). */
internal const val SUBAGENT_PEEK_LIMIT = 3

/** Web `helpers.tsx` keeps a child's one-line label to 140 characters. */
internal const val TASK_CHILD_LABEL_LIMIT = 140

/** The kinds that carry a subagent's children: `Task`/`Agent` (web `subagentTool.ts`) and Codex's own agent card. */
internal fun showsSubagentTrace(name: String): Boolean = isSubagentToolName(name) || name == "CodexAgent"

/** Web `getTaskSummaryChildren`'s filter: a child in one of the four states a row can draw. */
private val TRACE_CHILD_STATES = setOf(ToolState.PENDING, ToolState.RUNNING, ToolState.COMPLETED, ToolState.ERROR)

/** The child tool calls of a subagent card, in the order they ran. */
internal fun subagentChildCalls(children: List<ChatBlock>): List<ToolCallBlock> =
    children.filterIsInstance<ToolCallBlock>().filter { it.tool.state in TRACE_CHILD_STATES }

/** What a subagent card draws of its children: the last few, and how many it left out. */
internal data class SubagentPeek(val visible: List<ToolCallBlock>, val remaining: Int)

/** Web `getTaskSummaryChildren`: null when the card has no child to show. */
internal fun subagentPeek(children: List<ChatBlock>): SubagentPeek? {
    val calls = subagentChildCalls(children)
    if (calls.isEmpty()) return null
    val visible = calls.takeLast(SUBAGENT_PEEK_LIMIT)
    return SubagentPeek(visible, calls.size - visible.size)
}

/**
 * Web `formatTaskChildLabel`: "Read: web/src/chat/reducer.ts" — a title, the
 * detail line after it where there is one, cut where a row ends.
 */
internal fun taskChildLabel(title: String, subtitle: String?): String =
    truncate(if (subtitle == null) title else "$title: $subtitle", TASK_CHILD_LABEL_LIMIT)

// Matches the full SDK model ids Claude Code echoes back for subagents
// (`claude-sonnet-4-5-20250929`, `claude-opus-4-8`): a name, a major/minor
// version, and an optional 8-digit date suffix to drop (web
// `ToolCard.tsx`'s `CLAUDE_SDK_MODEL_ID_PATTERN`).
private val CLAUDE_SDK_MODEL_ID = Regex("^claude-([a-z]+)-(\\d+)-(\\d+)(?:-\\d{8})?$")

/**
 * Web `formatSubagentModelLabel`: the preset aliases' own labels
 * (`ClaudeModels.label`), the name and version of a full SDK id, and anything
 * else — Gemini, Codex, OpenCode — exactly as it came.
 */
internal fun formatSubagentModelLabel(model: String): String {
    ClaudeModels.label(model)?.let { return it }
    val match = CLAUDE_SDK_MODEL_ID.matchEntire(model) ?: return model
    val name = match.groupValues[1]
    return name.replaceFirstChar { it.uppercase() } + " " + match.groupValues[2] + "." + match.groupValues[3]
}

/**
 * Web `getSubagentModel`: the models the subagent's own children ran under, in
 * the order they first appear, each named as the badge names it — a run that
 * switched models mid-way says both. The children are authoritative, so an
 * explicit `input.model` is only the answer when no child says one. Null when
 * neither knows: the calling session's model is never a fallback.
 */
internal fun subagentModel(children: List<ChatBlock>, explicitModel: String?): String? {
    val seen = LinkedHashSet<String>()
    for (child in children) {
        val model = when (child) {
            is ToolCallBlock -> child.model
            is AgentTextBlock -> child.model
            is AgentReasoningBlock -> child.model
            is CodexReviewBlock -> child.model
            is CliOutputBlock -> child.model
            is AgentEventBlock -> child.model
            else -> null
        }
        if (!model.isNullOrEmpty()) seen += model
    }
    if (seen.isNotEmpty()) return seen.joinToString(", ") { formatSubagentModelLabel(it) }
    return explicitModel?.takeIf { it.isNotEmpty() }?.let(::formatSubagentModelLabel)
}

/** The child calls a details page lists as the call's trace (web `trace.tsx` `getTraceChildren`). */
internal fun toolTraceChildren(block: ToolCallBlock): List<ToolCallBlock>? {
    if (!showsSubagentTrace(block.tool.name)) return null
    return subagentChildCalls(block.children).takeIf { it.isNotEmpty() }
}

/** Web `readSummaryFields`: the totals a Task result carries about its own run, where it carries them. */
internal data class ToolTraceSummary(val calls: Int, val totalTokens: Double?, val totalDurationMs: Double?)

/** A `result` field as the number the trace prints, or null when it is not one. */
private fun JsonElement?.numberValue(): Double? =
    (this as? JsonPrimitive)?.takeIf { it !is JsonNull && !it.isString }?.content?.toDoubleOrNull()

/** Web `TraceSection`'s counts: the result's own `totalToolUseCount`, else how many children there are. */
internal fun toolTraceSummary(block: ToolCallBlock, childCalls: Int): ToolTraceSummary {
    val result = block.tool.result as? JsonObject
    val declared = result?.get("totalToolUseCount").numberValue()?.toInt()
    return ToolTraceSummary(
        calls = declared ?: childCalls,
        totalTokens = result?.get("totalTokens").numberValue(),
        totalDurationMs = result?.get("totalDurationMs").numberValue(),
    )
}

/**
 * Web `getTraceSummaryText`: "3 calls · 12.3k tok · 1.2s" — the caller's own
 * word for a call, then the tokens in thousands (one decimal) and the run's
 * duration, each only when the result said it.
 */
internal fun traceSummaryText(summary: ToolTraceSummary, callsSuffix: String): String {
    val parts = mutableListOf("${summary.calls} $callsSuffix")
    summary.totalTokens?.let { tokens ->
        parts += String.format(java.util.Locale.US, "%.1fk tok", tokens / 1000.0)
    }
    summary.totalDurationMs?.let { ms -> parts += formatToolDuration(Math.round(ms)) }
    return parts.joinToString(" · ")
}

/**
 * What a row of a subagent's card says about one child call (web
 * `formatTaskChildLabel` reads the child's presentation, which is made of
 * these input fields — the ones `TranscriptProjection` already keeps for a
 * group's header, so a peek costs no more than a group's title).
 */
private val PEEK_INPUT_KEYS = setOf(
    "file_path", "path", "file", "filePath", "notebook_path", "pattern", "query", "command", "cmd",
    "description", "url", "prompt", "subagent_type", "name", "recipient",
)
private const val PEEK_INPUT_LIMIT = 240

private fun peekInput(input: JsonElement?): JsonElement? {
    val obj = input as? JsonObject ?: return null
    val kept = JsonObject(obj.filterKeys { it in PEEK_INPUT_KEYS }.mapNotNull { (key, value) ->
        val short = when {
            value is JsonPrimitive && value.isString -> JsonPrimitive(value.content.take(PEEK_INPUT_LIMIT))
            value is JsonPrimitive -> value
            else -> null // a nested object is no part of a one-line label
        } ?: return@mapNotNull null
        key to short
    }.toMap())
    return kept.takeIf { it.isNotEmpty() }
}

/** One child call as a card's peek keeps it: its state, its clocks and what a label points at — never its result. */
private fun peekChild(block: ChatBlock): ToolCallBlock? {
    val tool = block as? ToolCallBlock ?: return null
    return ToolCallBlock(
        tool.id, tool.localId, tool.createdAt, tool.invokedAt,
        durationMs = tool.durationMs, usage = tool.usage, model = tool.model,
        roundSummary = tool.roundSummary,
        tool = tool.tool.copy(input = peekInput(tool.tool.input), result = null, permission = null),
        children = emptyList(), meta = null,
    )
}

/**
 * The children a subagent card draws under its header (web
 * `getTaskSummaryChildren`). The transcript projection drops every payload —
 * children included — so a reduced copy of the subagent's own calls is put
 * back on the card here: their states, their times, and the input fields a
 * one-line label is made of, never a result.
 *
 * Remembered per card by how many children it has — a subagent's trace only
 * ever grows while it runs — and re-derived when the rows the card actually
 * draws (the last three) are not the ones it drew, or when one of those
 * changed state. Both the reduced children and the card they sit on are kept,
 * so a pass that changed nothing hands Compose the very same row.
 */
internal class SubagentPeekProjection {
    private val peeks = HashMap<String, Pair<Pair<Int, String>, List<ChatBlock>>>()
    private val cards = HashMap<String, Pair<List<ChatBlock>, ToolCallBlock>>()
    private val seen = HashSet<String>()

    /** Every projected block, with a subagent card carrying what its peek draws. */
    fun project(blocks: List<VisibleChatBlock>): List<VisibleChatBlock> {
        if (blocks.none { it is ToolCallBlock && showsSubagentTrace(it.tool.name) }) {
            // Nothing here is a subagent's: the rows are the projection's own.
            if (peeks.isNotEmpty()) peeks.clear()
            if (cards.isNotEmpty()) cards.clear()
            return blocks
        }
        seen.clear()
        val rows = blocks.map { block ->
            if (block !is ToolCallBlock) return@map block
            val card = cardFor(block)
            if (card !== block) seen += card.id
            card
        }
        // A card the window no longer holds takes its caches with it.
        if (peeks.isNotEmpty()) peeks.keys.retainAll(seen)
        if (cards.isNotEmpty()) cards.keys.retainAll(seen)
        return rows
    }

    private fun childrenFor(block: ToolCallBlock): List<ChatBlock> {
        val children = block.children
        if (children.isEmpty() || !showsSubagentTrace(block.tool.name)) return emptyList()
        val key = peekKey(children)
        peeks[block.id]?.let { (cached, reduced) -> if (cached == key) return reduced }
        val reduced = children.mapNotNull(::peekChild)
        if (reduced.isEmpty()) return emptyList()
        peeks[block.id] = key to reduced
        return reduced
    }

    private fun cardFor(block: ToolCallBlock): ToolCallBlock {
        val children = childrenFor(block)
        if (children.isEmpty()) return block
        cards[block.id]?.let { (cachedChildren, card) -> if (cachedChildren === children) return card }
        val card = ToolCallBlock(
            block.id, block.localId, block.createdAt, block.invokedAt,
            durationMs = block.durationMs, usage = block.usage, model = block.model,
            roundSummary = block.roundSummary, tool = block.tool, children = children, meta = block.meta,
        )
        cards[block.id] = children to card
        return card
    }

    /** How many children the card has, and what state the three it draws are in. */
    private fun peekKey(children: List<ChatBlock>): Pair<Int, String> = children.size to
        children.takeLast(SUBAGENT_PEEK_LIMIT).joinToString(",") { it.id + ":" + (it as? ToolCallBlock)?.tool?.state }
}

// ----------------------------------------------------------- run streams --
// Web `_results.tsx` `extractStdoutStderr` (:350-369) draws a command's two
// streams as two labelled code blocks; the merged "stderr:" paragraph
// `extractResultText` builds stays for every other reader of the payload.

/** A command result's two streams; either may be absent, and both may be empty. */
internal data class StdoutStderr(val stdout: String?, val stderr: String?)

/**
 * Web `extractStdoutStderr`: the result's own `stdout`/`stderr`, else the pair
 * its envelope (`output`, and here also `result`/`data`) carries.
 */
internal fun extractStdoutStderr(result: JsonElement?, depth: Int = 0): StdoutStderr? {
    if (depth > 4) return null
    val obj = result as? JsonObject ?: return null
    val stdout = obj["stdout"].textValue()
    val stderr = obj["stderr"].textValue()
    if (stdout != null || stderr != null) return StdoutStderr(stdout, stderr)
    for (key in listOf("output", "result", "data")) {
        val nested = extractStdoutStderr(obj[key], depth + 1)
        if (nested != null) return nested
    }
    return null
}

/**
 * Web `CodexBashResultView`'s status pill (`_results.tsx`:574-576): `exit N`
 * when the payload carries a numeric exit code, else its status word.
 */
internal fun streamBadge(result: JsonElement?, depth: Int = 0): String? {
    if (depth > 4) return null
    val obj = result as? JsonObject ?: return null
    val exitCode = listOf("exit_code", "exitCode").firstNotNullOfOrNull { key ->
        (obj[key] as? JsonPrimitive)?.takeIf { it !is JsonNull && !it.isString && it.content.toDoubleOrNull() != null }
    }
    exitCode?.let { return "exit ${it.content}" }
    (obj["status"] as? JsonPrimitive)?.takeIf { it !is JsonNull && it.isString }?.content?.takeIf { it.isNotEmpty() }
        ?.let { return it }
    for (key in listOf("output", "result", "data")) {
        val nested = streamBadge(obj[key], depth + 1)
        if (nested != null) return nested
    }
    return null
}

// ------------------------------------------------------------ file reads --
// Web `_results.tsx` `ReadResultView` (:669-711): the opened file's path, the
// content under a "File content" label, and the file's own line numbers.

/** Web `extractReadFileContent` (:371-386): a `result.file` with its content. */
internal data class ReadFileContent(val filePath: String?, val content: String)

internal fun extractReadFileContent(result: JsonElement?): ReadFileContent? {
    val file = (result as? JsonObject)?.get("file") as? JsonObject ?: return null
    val content = file["content"].textValue() ?: return null
    return ReadFileContent(getInputStringAny(file, listOf("filePath", "file_path")), content)
}

/** A read whose lines each carry their true file line number. */
internal data class NumberedFileLines(val startLine: Int, val body: String)

private val NUMBERED_FILE_LINE = Regex("^(\\d+): ?(.*)$")

/**
 * Web `parseNumberedFileLines` (:427-443): agy prefixes every read line with
 * its real number ("50: <line>", "51: <line>", …). The block is numbered only
 * when the prefixes are strictly consecutive; then the numbers are stripped
 * and the first one kept so the gutter starts where the read did instead of
 * restarting at 1 (which would make a partial read look like line 1).
 */
internal fun parseNumberedFileLines(text: String): NumberedFileLines? {
    val lines = text.split('\n')
    if (lines.size < 2) return null
    var startLine: Int? = null
    var expected = 0
    val body = ArrayList<String>(lines.size)
    for (line in lines) {
        val match = NUMBERED_FILE_LINE.matchEntire(line) ?: return null
        val number = match.groupValues[1].toIntOrNull() ?: return null
        if (startLine == null) {
            startLine = number
            expected = number
        }
        if (number != expected) return null
        expected++
        body += match.groupValues[2]
    }
    val start = startLine ?: return null
    return NumberedFileLines(start, body.joinToString("\n"))
}

/** An opencode read's `path`/`content` envelope, unwrapped. */
internal data class OpencodeReadOutput(val path: String?, val body: String, val isOpencodeRead: Boolean)

private val OPENCODE_READ_ENVELOPE =
    Regex("^<path>([\\s\\S]*?)</path>\\s*<type>file</type>\\s*<content>\\n?([\\s\\S]*)</content>\\s*$")
private val OPENCODE_END_OF_FILE = Regex("\\n\\(End of file[^)]*\\)\\n?$")

/** Web `unwrapOpencodeReadOutput` (:445-453): opencode wraps a read in `<path>/<content>`. */
internal fun unwrapOpencodeReadOutput(text: String): OpencodeReadOutput {
    val wrapper = OPENCODE_READ_ENVELOPE.matchEntire(text)
        ?: return OpencodeReadOutput(path = null, body = text, isOpencodeRead = false)
    return OpencodeReadOutput(
        path = wrapper.groupValues[1].trim(),
        body = wrapper.groupValues[2].replace(OPENCODE_END_OF_FILE, ""),
        isOpencodeRead = true,
    )
}

/** Web `basename` (`utils/path.ts`): the last segment of a POSIX or Windows path. */
internal fun basenamePath(path: String): String {
    val parts = path.replace('\\', '/').split('/').filter { it.isNotEmpty() }
    return parts.lastOrNull() ?: path
}
