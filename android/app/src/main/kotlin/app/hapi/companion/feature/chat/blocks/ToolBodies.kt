package app.hapi.companion.feature.chat.blocks

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.ui.text.style.TextDecoration
import app.hapi.companion.ui.theme.HapiPalette
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import app.hapi.companion.ui.components.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.ProgressBarRangeInfo
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.progressBarRangeInfo
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import app.hapi.companion.ui.components.HapiIcons
import app.hapi.companion.R
import app.hapi.companion.feature.chat.MessagePageBudget
import app.hapi.companion.feature.chat.PagedTextContent
import app.hapi.companion.feature.chat.displayPath
import app.hapi.companion.feature.chat.textPageEnd
import app.hapi.companion.feature.chat.terminalCommand
import app.hapi.companion.ui.components.DiffView
import app.hapi.companion.ui.components.HapiCircleDotGlyph
import app.hapi.companion.ui.components.HapiSquareCheckGlyph
import app.hapi.companion.ui.components.HapiSquareGlyph
import app.hapi.companion.ui.markdown.CodeBlock
import app.hapi.companion.ui.markdown.Markdown
import app.hapi.companion.ui.theme.HapiTypography
import app.hapi.companion.ui.theme.hapi
import app.hapi.companion.ui.theme.hapiTokens
import app.hapi.protocol.chat.ChatToolCall
import app.hapi.protocol.chat.ChecklistStatus
import app.hapi.protocol.chat.GoalResult
import app.hapi.protocol.chat.GoalSnapshot
import app.hapi.protocol.chat.GoalTokenBudget
import app.hapi.protocol.chat.PendingGoalRequest
import app.hapi.protocol.chat.PluginManagerOutcome
import app.hapi.protocol.chat.RunCodeOutcome
import app.hapi.protocol.chat.WorkflowOutcome
import app.hapi.protocol.chat.WorkflowPlan
import app.hapi.protocol.chat.canShowGoalPreview
import app.hapi.protocol.chat.formatDuration
import app.hapi.protocol.chat.getPendingGoalRequest
import app.hapi.protocol.chat.isGoalToolName
import app.hapi.protocol.chat.isSubagentToolName
import app.hapi.protocol.chat.parseGoalToolResult
import app.hapi.protocol.chat.parsePluginManagerResult
import app.hapi.protocol.chat.parseRunCodeResult
import app.hapi.protocol.chat.parseWorkflowInput
import app.hapi.protocol.chat.parseWorkflowResult
import app.hapi.protocol.chat.prettyPrintJson
import app.hapi.protocol.chat.workflowPhaseStatus
import app.hapi.protocol.chat.getInputString
import app.hapi.protocol.chat.getInputStringAny
import app.hapi.protocol.chat.truncate
import app.hapi.protocol.git.DiffFile
import app.hapi.protocol.git.UnifiedDiffParser
import app.hapi.protocol.wire.HapiJson
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import java.text.DateFormat
import java.text.NumberFormat
import java.util.Date
import java.util.Locale
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import androidx.compose.material3.Surface
import app.hapi.companion.feature.chat.TextBudget
import app.hapi.companion.feature.chat.ToolPageBudget

/**
 * Expanded tool-card body: input rendering per tool kind + the result section
 * (the read-only slice of `web/src/components/ToolCard/views/`):
 *
 * - terminal family → command as a bash code block, stdout/stderr terminal-styled;
 * - `Edit`/`MultiEdit` structured edits → before/after code blocks (the web
 *   derives a word diff from `old_string`/`new_string`; ported minimally);
 * - `Write` → the written content as a code block;
 * - `CodexDiff` (and any input/result that parses as a unified diff) → [DiffView];
 * - `TodoWrite`/`update_plan` → checklist rows;
 * - DSH's raw lowercase names (`bash`, `edit`, `write`, `todo_write`, …)
 *   resolve through [toolPresentationName] onto the twins above; every
 *   branch falls back to the generic JSON view on foreign input shapes;
 * - `ExitPlanMode`/`exit_plan_mode` → complete Markdown proposal from input;
 * - Ask/RequestUserInput → questions + selected answers, read-only;
 * - DSH `workflow` / `run_code` / `plugin_manager`, and the goal tools →
 *   their dedicated views ([ToolViewKind]), as the web's `getToolViewComponent`
 *   routes them: the inline card's body is that view and nothing else; the
 *   inspector shows it under "Input", then the Result section (the outcome
 *   view for a workflow, the goal view for a goal call, the generic one else);
 * - the agent family (`CodexAgent` and its nine snake twins) → the prompt in
 *   full, the call's own fields as chips, and the web's one-line outcome (see
 *   `CodexAgentView`); the recorded JSON stays behind "Source";
 * - anything else → pretty-printed JSON input, then the generic result.
 */
@Composable
internal fun ToolCallBody(
    tool: ChatToolCall,
    basePath: String?,
    modifier: Modifier = Modifier,
    /** The "source" toggle under the content (the inspector's); off in a card's inline body, as on the web. */
    showSourceToggle: Boolean = true,
    /**
     * A to-do or plan tool's card body is its checklist and nothing else
     * (web `TodoWriteView`, `UpdatePlanView`); the inspector shows the
     * input and the result too.
     */
    checklistOnly: Boolean = false,
    /** The tool's dedicated view (web `toolViewRegistry` / the goal preview); null, the default, is looked up. */
    toolView: ToolViewKind? = toolViewKind(tool),
) {
    val questionTool = isQuestionDetailsTool(tool.name)
    val plan = planProposalMarkdown(tool)
    val answers = if (questionTool) tool.permission?.answers else null
    val checklist = if (checklistOnly) checklistItems(tool.input) else null
    Column(modifier = modifier, verticalArrangement = Arrangement.spacedBy(8.dp)) {
        if (checklist != null) {
            ChecklistList(checklist)
        } else if (questionTool) {
            QuestionToolBody(tool, basePath)
        } else if (plan != null) {
            // Plans are reading documents, never paged/truncated tool source.
            Markdown(text = plan)
            if (planProposalShowsResult(tool)) ToolResultSection(tool, basePath)
        } else if (toolView != null) {
            ToolViewBody(tool, toolView, dialog = showSourceToggle, basePath = basePath)
        } else {
            SectionLabel(stringResource(R.string.settings_usage_input))
            ToolInputSection(tool, basePath)
            ToolResultSection(tool, basePath)
        }
    var sourceExpanded by rememberSaveable(tool.id) { mutableStateOf(false) }
        if (showSourceToggle && (tool.input != null || tool.result != null || answers != null)) {
            TextButton(
                onClick = { sourceExpanded = !sourceExpanded },
                contentPadding = PaddingValues(start = 0.dp, end = 12.dp),
                colors = ButtonDefaults.textButtonColors(contentColor = MaterialTheme.hapi.textSecondary),
            ) {
                Icon(
                    imageVector = if (sourceExpanded) HapiIcons.ChevronDown else HapiIcons.ToolDetails,
                    contentDescription = null, modifier = Modifier.size(16.dp),
                )
                Text(stringResource(R.string.files_viewer_source), style = HapiTypography.rowSubtitle, modifier = Modifier.padding(start = 4.dp))
            }
            if (sourceExpanded) {
                tool.input?.let {
                    SectionLabel(stringResource(R.string.settings_usage_input))
                    GenericJsonInput(it)
                }
                tool.result?.let {
                    SectionLabel(stringResource(R.string.chat_result))
                    GenericJsonInput(it)
                }
                answers?.let {
                    SectionLabel(stringResource(R.string.tool_question_answers))
                    GenericJsonInput(it)
                }
            }
        }
    }
}

@Composable
private fun QuestionToolBody(tool: ChatToolCall, basePath: String?) {
    // Compose test effects can resume on a worker. Keep CPU work off-main,
    // but publish every resulting state change on Android's main thread.
    val details by produceState<QuestionToolDetails?>(null, tool) {
        val prepared = withContext(Dispatchers.Default) { questionToolDetails(tool) }
        withContext(Dispatchers.Main.immediate) { value = prepared }
    }
    val prepared = details
    if (prepared == null) {
        androidx.compose.material3.CircularProgressIndicator()
    } else {
        SectionLabel(stringResource(if (prepared.hasAnswers) R.string.tool_questions_answers else R.string.settings_usage_input))
        if (prepared.questions.isEmpty()) GenericJsonInput(tool.input)
        else QuestionDetailsView(prepared.questions)
        if (prepared.showResult) ToolResultSection(tool, basePath)
    }
}

// ------------------------------------------------------------------ input --

@Composable
private fun ToolInputSection(tool: ChatToolCall, basePath: String?) {
    val input = tool.input
    val name = toolPresentationName(tool.name)
    when {
        name in TERMINAL_TOOLS -> {
            val command = terminalCommand(input)
            if (command != null) ToolTextContent(code = command, language = "bash") else GenericJsonInput(input)
        }

        name == "exec" -> {
            val source = toolSourceInput(input, listOf("code", "script"))
            if (source != null) ToolTextContent(code = source, language = "javascript") else GenericJsonInput(input)
        }

        name == "CodexPatch" -> {
            val patch = toolSourceInput(input, listOf("patch", "input", "command"))
            val changes = remember(input) { codexPatchFiles(input) }
            when {
                patch != null -> ToolTextContent(code = patch, language = "diff")
                changes.isEmpty() -> GenericJsonInput(input)
                else -> changes.forEach { change ->
                    val path = displayPath(change.path, basePath)
                    val diff = change.diff
                    val file = remember(path, diff) { diff?.takeIf { fitsToolPage(it) }?.let { codexPatchDiff(it, path) } }
                    if (file != null) DiffView(file = file) else {
                        Text(text = path)
                        if (!diff.isNullOrEmpty()) ToolTextContent(code = diff, language = "diff")
                    }
                }
            }
        }

        name == "Edit" -> {
            val old = getInputString(input, "old_string")
            val new = getInputString(input, "new_string")
            if (old != null && new != null) {
                BeforeAfter(old, new, languageForPath(getInputStringAny(input, listOf("file_path", "path"))))
            } else {
                GenericJsonInput(input)
            }
        }

        name == "MultiEdit" -> {
            val language = languageForPath(getInputStringAny(input, listOf("file_path", "path")))
            val edits = (input as? JsonObject)?.get("edits") as? JsonArray
            if (!edits.isNullOrEmpty()) {
                edits.forEachIndexed { index, edit ->
                    val old = getInputString(edit, "old_string")
                    val new = getInputString(edit, "new_string")
                    if (old != null && new != null) {
                        if (edits.size > 1) {
                            SectionLabel(stringResource(R.string.chat_edit_n_of_m, index + 1, edits.size))
                        }
                        BeforeAfter(old, new, language)
                    } else {
                        GenericJsonInput(edit)
                    }
                }
            } else {
                GenericJsonInput(input)
            }
        }

        name == "Write" -> {
            val content = getInputStringAny(input, listOf("content", "text"))
            if (content != null) {
                ToolTextContent(
                    code = content,
                    language = languageForPath(getInputStringAny(input, listOf("file_path", "path"))),
                )
            } else {
                GenericJsonInput(input)
            }
        }

        name == "CodexDiff" -> {
            val unified = getInputString(input, "unified_diff")
            val files = remember(unified) { unified?.takeIf { fitsToolPage(it) }?.let(::tryParseDiff) }
            if (files != null) {
                files.forEach { DiffView(file = it) }
            } else if (unified != null) {
                ToolTextContent(code = unified, language = "diff")
            } else {
                GenericJsonInput(input)
            }
        }

        // `todo_write` (DSH) arrives through the toolPresentationName alias.
        name == "TodoWrite" || name == "update_plan" -> {
            val items = checklistItems(input)
            if (items.isNotEmpty()) ChecklistList(items) else GenericJsonInput(input)
        }

        name == "request_user_input_async" -> {
            QuestionsReadOnly(input)
        }

        // The agent family (web `ToolCard/views/_all.tsx` `CodexAgentView`):
        // the whole prompt, then the call's own key fields as chips. The raw
        // JSON stays behind the body's "Source" fold, as the web's dialog does.
        name in CODEX_AGENT_TOOLS -> AgentToolInput(name, input)

        // P6t C: `Task`/`Agent` (and their `<name>:<type>` flavors) are the same
        // subagent concept — prompt as the body, the call's fields as chips —
        // instead of the raw JSON dump this branch used to end in.
        isSubagentToolName(name) -> AgentToolInput(name, input)

        else -> GenericJsonInput(input)
    }
}

// ------------------------------------------------- line diff (Edit / MultiEdit) --
// Web `EditView.tsx` + `DiffView.tsx`: an edit is shown as a line diff of what
// it replaces against what it writes — `+N` / `−N` in the header and one row
// per line, painted with the diff tokens — not as two whole snippets. The
// rows come from [diffLines], a plain LCS over lines like the `diff`
// package's `diffLines`; a whole diff larger than the tool page budget is
// shown a page at a time ([diffPage] over `ToolPageBudget`), as the web's
// dialog pages its own body.

/** What became of one line: kept, added, or removed. */
internal enum class DiffLineKind { Same, Added, Removed }

/** One row of a line diff. */
internal data class DiffLine(val kind: DiffLineKind, val text: String)

/** `+N` / `−N` for a diff header (web `DiffView`'s stat badges). */
internal data class DiffStats(val additions: Int, val deletions: Int)

internal fun diffStats(rows: List<DiffLine>): DiffStats = DiffStats(
    additions = rows.count { it.kind == DiffLineKind.Added },
    deletions = rows.count { it.kind == DiffLineKind.Removed },
)

/** Web `splitDiffLines`: the document's lines, without the empty tail a final newline leaves. */
internal fun splitDiffLines(text: String): List<String> {
    if (text.isEmpty()) return emptyList()
    val lines = text.split('\n').toMutableList()
    if (lines.isNotEmpty() && lines.last().isEmpty()) lines.removeAt(lines.lastIndex)
    return lines.map { it.removeSuffix("\r") }
}

/** Above this many cells the LCS table is not worth its memory; the middle becomes a replacement. */
private const val DIFF_MAX_CELLS = 1_000_000L

/**
 * Web `diffLines(old, new)`: the longest common subsequence of the two
 * documents' lines, in order. The unchanged head and tail are matched off
 * first, so an edit touching one hunk of a long file only tables that hunk;
 * a middle too large to table is reported as its removal and its addition.
 */
internal fun diffLines(old: String, new: String): List<DiffLine> {
    val before = splitDiffLines(old)
    val after = splitDiffLines(new)
    var prefix = 0
    while (prefix < before.size && prefix < after.size && before[prefix] == after[prefix]) prefix++
    var suffix = 0
    while (suffix < before.size - prefix && suffix < after.size - prefix &&
        before[before.size - 1 - suffix] == after[after.size - 1 - suffix]
    ) {
        suffix++
    }
    val rows = ArrayList<DiffLine>(before.size + after.size)
    for (index in 0 until prefix) rows += DiffLine(DiffLineKind.Same, before[index])
    rows += diffMiddle(
        before.subList(prefix, before.size - suffix),
        after.subList(prefix, after.size - suffix),
    )
    for (index in before.size - suffix until before.size) rows += DiffLine(DiffLineKind.Same, before[index])
    return rows
}

private fun diffMiddle(before: List<String>, after: List<String>): List<DiffLine> {
    if (before.isEmpty()) return after.map { DiffLine(DiffLineKind.Added, it) }
    if (after.isEmpty()) return before.map { DiffLine(DiffLineKind.Removed, it) }
    if (before.size.toLong() * after.size.toLong() > DIFF_MAX_CELLS) {
        return before.map { DiffLine(DiffLineKind.Removed, it) } + after.map { DiffLine(DiffLineKind.Added, it) }
    }
    val n = before.size
    val m = after.size
    val width = m + 1
    // `table[i][j]` = the LCS length of before[i..] and after[j..].
    val table = IntArray((n + 1) * width)
    for (i in n - 1 downTo 0) {
        for (j in m - 1 downTo 0) {
            table[i * width + j] = if (before[i] == after[j]) {
                table[(i + 1) * width + j + 1] + 1
            } else {
                maxOf(table[(i + 1) * width + j], table[i * width + j + 1])
            }
        }
    }
    val rows = ArrayList<DiffLine>(n + m)
    var i = 0
    var j = 0
    while (i < n && j < m) {
        when {
            before[i] == after[j] -> {
                rows += DiffLine(DiffLineKind.Same, before[i])
                i++
                j++
            }
            table[(i + 1) * width + j] >= table[i * width + j + 1] -> {
                rows += DiffLine(DiffLineKind.Removed, before[i])
                i++
            }
            else -> {
                rows += DiffLine(DiffLineKind.Added, after[j])
                j++
            }
        }
    }
    while (i < n) rows += DiffLine(DiffLineKind.Removed, before[i++])
    while (j < m) rows += DiffLine(DiffLineKind.Added, after[j++])
    return rows
}

/** One page of diff rows and where the next page starts. */
internal data class DiffPage(val rows: List<DiffLine>, val end: Int)

/** The rows from [start] that fit [budget] (`ToolPageBudget`), counted the way the tool text is. */
internal fun diffPage(rows: List<DiffLine>, start: Int = 0, budget: TextBudget = ToolPageBudget): DiffPage {
    val from = start.coerceIn(0, rows.size)
    var end = from
    var characters = 0
    while (end < rows.size && end - from < budget.lines) {
        val length = rows[end].text.length + 2
        if (end > from && characters + length > budget.characters) break
        characters += length
        end++
    }
    return DiffPage(rows.subList(from, end), end)
}

/** Every page up to [pages] of [rows], in order. */
internal fun diffPages(rows: List<DiffLine>, pages: Int, budget: TextBudget = ToolPageBudget): List<DiffLine> {
    val shown = ArrayList<DiffLine>(rows.size)
    var start = 0
    repeat(pages.coerceAtLeast(1)) {
        val page = diffPage(rows, start, budget)
        shown += page.rows
        start = page.end
    }
    return shown
}

@Composable
private fun BeforeAfter(old: String, new: String, language: String?) {
    val rows = remember(old, new) { diffLines(old, new) }
    InlineDiff(rows)
}

@Composable
private fun InlineDiff(rows: List<DiffLine>) {
    val tokens = MaterialTheme.hapiTokens
    val stats = remember(rows) { diffStats(rows) }
    var pages by remember(rows) { mutableStateOf(1) }
    val shown = remember(rows, pages) { diffPages(rows, pages) }
    val pageEnd = remember(rows, pages) { diffPage(rows, shown.size).end }
    Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
        Row(
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(6.dp),
            modifier = Modifier.testTag("tool-diff-stats"),
        ) {
            DiffStat(stats.additions, added = true)
            DiffStat(stats.deletions, added = false)
        }
        Column(modifier = Modifier.fillMaxWidth().testTag("tool-diff")) {
            if (shown.isEmpty()) {
                val emptyLabel = stringResource(R.string.chat_empty_snippet)
                Text(emptyLabel, style = HapiTypography.code, color = MaterialTheme.hapi.hint)
            }
            shown.forEach { line -> DiffRow(line) }
        }
        if (pageEnd < rows.size) {
            TextButton(
                onClick = { pages += 1 },
                modifier = Modifier.heightIn(min = 48.dp).testTag("tool-diff-more"),
            ) {
                Text(stringResource(R.string.chat_diff_more_lines, rows.size - pageEnd), style = MaterialTheme.typography.labelSmall)
            }
        }
    }
}

/** Web `DiffView`'s stat badge: `+12` / `-3`, rounded, on the token's own ground. */
@Composable
private fun DiffStat(value: Int, added: Boolean) {
    val tokens = MaterialTheme.hapiTokens
    Surface(
        color = if (added) tokens.diffAddedBg else tokens.diffRemovedBg,
        contentColor = if (added) tokens.diffAddedText else tokens.diffRemovedText,
        shape = RoundedCornerShape(999.dp),
    ) {
        Text(
            text = (if (added) "+" else "-") + value,
            style = HapiTypography.caption.copy(fontWeight = FontWeight.Medium, fontSize = 10.sp, lineHeight = 10.sp),
            modifier = Modifier.padding(horizontal = 8.dp, vertical = 2.dp).testTag(
                if (added) "tool-diff-added" else "tool-diff-removed",
            ),
        )
    }
}

/** One diff line: its own ground, its sign, then the line itself in the code face. */
@Composable
private fun DiffRow(line: DiffLine) {
    val tokens = MaterialTheme.hapiTokens
    val background = when (line.kind) {
        DiffLineKind.Added -> tokens.diffAddedBg
        DiffLineKind.Removed -> tokens.diffRemovedBg
        DiffLineKind.Same -> Color.Transparent
    }
    val ink = when (line.kind) {
        DiffLineKind.Added -> tokens.diffAddedText
        DiffLineKind.Removed -> tokens.diffRemovedText
        DiffLineKind.Same -> MaterialTheme.hapi.hint
    }
    val sign = when (line.kind) {
        DiffLineKind.Added -> "+"
        DiffLineKind.Removed -> "-"
        DiffLineKind.Same -> " "
    }
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .background(background)
            .padding(horizontal = 6.dp, vertical = 1.dp),
    ) {
        Text(
            text = sign,
            style = HapiTypography.code.copy(color = ink),
            modifier = Modifier.widthIn(min = 10.dp),
        )
        Text(text = line.text.ifEmpty { " " }, style = HapiTypography.code.copy(color = ink))
    }
}

@Composable
private fun GenericJsonInput(input: JsonElement?) {
    when {
        input == null || input is JsonNull -> Unit
        input is JsonPrimitive && input.isString -> ToolTextContent(code = input.content, language = null)
        else -> {
            val text by produceState<String?>(null, input) {
                withContext(Dispatchers.Main.immediate) { value = null }
                val prepared = withContext(Dispatchers.Default) { prettyJson(input) }
                withContext(Dispatchers.Main.immediate) { value = prepared }
            }
            text?.let { ToolTextContent(code = it, language = "json") }
        }
    }
}

@Composable
private fun QuestionsReadOnly(input: JsonElement?) {
    val questions = (input as? JsonObject)?.get("questions") as? JsonArray
    if (questions.isNullOrEmpty()) {
        GenericJsonInput(input)
        return
    }
    val hint = MaterialTheme.hapi.hint
    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
        questions.forEach { entry ->
            val question = entry as? JsonObject
            if (question == null || getInputStringAny(question, listOf("question", "title")) == null) {
                GenericJsonInput(entry)
                return@forEach
            }
            val header = (question["header"] as? JsonPrimitive)?.contentOrNullIfNotString()
            val text = getInputStringAny(question, listOf("question", "title"))
            Column {
                header?.let {
                    Text(text = it, style = MaterialTheme.typography.labelLarge, fontWeight = FontWeight.SemiBold)
                }
                text?.let {
                    Text(text = it, style = MaterialTheme.typography.bodyMedium)
                }
                val options = question["options"] as? JsonArray
                options?.forEach { option ->
                    Text(
                        text = "◦ ${toolQuestionOptionText(option)}",
                        style = MaterialTheme.typography.bodySmall,
                        color = hint,
                        modifier = Modifier.padding(start = 8.dp, top = 2.dp),
                    )
                }
            }
        }
    }
}

// ------------------------------------------------------------ agent tools --
// Ports of `web/src/components/ToolCard/views/_all.tsx` `CodexAgentView` and
// the parsers behind it (`components/ToolCard/codexAgents.ts`). The card shows
// the call's prompt in full — never a summary of it — then one chip per field
// the tool actually sends, and its result as the web's one-line outcome. The
// words on those chips are the web's hardcoded English there ("Agent",
// "Status", "Work", …), as the workflow view's are.

/** Agent-family tool names: the web registry's `CodexAgent` and its nine snake twins. */
internal val CODEX_AGENT_TOOLS: Set<String> = setOf(
    "CodexAgent",
    "spawn_agent",
    "send_input",
    "send_message",
    "resume_agent",
    "followup_task",
    "wait_agent",
    "close_agent",
    "interrupt_agent",
    "list_agents",
)

internal fun isCodexAgentTool(toolName: String): Boolean = toolPresentationName(toolName) in CODEX_AGENT_TOOLS

/** Web `getCodexAgentPrompt`: `message`/`prompt`, else the text of a list-shaped `items`. */
internal fun codexAgentPrompt(input: JsonElement?): String? {
    getInputStringAny(input, listOf("message", "prompt"))?.let { return it }
    val items = (input as? JsonObject)?.get("items") as? JsonArray ?: return null
    val parts = items.mapNotNull { item ->
        ((item as? JsonObject)?.get("text") as? JsonPrimitive)
            ?.takeIf { it.isString }?.content?.trim()?.takeIf { it.isNotEmpty() }
    }
    return if (parts.isEmpty()) null else parts.joinToString("\n\n")
}

/** A non-blank string value (web `asNonEmptyString`). */
private fun agentText(value: JsonElement?): String? =
    ((value as? JsonPrimitive)?.takeIf { it.isString }?.content)?.takeIf { it.isNotBlank() }

/** A JSON number as its label (`1500`, `1.5`); strings and booleans are not numbers, as in JS. */
private fun agentNumber(value: JsonElement?): String? {
    val primitive = value as? JsonPrimitive ?: return null
    if (primitive.isString || primitive is JsonNull) return null
    val number = primitive.content.toDoubleOrNull() ?: return null
    return if (number % 1.0 == 0.0) number.toLong().toString() else number.toString()
}

/** Web `getCodexAgentTargets`: the non-empty `targets` entries, else the single id fields. */
private fun codexAgentTargets(obj: JsonObject): List<String> {
    val list = (obj["targets"] as? JsonArray).orEmpty()
        .mapNotNull { entry -> (entry as? JsonPrimitive)?.takeIf { it.isString }?.content?.takeIf { it.isNotEmpty() } }
    if (list.isNotEmpty()) return list
    // The id keys can name the same agent twice (`target` and `agent_id`); one chip says it once.
    return listOf("target", "id", "agent_id", "agentId").mapNotNull { key -> agentText(obj[key]) }.distinct()
}

private val AGENT_STATUS_STATES = setOf(
    "completed", "errored", "failed", "error", "canceled", "cancelled", "killed",
    "running", "pending", "pending_init", "interrupted", "shutdown", "not_found",
)
private val AGENT_CAMEL_BOUNDARY = Regex("([a-z0-9])([A-Z])")
private val AGENT_STATE_SEPARATORS = Regex("[\\s-]+")

/** Web `normalizeStatusState`: camel/kebab/space spellings onto the known states, `cancelled`/`errored` folded. */
private fun normalizeAgentState(raw: String): String? {
    val state = raw.trim()
        .replace(AGENT_CAMEL_BOUNDARY, "$1_$2")
        .lowercase()
        .replace(AGENT_STATE_SEPARATORS, "_")
    if (state !in AGENT_STATUS_STATES) return null
    return when (state) {
        "cancelled" -> "canceled"
        "errored" -> "error"
        else -> state
    }
}

/** Web `extractStatusState`: a state word, a state-shaped key of an object, its `status`/`state`, else `completed`. */
private fun agentState(value: JsonElement?): String = when (value) {
    is JsonObject -> {
        val named = AGENT_STATUS_STATES.firstOrNull { it in value.keys }
        if (named != null) {
            normalizeAgentState(named) ?: named
        } else {
            val status = agentText(value["status"]) ?: agentText(value["state"])
            status?.let { normalizeAgentState(it) ?: it } ?: "completed"
        }
    }
    is JsonPrimitive -> if (value.isString) normalizeAgentState(value.content) ?: "completed" else "completed"
    else -> "completed"
}

private val TERMINAL_AGENT_STATUSES = setOf("completed", "failed", "error", "canceled", "cancelled")
private val AGENT_COMMAND_COMPLETED = Regex("^Command completed\\b", RegexOption.IGNORE_CASE)
private val AGENT_TOOL_COMPLETED = Regex("^Tool completed\\b", RegexOption.IGNORE_CASE)
private val AGENT_OUTPUT_READY = Regex("^Completed\\s*:\\s*", RegexOption.IGNORE_CASE)
private val AGENT_BARE_COMPLETED = Regex("^Completed$", RegexOption.IGNORE_CASE)
private val AGENT_WHITESPACE = Regex("\\s+")

/** Web `normalizeNonTerminalCodexAgentActivity`: a finished step reads as still running until the agent is done. */
private fun normalizeAgentActivity(activity: String): String = when {
    AGENT_COMMAND_COMPLETED.containsMatchIn(activity) ->
        activity.replaceFirst(AGENT_COMMAND_COMPLETED, "Command finished")
    AGENT_TOOL_COMPLETED.containsMatchIn(activity) ->
        activity.replaceFirst(AGENT_TOOL_COMPLETED, "Tool finished")
    AGENT_OUTPUT_READY.containsMatchIn(activity) ->
        activity.replaceFirst(AGENT_OUTPUT_READY, "Output ready: ")
    AGENT_BARE_COMPLETED.containsMatchIn(activity) -> "Running"
    else -> activity
}

/** Web `getCodexAgentActivity`: what the agent is doing, its finished-step wording kept while it runs. */
private fun codexAgentActivity(obj: JsonObject): String? {
    val activity = getInputStringAny(obj, listOf("activity", "statusText", "status_text", "agentStatus")) ?: return null
    val status = getInputStringAny(obj, listOf("agentStatus", "status", "state"))?.trim()?.lowercase()
    return if (status in TERMINAL_AGENT_STATUSES) activity else normalizeAgentActivity(activity)
}

/**
 * The "Work" chip (web `getCodexAgentSummary` without its prompt fallback):
 * an explicit summary/title/description, compacted and capped at the web's
 * 80 characters. The prompt itself is drawn in full above, so repeating its
 * first line here would only duplicate it.
 */
private fun codexAgentWork(obj: JsonObject): String? {
    val explicit = getInputStringAny(obj, listOf("summary", "title", "description")) ?: return null
    return truncate(explicit.replace(AGENT_WHITESPACE, " ").trim(), 80)
}

/** One chip of an agent call; [label] is the web's (English) field name. */
private enum class AgentField(val label: String) {
    AGENT("Agent"),
    STATUS("Status"),
    WORK("Work"),
    TYPE("Type"),
    MODEL("Model"),
    REASONING("Reasoning"),
    FORK_CONTEXT("Fork context"),
    TIMEOUT("Timeout"),
    PATH_PREFIX("Path prefix"),
    BACKGROUND("Background"),
    TARGETS("Target"),
}

private val SPAWN_FIELDS = listOf(
    AgentField.AGENT, AgentField.STATUS, AgentField.WORK, AgentField.TYPE, AgentField.MODEL,
    AgentField.REASONING, AgentField.FORK_CONTEXT, AgentField.TIMEOUT, AgentField.PATH_PREFIX,
    AgentField.TARGETS,
)

/** The fields a `Task`/`Agent` call carries: the prompt is its body, these are its chips. */
private val SUBAGENT_FIELDS = listOf(
    AgentField.AGENT, AgentField.STATUS, AgentField.WORK, AgentField.TYPE, AgentField.MODEL,
    AgentField.BACKGROUND, AgentField.TARGETS,
)

/**
 * Which fields each name shows, in chip order — the web's row set filtered to
 * the fields that tool actually carries (a `wait_agent` has a timeout and
 * targets, a `close_agent` has no model, `list_agents` no input of its own).
 */
private val AGENT_FIELDS: Map<String, List<AgentField>> = mapOf(
    "CodexAgent" to SPAWN_FIELDS,
    "spawn_agent" to SPAWN_FIELDS,
    "resume_agent" to listOf(AgentField.AGENT, AgentField.STATUS, AgentField.WORK, AgentField.MODEL, AgentField.REASONING, AgentField.TARGETS),
    "send_input" to listOf(AgentField.TARGETS, AgentField.STATUS, AgentField.WORK, AgentField.MODEL),
    "send_message" to listOf(AgentField.TARGETS, AgentField.STATUS, AgentField.WORK, AgentField.MODEL),
    "followup_task" to listOf(AgentField.TARGETS, AgentField.STATUS, AgentField.WORK, AgentField.MODEL),
    "wait_agent" to listOf(AgentField.TARGETS, AgentField.STATUS, AgentField.WORK, AgentField.TIMEOUT),
    "close_agent" to listOf(AgentField.TARGETS, AgentField.AGENT, AgentField.STATUS, AgentField.WORK),
    "interrupt_agent" to listOf(AgentField.TARGETS, AgentField.AGENT, AgentField.STATUS, AgentField.WORK),
    "list_agents" to emptyList(),
    // P6t C: the SDK's own subagent call (`Task`, its newer `Agent` twin, and
    // the flavored `Task:<type>` / `Agent:<type>` names) carries a prompt and
    // the same kind of fields; its details page draws those as chips too.
    "Task" to SUBAGENT_FIELDS,
    "Agent" to SUBAGENT_FIELDS,
)

/** The chips an agent call shows: `label to value`, per the tool's field map (web `getCodexAgentFieldRows`). */
internal fun codexAgentFieldRows(toolName: String, input: JsonElement?): List<Pair<String, String>> {
    val raw = toolPresentationName(toolName)
    // `Agent:Explore` / `Task:Plan` are the same call under a type suffix.
    val name = when {
        raw.startsWith("Agent:") -> "Agent"
        raw.startsWith("Task:") -> "Task"
        else -> raw
    }
    val order = AGENT_FIELDS[name] ?: return emptyList()
    val obj = input as? JsonObject ?: return emptyList()
    val targets = codexAgentTargets(obj)
    val agentValue = agentText(obj["agentId"]) ?: agentText(obj["agent_id"])
    val values = mapOf(
        AgentField.AGENT to agentValue,
        AgentField.STATUS to codexAgentActivity(obj),
        AgentField.WORK to codexAgentWork(obj),
        AgentField.TYPE to getInputStringAny(obj, listOf("agent_type", "subagent_type", "type")),
        AgentField.MODEL to getInputStringAny(obj, listOf("model")),
        AgentField.REASONING to getInputStringAny(obj, listOf("reasoning_effort", "reasoningEffort")),
        AgentField.FORK_CONTEXT to (obj["fork_context"] as? JsonPrimitive)
            ?.takeIf { !it.isString }?.booleanOrNull?.let { if (it) "true" else "false" },
        AgentField.TIMEOUT to agentNumber(obj["timeout_ms"])?.let { "$it ms" },
        AgentField.PATH_PREFIX to agentText(obj["path_prefix"]),
        AgentField.BACKGROUND to (obj["run_in_background"] as? JsonPrimitive)
            ?.takeIf { !it.isString }?.booleanOrNull?.let { if (it) "true" else "false" },
        // The same agent named as both id and target is one chip, not two.
        AgentField.TARGETS to targets
            .takeIf { it.isNotEmpty() && (agentValue == null || it != listOf(agentValue)) }
            ?.joinToString(", "),
    )
    val rows = mutableListOf<Pair<String, String>>()
    for (field in order) {
        val value = values[field] ?: continue
        val label = if (field == AgentField.TARGETS) {
            when {
                targets.size > 1 -> "Targets"
                // A resume names the agent it brings back, not a message target.
                name == "resume_agent" -> "Agent"
                else -> "Target"
            }
        } else {
            field.label
        }
        if ((label to value) in rows) continue
        rows += label to value
    }
    return rows
}

/** A tool result (or input) that is an object, or a string holding one (web `parseMaybeJsonObject`). */
internal fun codexAgentObject(value: JsonElement?): JsonObject? {
    if (value is JsonObject) return value
    val text = (value as? JsonPrimitive)?.takeIf { it.isString }?.content?.trim() ?: return null
    if (!text.startsWith("{") || !text.endsWith("}")) return null
    return runCatching { HapiJson.parseToJsonElement(text) as? JsonObject }.getOrNull()
}

/** Web `parseCodexSpawnAgentResult` + `summarizeCodexAgentResult('spawn_agent')`. */
private fun spawnAgentSummary(result: JsonElement?): String? {
    val obj = codexAgentObject(result) ?: return null
    val agentId = agentText(obj["agent_id"]) ?: agentText(obj["agentId"]) ?: agentText(obj["id"])
    val nickname = agentText(obj["nickname"]) ?: agentText(obj["name"])
    val taskName = agentText(obj["task_name"]) ?: agentText(obj["taskName"])
    if (agentId == null && nickname == null && taskName == null) return null
    val reference = taskName ?: agentId
    val label = if (nickname != null && reference != null) "$nickname ($reference)" else nickname ?: reference
    return label?.let { "Launched $it" } ?: "Agent launched"
}

/** Web `parseCodexWaitAgentResult` + its summary: the completed/non-completed split, and a timeout. */
private fun waitAgentSummary(result: JsonElement?): String? {
    val obj = codexAgentObject(result) ?: return null
    val states = (obj["status"] as? JsonObject)?.values?.map(::agentState).orEmpty()
    val timedOut = ((obj["timed_out"] as? JsonPrimitive)?.takeIf { !it.isString }?.booleanOrNull)
        ?: ((obj["timedOut"] as? JsonPrimitive)?.takeIf { !it.isString }?.booleanOrNull)
    val message = agentText(obj["message"])
    if (states.isEmpty() && timedOut == null && message == null) return null
    if (states.isEmpty()) {
        return when {
            timedOut == true -> "Timed out"
            message != null -> message
            else -> "No agent status yet"
        }
    }
    val completed = states.count { it == "completed" }
    val failed = states.count { it != "completed" }
    val parts = buildList {
        if (completed > 0) add("$completed completed")
        if (failed > 0) add("$failed non-completed")
        if (timedOut == true) add("timed out")
    }
    return if (parts.isEmpty()) "No agent status yet" else parts.joinToString(", ")
}

/** Web `parseCodexCloseAgentResult` + its summary: the state the agent was in when it was closed/interrupted. */
private fun closeAgentSummary(toolName: String, result: JsonElement?): String? {
    val obj = codexAgentObject(result) ?: return null
    val previous = when {
        obj.containsKey("previous_status") -> obj["previous_status"]
        obj.containsKey("previousStatus") -> obj["previousStatus"]
        else -> null
    }
    if (previous == null || previous is JsonNull) return null
    return (if (toolName == "interrupt_agent") "Interrupted" else "Closed") + " (${agentState(previous)})"
}

/** Web `parseCodexListAgentsResult` + its summary: how many are live, and how many run. */
private fun listAgentsSummary(result: JsonElement?): String? {
    val obj = codexAgentObject(result) ?: return null
    val agents = obj["agents"] as? JsonArray ?: return null
    val states = agents.mapNotNull { entry ->
        val agent = entry as? JsonObject ?: return@mapNotNull null
        val id = agentText(agent["agent_name"]) ?: agentText(agent["agentName"])
            ?: agentText(agent["agent_id"]) ?: agentText(agent["agentId"])
        if (id == null) null else agentState(agent["agent_status"] ?: agent["agentStatus"] ?: agent["status"])
    }
    if (states.isEmpty()) return "No live agents"
    val running = states.count { it == "running" }
    return if (running > 0) {
        "${states.size} live, $running running"
    } else {
        "${states.size} live agent" + if (states.size == 1) "" else "s"
    }
}

/** Web `summarizeCodexAgentResult`: one line per agent tool, null where the tool has no such line. */
internal fun codexAgentResultSummary(toolName: String, result: JsonElement?): String? {
    val name = toolPresentationName(toolName)
    return when (name) {
        "spawn_agent" -> spawnAgentSummary(result)
        "wait_agent" -> waitAgentSummary(result)
        "close_agent", "interrupt_agent" -> closeAgentSummary(name, result)
        "list_agents" -> listAgentsSummary(result)
        else -> null
    }
}

// ------------------------------------- one card per agent on the details page --

/**
 * One agent as a `wait_agent` / `list_agents` details page lists it (P6t D):
 * who it is, where it stands, and the last words the result carried of it.
 */
internal data class AgentStatusCard(val agentId: String, val state: String, val text: String?)

/** Web `extractStatusText`'s candidate keys: what a status object says of the agent. */
private val AGENT_STATUS_TEXT_KEYS =
    listOf("completed", "errored", "failed", "error", "message", "output", "text", "reason")

/**
 * Web `extractStatusText`: a plain string is words unless it is itself a state
 * word (then the state has already said it); an object is its first sentence
 * field, else its own JSON — and nothing when the object is only a state
 * spelled as a key (`{"completed":true}`), which the state chip already shows.
 */
private fun agentStatusText(value: JsonElement?): String? = when (value) {
    is JsonPrimitive -> if (value.isString && normalizeAgentState(value.content) == null) value.content else null
    is JsonObject -> AGENT_STATUS_TEXT_KEYS.firstNotNullOfOrNull { key -> agentText(value[key]) }
        ?: value.takeIf { obj -> AGENT_STATUS_STATES.none { it in obj.keys } }?.let(::prettyJson)
    else -> null
}

/**
 * The agents a result names, one card each: `wait_agent`'s `status` map (agent
 * id to its state) and `list_agents`' `agents` array (web
 * `parseCodexWaitAgentResult` / `parseCodexListAgentsResult`). Every other
 * agent tool — and a payload neither shape — has none, and the page keeps the
 * one-line outcome alone.
 */
internal fun codexAgentCards(toolName: String, result: JsonElement?): List<AgentStatusCard> {
    val obj = codexAgentObject(result) ?: return emptyList()
    return when (toolPresentationName(toolName)) {
        "wait_agent" -> (obj["status"] as? JsonObject).orEmpty().map { (agentId, value) ->
            AgentStatusCard(agentId, agentState(value), agentStatusText(value))
        }
        "list_agents" -> (obj["agents"] as? JsonArray).orEmpty().mapNotNull { entry ->
            val agent = entry as? JsonObject ?: return@mapNotNull null
            val id = agentText(agent["agent_name"]) ?: agentText(agent["agentName"])
                ?: agentText(agent["agent_id"]) ?: agentText(agent["agentId"])
                ?: return@mapNotNull null
            val status = agent["agent_status"] ?: agent["agentStatus"] ?: agent["status"]
            AgentStatusCard(id, agentState(status), agentStatusText(status))
        }
        else -> emptyList()
    }
}

/** The details page's per-agent cards: who, where it stands, and what it last said. */
@Composable
private fun AgentStatusCards(cards: List<AgentStatusCard>) {
    val tokens = MaterialTheme.hapiTokens
    Column(
        modifier = Modifier.padding(top = 6.dp).testTag("tool-agent-cards"),
        verticalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        cards.forEach { card ->
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .border(1.dp, tokens.border, RoundedCornerShape(12.dp))
                    .background(tokens.subtleBg, RoundedCornerShape(12.dp))
                    .padding(horizontal = 10.dp, vertical = 8.dp)
                    .testTag("tool-agent-card"),
                verticalArrangement = Arrangement.spacedBy(4.dp),
            ) {
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Text(
                        text = card.agentId,
                        style = HapiTypography.rowSubtitle.copy(fontFamily = HapiTypography.monoFamily),
                        color = tokens.fg,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                        modifier = Modifier.weight(1f).testTag("tool-agent-card-id"),
                    )
                    Text(
                        text = card.state,
                        style = MaterialTheme.typography.labelSmall,
                        color = MaterialTheme.hapi.hint,
                        modifier = Modifier.padding(start = 8.dp).testTag("tool-agent-card-state"),
                    )
                }
                card.text?.takeIf { it.isNotBlank() }?.let { text ->
                    // A long account of an agent's last turn is a document, paged
                    // rather than cut: the reader moves through it a page at a time.
                    val firstPageEnd = remember(text) { textPageEnd(text, budget = MessagePageBudget) }
                    if (firstPageEnd < text.length) {
                        PagedTextContent(text, MessagePageBudget, firstPageEnd = firstPageEnd) { page ->
                            Text(
                                text = page,
                                style = HapiTypography.rowSubtitle,
                                color = MaterialTheme.hapi.textSecondary,
                                modifier = Modifier.testTag("tool-agent-card-text"),
                            )
                        }
                    } else {
                        Text(
                            text = text,
                            style = HapiTypography.rowSubtitle,
                            color = MaterialTheme.hapi.textSecondary,
                            modifier = Modifier.testTag("tool-agent-card-text"),
                        )
                    }
                }
            }
        }
    }
}

/**
 * An agent call's details page (web `CodexAgentView`'s body, and — for the
 * SDK's own subagent call — P6t C): "Prompt" over the whole prompt, drawn as
 * the document it is — headings, lists, emphasis and fenced code, not a code
 * block — then the call's key fields as chips. A call with neither falls back
 * to its JSON.
 */
@Composable
private fun AgentToolInput(toolName: String, input: JsonElement?) {
    val prompt = remember(input) { codexAgentPrompt(input) }
    val rows = remember(toolName, input) { codexAgentFieldRows(toolName, input) }
    if (prompt == null && rows.isEmpty()) {
        GenericJsonInput(input)
        return
    }
    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
        if (prompt != null) {
            SectionLabel("Prompt")
            // The prompt is the subagent's brief: a Markdown document, read as
            // one (P6t C). Fenced code in it keeps its own block.
            Markdown(text = prompt)
        }
        if (rows.isNotEmpty()) {
            FlowRow(
                modifier = Modifier.testTag("tool-agent-fields"),
                horizontalArrangement = Arrangement.spacedBy(4.dp),
                verticalArrangement = Arrangement.spacedBy(4.dp),
            ) {
                rows.forEach { (label, value) -> AgentFieldChip(label, value) }
            }
        }
    }
}

/** Web `CodexAgentView`'s chip: `Label:` in the foreground, the value in mono, one line, truncated. */
@Composable
private fun AgentFieldChip(label: String, value: String) {
    val tokens = MaterialTheme.hapiTokens
    Row(
        modifier = Modifier
            .heightIn(min = 20.dp)
            .border(1.dp, tokens.border, CircleShape)
            .background(tokens.subtleBg, CircleShape)
            .padding(horizontal = 8.dp, vertical = 1.dp)
            .testTag("tool-agent-field"),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Text(
            text = "$label:",
            style = MaterialTheme.typography.labelSmall.copy(lineHeight = 20.sp),
            color = tokens.fg,
            maxLines = 1,
        )
        Text(
            text = value,
            style = MaterialTheme.typography.labelSmall.copy(fontFamily = HapiTypography.monoFamily, lineHeight = 20.sp),
            color = MaterialTheme.hapi.hint,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
            modifier = Modifier.padding(start = 4.dp).widthIn(max = 180.dp),
        )
    }
}

// ----------------------------------------------------------------- result --

/** How a tool result renders: parsed diff > run streams > read source > extracted text > pretty JSON. */
internal sealed interface ResultRendering {
    data class Diffs(val files: List<DiffFile>) : ResultRendering
    data class Terminal(val text: String) : ResultRendering
    /**
     * A command's two streams, each its own labelled block (web `_results.tsx`
     * `BashResultView` :529-539 and `CodexBashResultView` :574-581), under the
     * `exit N` / status pill those views put above them when the payload has one.
     */
    data class Streams(val stdout: String?, val stderr: String?, val badge: String?) : ResultRendering
    data class Json(val pretty: String) : ResultRendering
    /** Prose too large for the Markdown renderer, kept as source. */
    data class Code(val text: String, val language: String?) : ResultRendering
    /**
     * A file read (web `ReadResultView` :669-711): the content under a "File
     * content" label, the file's basename above it, and — for a numbered read —
     * the line the content starts on.
     */
    data class Read(val text: String, val language: String?, val path: String?, val startLine: Int?) : ResultRendering
    data class Prose(val text: String) : ResultRendering
    /**
     * Web `LineListResultView` (:616-660): a search's hits, a glob's files or a
     * directory's entries, one row per line — never a terminal box, which would
     * lend a file list a command's frame.
     */
    data class Lines(val lines: List<String>) : ResultRendering
}

/** The inspector's Result section: its label, then the generic rendering of the result. */
@Composable
private fun ToolResultSection(tool: ChatToolCall, basePath: String?) {
    ToolResultLabel(tool)
    ToolResultBody(tool, basePath)
}

@Composable
private fun ToolResultLabel(tool: ChatToolCall) {
    SectionLabel(
        stringResource(if (tool.state == "error") R.string.chat_result_error else R.string.chat_result),
    )
}

/** What the generic result view draws under the label (web `GenericResultView`): nothing-yet words, metadata, the rendering. */
@Composable
private fun ToolResultBody(tool: ChatToolCall, basePath: String?) {
    val result = tool.result?.takeUnless { it is JsonNull }
    if (result == null) {
        // Say so instead of ending the page on the input (iOS parity); 4px under the label, as the rest is.
        Text(
            stringResource(
                if (tool.state == "running" || tool.state == "pending") R.string.chat_result_waiting else R.string.chat_result_none,
            ),
            style = HapiTypography.rowSubtitle,
            color = MaterialTheme.hapi.textSecondary,
            modifier = Modifier.padding(top = 4.dp),
        )
        return
    }
    val isError = tool.state == "error"
    // The agent family reports one line of outcome (web `summarizeCodexAgentResult`
    // / `CodexAgentResultView`); its raw payload stays behind "Source". A failed
    // call keeps the error rendering below, which never hides the reason.
    val agentSummary = if (isError) null else {
        remember(tool.name, result) { codexAgentResultSummary(toolPresentationName(tool.name), result) }
    }
    if (agentSummary != null) {
        Text(
            text = agentSummary,
            style = HapiTypography.rowSubtitle,
            color = MaterialTheme.hapi.hint,
            modifier = Modifier.padding(top = 4.dp).testTag("tool-agent-result"),
        )
        // P6t D: the one line says how many; the cards say which — every agent
        // `wait_agent` / `list_agents` answered for, with its state and the last
        // words of it. A long text is paged, never cut.
        val cards = remember(tool.name, result) { codexAgentCards(toolPresentationName(tool.name), result) }
        if (cards.isNotEmpty()) AgentStatusCards(cards)
        return
    }
    val rendering by produceState<ResultRendering?>(null, tool) {
        val prepared = withContext(Dispatchers.Default) { resultRendering(tool) }
        withContext(Dispatchers.Main.immediate) { value = prepared }
    }

    Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
        val metadata = remember(result) { toolResultMetadata(result) }
        // The streams carry the web's own exit/status pill, and a read is
        // titled by its file: neither repeats the merged metadata line.
        val titled = rendering is ResultRendering.Streams || rendering is ResultRendering.Read
        if (!titled && metadata.isNotEmpty()) SectionLabel(metadata.joinToString(" · "))
        when (val rendering = rendering) {
            is ResultRendering.Diffs -> rendering.files.forEach { DiffView(file = it) }
            is ResultRendering.Streams -> StreamsContent(rendering)
            is ResultRendering.Terminal -> ToolTextContent(code = rendering.text, terminal = true, isError = isError)
            is ResultRendering.Json -> ToolTextContent(code = rendering.pretty, language = "json")
            is ResultRendering.Code -> ToolTextContent(code = rendering.text, language = rendering.language)
            is ResultRendering.Read -> ReadResultContent(rendering, basePath)
            is ResultRendering.Prose -> Markdown(text = rendering.text)
            is ResultRendering.Lines -> LineListContent(rendering.lines)
            null -> Unit
        }
    }
}

/**
 * A line list (web `LineListResultView`): one mono row per line, the rows 4px
 * apart, breaking anywhere a path does. No frame, no gutter, no wrapping
 * chrome — a list of hits is read as a list.
 */
@Composable
private fun LineListContent(lines: List<String>) {
    val tokens = MaterialTheme.hapiTokens
    Column(
        modifier = Modifier.testTag("tool-line-list"),
        verticalArrangement = Arrangement.spacedBy(4.dp),
    ) {
        lines.forEach { line ->
            Text(
                text = line,
                style = MaterialTheme.typography.bodySmall.copy(fontFamily = HapiTypography.monoFamily),
                color = tokens.fg,
                modifier = Modifier.fillMaxWidth().testTag("tool-line-list-row"),
            )
        }
    }
}

/**
 * A command's result the way the web draws it: one code block per stream,
 * under a "stdout"/"stderr" label, and the `exit N` / status pill when the
 * payload carries one. Each stream is keyed and pages on its own, so a long
 * stdout never pages its stderr along with it.
 */
@Composable
private fun StreamsContent(streams: ResultRendering.Streams) {
    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
        streams.badge?.let { ResultStatusPill(it) }
        streams.stdout?.takeIf { it.isNotEmpty() }?.let { stdout ->
            key("stdout") { ToolTextContent(code = stdout, language = "text", title = "stdout") }
        }
        streams.stderr?.takeIf { it.isNotEmpty() }?.let { stderr ->
            key("stderr") { ToolTextContent(code = stderr, language = "text", title = "stderr") }
        }
    }
}

/** Web `ResultMetaPill`: a rounded, bordered, mono pill above the blocks. */
@Composable
private fun ResultStatusPill(text: String) {
    val tokens = MaterialTheme.hapiTokens
    Row(
        modifier = Modifier
            .heightIn(min = 20.dp)
            .border(1.dp, tokens.border, CircleShape)
            .background(tokens.subtleBg, CircleShape)
            .padding(horizontal = 8.dp, vertical = 1.dp)
            .testTag("tool-result-pill"),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Text(
            text = text,
            style = MaterialTheme.typography.labelSmall.copy(fontFamily = HapiTypography.monoFamily, lineHeight = 20.sp),
            color = MaterialTheme.hapi.hint,
            maxLines = 1,
        )
    }
}

/**
 * A file read (web `ReadResultView`): the file's basename in mono above the
 * content, then the content as source under the "File content" label, its
 * gutter starting at the line the read did when the payload numbered it.
 */
@Composable
private fun ReadResultContent(read: ResultRendering.Read, basePath: String?) {
    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
        read.path?.let { path ->
            Text(
                text = basenamePath(displayPath(path, basePath)),
                style = HapiTypography.caption.copy(fontFamily = HapiTypography.monoFamily),
                color = MaterialTheme.hapi.hint,
                modifier = Modifier.testTag("tool-read-path"),
            )
        }
        ToolTextContent(
            code = read.text,
            language = read.language,
            title = stringResource(R.string.tool_file_content),
            startLine = read.startLine,
        )
    }
}

internal fun resultRendering(tool: ChatToolCall): ResultRendering? {
    val result = tool.result ?: return null
    if (result is JsonNull) return null
    // P6s, web `_results.tsx`: a search/glob/directory listing is a list of
    // lines, and Codex's own reasoning is prose — both are read before the
    // terminal style can claim them (a listing wrapped in `stdout` would
    // otherwise draw a command's box around a list of paths).
    val name = toolPresentationName(tool.name)
    if (isLineListTool(name) || isReasoningResultTool(name)) {
        val text = extractResultText(result)
        if (text != null) {
            if (isLineListTool(name)) {
                // A listing of nothing is no rows at all — never a terminal box
                // around a blank stdout, and never a paragraph of whitespace.
                if (looksLikeMarkdownList(text)) return ResultRendering.Prose(text)
                return lineListLines(text).takeIf { it.isNotEmpty() }?.let(ResultRendering::Lines)
            }
            if (text.isNotBlank()) return ResultRendering.Prose(text)
        }
    }
    val style = toolResultStyle(tool)
    if (style == ToolResultStyle.Terminal) {
        // A command result's own streams beat the merged paragraph: the two
        // blocks stay apart, and an empty pair still shows its exit/status.
        val streams = extractStdoutStderr(result)
        if (streams != null) {
            val badge = streamBadge(result)
            if (!streams.stdout.isNullOrEmpty() || !streams.stderr.isNullOrEmpty()) {
                return ResultRendering.Streams(streams.stdout, streams.stderr, badge)
            }
            // Web: no blocks at all → the pill alone ("Done" / "(no output)").
            if (badge != null) return ResultRendering.Streams(null, null, badge)
        }
    }
    if (style is ToolResultStyle.Code) return readResultRendering(tool, result, style)
    val text = extractResultText(result)
    if (text != null) {
        if (text.isBlank()) return null
        return when (style) {
            // Unreachable: a read took the branch above. Kept for the sealed table.
            is ToolResultStyle.Code -> ResultRendering.Code(text, style.language)
            ToolResultStyle.Markdown -> if (fitsToolPage(text)) ResultRendering.Prose(text)
                else ResultRendering.Code(text, "markdown")
            ToolResultStyle.Terminal -> {
                if (tool.state != "error" && fitsToolPage(text)) {
                    tryParseDiff(text)?.let { return ResultRendering.Diffs(it) }
                }
                ResultRendering.Terminal(text)
            }
        }
    }
    return ResultRendering.Json(prettyJson(result))
}

/**
 * Web `ReadResultView`: `result.file.content` when the payload carries it,
 * else the text — unwrapped from opencode's envelope, stripped of agy's
 * line-number prefixes, and sniffed for a language when the path has no
 * extension that names one.
 */
private fun readResultRendering(
    tool: ChatToolCall,
    result: JsonElement,
    style: ToolResultStyle.Code,
): ResultRendering? {
    val file = extractReadFileContent(result)
    val raw = file?.content ?: extractResultText(result) ?: return null
    val unwrapped = unwrapOpencodeReadOutput(raw)
    val numbered = style.numbered || unwrapped.isOpencodeRead
    val parsed = if (numbered) parseNumberedFileLines(unwrapped.body) else null
    val body = parsed?.body ?: unwrapped.body
    if (body.isBlank()) return null
    val path = file?.filePath ?: unwrapped.path ?: style.path
    return ResultRendering.Read(
        text = body,
        language = inferCodeLanguage(path, body) ?: "text",
        path = path,
        startLine = parsed?.startLine,
    )
}

// ---------------------------------------------------------------- helpers --

internal fun codexPatchDiff(text: String, path: String): DiffFile? = UnifiedDiffParser.parse(text)
    .singleOrNull()?.takeIf { it.hunks.isNotEmpty() }?.copy(oldPath = path, newPath = path)

private val DIFF_MARKER = Regex("(^|\n)@@ -\\d")
private val DIFF_HEADER = Regex("(^|\n)(diff --git |--- )")

/** Parse [text] as a unified diff when it plausibly is one. */
internal fun tryParseDiff(text: String): List<DiffFile>? {
    if (!DIFF_MARKER.containsMatchIn(text) || !DIFF_HEADER.containsMatchIn(text)) return null
    val files = UnifiedDiffParser.parse(text)
    return files.takeIf { parsed -> parsed.isNotEmpty() && parsed.any { it.hunks.isNotEmpty() || it.isBinary } }
}

private val prettyJsonFormat = Json(from = HapiJson) { prettyPrint = true }

internal fun prettyJson(element: JsonElement): String =
    prettyJsonFormat.encodeToString(JsonElement.serializer(), element)

private val EXTENSION_LANGUAGES = mapOf(
    "kt" to "kotlin", "kts" to "kotlin", "java" to "java", "ts" to "typescript",
    "tsx" to "typescript", "js" to "javascript", "jsx" to "javascript", "py" to "python",
    "rb" to "ruby", "go" to "go", "rs" to "rust", "swift" to "swift", "c" to "c",
    "h" to "c", "cpp" to "cpp", "cc" to "cpp", "cs" to "csharp", "sh" to "shell",
    "bash" to "shell", "json" to "json", "yml" to "yaml", "yaml" to "yaml",
    "cjs" to "javascript", "mjs" to "javascript", "mts" to "typescript", "cts" to "typescript",
    "toml" to "toml", "zsh" to "shell", "diff" to "diff", "patch" to "diff",
    "xml" to "xml", "html" to "html", "css" to "css", "md" to "markdown", "sql" to "sql",
)

internal fun languageForPath(path: String?): String? {
    val name = path?.replace('\\', '/')?.substringAfterLast('/')?.lowercase() ?: return null
    if (name == "dockerfile") return "dockerfile"
    if (name == "makefile") return "makefile"
    if (name.startsWith('.') && name.count { it == '.' } == 1) return null
    return EXTENSION_LANGUAGES[name.substringAfterLast('.', missingDelimiterValue = "")]
}

private val TYPESCRIPT_LINE = Regex(
    "(?m)^\\s*(import|export)\\s.+from\\s+['\"][^'\"]+['\"]|^\\s*(const|let|var|function|class|interface|type)\\s+\\w+",
)
private val PYTHON_LINE = Regex("(?m)^\\s*def\\s+\\w+\\(|^\\s*class\\s+\\w+\\(|^\\s*from\\s+\\w+\\s+import\\s+")

/** Web `looksLikeHtml` (`_results.tsx`:151-154). */
private fun looksLikeHtml(text: String): Boolean {
    val trimmed = text.trimStart()
    return trimmed.startsWith("<!DOCTYPE") || trimmed.startsWith("<html") ||
        trimmed.startsWith("<div") || trimmed.startsWith("<span")
}

/** Web `looksLikeJson`: a document that opens and closes as one JSON value. */
private fun looksLikeJson(text: String): Boolean {
    val trimmed = text.trim()
    return (trimmed.startsWith("{") && trimmed.endsWith("}")) ||
        (trimmed.startsWith("[") && trimmed.endsWith("]"))
}

/**
 * Web `looksLikeCodeContent` (`_results.tsx`:238-247): what the *content*
 * says it is, for a file whose name names no language (.txt, .log, no
 * extension at all — agy's step output, an opencode read of a script).
 */
internal fun sniffCodeLanguage(text: String): String? {
    if (looksLikeJson(text)) return "json"
    if (looksLikeHtml(text)) return "html"
    val head = text.trimStart()
    if (head.startsWith("diff --git") || head.startsWith("@@ ")) return "diff"
    if (head.startsWith("#!/bin/bash") || head.startsWith("#!/usr/bin/env bash") || head.startsWith("#!/bin/sh")) return "shellscript"
    if (TYPESCRIPT_LINE.containsMatchIn(text)) return "typescript"
    if (PYTHON_LINE.containsMatchIn(text)) return "python"
    return null
}

/**
 * Web `inferCodeLanguage` (`_results.tsx`:249-251): the extension's language,
 * else the content's own shape. Callers fall back to plain `text`.
 */
internal fun inferCodeLanguage(path: String?, text: String): String? =
    languageForPath(path) ?: sniffCodeLanguage(text)

private fun JsonPrimitive.contentOrNullIfNotString(): String? = if (isString) content else null

/**
 * The checklist a to-do or plan tool carries, as the web's `ChecklistList`
 * draws it: one 14/20 line per item, 4px apart — "☑ what is done" in green
 * with a strike through it, "◉ what is in progress" in the link colour,
 * "☐ what is left" in the hint colour. (The web sets those characters; here
 * they are shapes of the same width in the line's box.)
 */
@Composable
internal fun ChecklistList(items: List<ChecklistItem>, modifier: Modifier = Modifier) {
    Column(modifier, verticalArrangement = Arrangement.spacedBy(4.dp)) {
        items.forEach { item -> ChecklistLine(item.state, item.text.ifBlank { "(empty)" }, Modifier.fillMaxWidth()) }
    }
}

/** Checklist row state + text for TodoWrite `todos` / update_plan `plan` / todo_write (DSH) `todos` items. */
internal data class ChecklistItem(val state: ChecklistState, val text: String)

internal enum class ChecklistState { DONE, IN_PROGRESS, PENDING }

/** Web `parseChecklistEntries`: an item is an object with its text (`content` or `step`); "completed" and "in_progress" are the only states it knows. */
internal fun checklistItems(input: JsonElement?): List<ChecklistItem> {
    return checklistItems(input, "todos") ?: checklistItems(input, "plan").orEmpty()
}

private fun checklistItems(input: JsonElement?, key: String): List<ChecklistItem>? {
    val obj = input as? JsonObject ?: return null
    val array = obj[key] as? JsonArray ?: return null
    return array.mapNotNull { entry ->
        val item = entry as? JsonObject ?: return@mapNotNull null
        val content = (item["content"] as? JsonPrimitive)?.contentOrNullIfNotString()
            ?: (item["step"] as? JsonPrimitive)?.contentOrNullIfNotString()
            ?: return@mapNotNull null
        val status = (item["status"] as? JsonPrimitive)?.contentOrNullIfNotString()
        val state = when (status) {
            "completed" -> ChecklistState.DONE
            "in_progress" -> ChecklistState.IN_PROGRESS
            else -> ChecklistState.PENDING
        }
        ChecklistItem(state, content)
    }
}

@Composable
private fun SectionLabel(text: String) {
    Text(
        text = text,
        style = HapiTypography.caption.copy(fontWeight = FontWeight.Medium),
        color = MaterialTheme.hapi.textSecondary,
        modifier = Modifier.padding(top = 4.dp),
    )
}

// ------------------------------------------------ dedicated views (DSH, goal) --
// Ports of `web/src/components/ToolCard/views/{WorkflowView,RunCodeView,
// PluginManagerView,GoalView}.tsx` over the parsers in
// `app.hapi.protocol.chat` (`WorkflowParse.kt`, `ToolViewParsers.kt`).
// The views' own words are the web's hardcoded English there ("Return value",
// "Next step", "N agents"), as the checklist's are.

/** The tools with a dedicated view, as the web's `toolViewRegistry` and goal routing name them. */
internal enum class ToolViewKind { WORKFLOW, RUN_CODE, PLUGIN_MANAGER, GOAL }

/**
 * Web `getToolViewComponent(toolName, tool)`: which dedicated view a tool
 * has. The goal tools have one only while there is a preview to show
 * (`canShowGoalPreview`: never for a call in error, a result it can read
 * once completed, else a request in the input).
 */
internal fun toolViewKind(tool: ChatToolCall): ToolViewKind? {
    val name = toolPresentationName(tool.name)
    return when {
        name == "workflow" -> ToolViewKind.WORKFLOW
        name == "run_code" -> ToolViewKind.RUN_CODE
        name == "plugin_manager" -> ToolViewKind.PLUGIN_MANAGER
        isGoalToolName(name) && canShowGoalPreview(tool.state, tool.input, tool.result) -> ToolViewKind.GOAL
        else -> null
    }
}

/**
 * True when that view would draw something: the web views return null for an
 * input and a result they cannot both read, and an inline card then has no
 * body at all.
 */
internal fun hasToolViewContent(tool: ChatToolCall): Boolean = when (toolViewKind(tool)) {
    ToolViewKind.WORKFLOW -> parseWorkflowInput(tool.input) != null || parseWorkflowResult(tool.result) != null
    ToolViewKind.RUN_CODE ->
        getInputString(tool.input, "code")?.trim()?.isNotEmpty() == true || parseRunCodeResult(tool.result) != null
    ToolViewKind.PLUGIN_MANAGER ->
        getInputStringAny(tool.input, listOf("action")) != null ||
            getInputStringAny(tool.input, listOf("target")) != null ||
            parsePluginManagerResult(tool.result) != null
    ToolViewKind.GOAL -> true
    null -> false
}

/**
 * Where the dedicated view goes (web `ToolCard.tsx`): the inline card's body
 * is the view alone, with the outcome folded in; the inspector ([dialog])
 * shows it under "Input" — phase details, the script, the goal's raw result
 * — and the outcome again under "Result".
 */
@Composable
private fun ToolViewBody(tool: ChatToolCall, view: ToolViewKind, dialog: Boolean, basePath: String?) {
    // Compose test effects can resume on a worker. Keep the parsing off-main,
    // but publish every resulting state change on Android's main thread.
    val parsed by produceState<ToolViewModel?>(null, tool, view) {
        val prepared = withContext(Dispatchers.Default) { parseToolViewModel(tool, view) }
        withContext(Dispatchers.Main.immediate) { value = prepared }
    }
    when (val model = parsed) {
        null -> Unit
        is ToolViewModel.Workflow -> {
            if (dialog) SectionLabel(stringResource(R.string.settings_usage_input))
            WorkflowView(model, running = tool.state == "running" || tool.state == "pending", showDetail = dialog, showScript = dialog)
            if (dialog) ToolViewResultSection(tool, view, basePath)
        }
        is ToolViewModel.RunCode -> {
            if (dialog) SectionLabel(stringResource(R.string.settings_usage_input))
            RunCodeView(model, dialog = dialog)
            if (dialog) ToolViewResultSection(tool, view, basePath)
        }
        is ToolViewModel.PluginManager -> {
            if (dialog) SectionLabel(stringResource(R.string.settings_usage_input))
            PluginManagerView(model, dialog = dialog)
            if (dialog) ToolViewResultSection(tool, view, basePath)
        }
        is ToolViewModel.Goal -> {
            if (dialog) SectionLabel(stringResource(R.string.settings_usage_input))
            // The dialog surface carries the metadata and the raw answer (web `renderMetadata`).
            GoalView(model, dialog = dialog, rawResult = tool.result?.takeUnless { it is JsonNull })
            if (dialog) ToolViewResultSection(tool, view, basePath)
        }
    }
}

/** The inspector's Result section for a view's tool (web `toolResultViewRegistry` / `GoalResultView`). */
@Composable
private fun ToolViewResultSection(tool: ChatToolCall, view: ToolViewKind, basePath: String?) {
    Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
        ToolResultLabel(tool)
        when (view) {
            // Web `WorkflowResultView`: the outcome summary, else the generic rendering.
            ToolViewKind.WORKFLOW -> {
                val outcome = tool.result?.takeUnless { it is JsonNull }?.let(::parseWorkflowResult)
                if (outcome != null) WorkflowOutcomeView(outcome) else ToolResultBody(tool, basePath)
            }
            // Web `GoalResultView`: the goal view (dialog surface) of a completed call it can read, else the generic one.
            ToolViewKind.GOAL -> {
                val result = if (tool.state == "completed") parseGoalToolResult(tool.result) else null
                if (result != null) GoalSummary(result, dialog = true, rawResult = tool.result) else ToolResultBody(tool, basePath)
            }
            // run_code and plugin_manager have no result view of their own there.
            ToolViewKind.RUN_CODE, ToolViewKind.PLUGIN_MANAGER -> ToolResultBody(tool, basePath)
        }
    }
}

private sealed interface ToolViewModel {
    data class Workflow(val plan: WorkflowPlan?, val outcome: WorkflowOutcome?, val script: String?) : ToolViewModel
    data class RunCode(val code: String?, val outcome: RunCodeOutcome?) : ToolViewModel
    data class PluginManager(
        val action: String?,
        val target: String?,
        val registry: String?,
        val enabled: Boolean?,
        val outcome: PluginManagerOutcome?,
    ) : ToolViewModel
    data class Goal(val result: GoalResult?, val request: PendingGoalRequest?) : ToolViewModel
}

private fun parseToolViewModel(tool: ChatToolCall, view: ToolViewKind): ToolViewModel? {
    val input = tool.input
    val result = tool.result?.takeUnless { it is JsonNull }
    return when (view) {
        ToolViewKind.WORKFLOW -> {
            val plan = parseWorkflowInput(input)
            val outcome = if (result != null) parseWorkflowResult(result) else null
            if (plan == null && outcome == null) {
                null
            } else {
                ToolViewModel.Workflow(plan, outcome, script = getInputString(input, "script"))
            }
        }
        ToolViewKind.RUN_CODE -> {
            val code = getInputString(input, "code")?.trim()?.takeIf { it.isNotEmpty() }
            val outcome = parseRunCodeResult(result)
            if (code == null && outcome == null) null else ToolViewModel.RunCode(code, outcome)
        }
        ToolViewKind.PLUGIN_MANAGER -> {
            val outcome = parsePluginManagerResult(result)
            val action = getInputStringAny(input, listOf("action"))
            val target = getInputStringAny(input, listOf("target"))
            if (action == null && target == null && outcome == null) {
                null
            } else {
                val enabledFlag = (input as? JsonObject)?.get("enabled")?.let { element ->
                    (element as? JsonPrimitive)?.takeIf { !it.isString }?.booleanOrNull
                }
                ToolViewModel.PluginManager(
                    action = action,
                    target = target,
                    registry = getInputStringAny(input, listOf("registry")),
                    enabled = enabledFlag,
                    outcome = outcome,
                )
            }
        }
        ToolViewKind.GOAL -> ToolViewModel.Goal(
            result = if (tool.state == "completed") parseGoalToolResult(result) else null,
            request = getPendingGoalRequest(input),
        )
    }
}

/** Web `Chip`: a mono 11/20 pill on the subtle ground with a hairline, one line, truncated. */
@Composable
private fun ToolChip(text: String, modifier: Modifier = Modifier) {
    val tokens = MaterialTheme.hapiTokens
    Text(
        text = text,
        style = MaterialTheme.typography.labelSmall.copy(fontFamily = HapiTypography.monoFamily, lineHeight = 20.sp),
        color = MaterialTheme.hapi.hint,
        maxLines = 1,
        overflow = TextOverflow.Ellipsis,
        modifier = modifier
            .heightIn(min = 20.dp)
            .border(1.dp, tokens.border, CircleShape)
            .background(tokens.subtleBg, CircleShape)
            .padding(horizontal = 8.dp, vertical = 1.dp),
    )
}

/** Web `rounded-full px-2 py-0.5 text-[11px] font-medium` over a tone's tenth, its word in the tone. */
@Composable
private fun ToneBadge(text: String, tone: Color, modifier: Modifier = Modifier) {
    Text(
        text = text,
        style = MaterialTheme.typography.labelSmall.copy(fontWeight = FontWeight.Medium, lineHeight = 16.sp),
        color = tone,
        modifier = modifier
            .background(tone.copy(alpha = 0.10f), CircleShape)
            .padding(horizontal = 8.dp, vertical = 2.dp),
    )
}

/** One checklist line (web `checklistTone` + `checklistIcon`): "☑ done" struck in green, "◉ in progress" in the link colour, "☐ left" in the hint colour. */
@Composable
private fun ChecklistLine(state: ChecklistState, text: String, modifier: Modifier = Modifier) {
    val tone = when (state) {
        ChecklistState.DONE -> HapiPalette.emerald600
        ChecklistState.IN_PROGRESS -> MaterialTheme.hapi.link
        ChecklistState.PENDING -> MaterialTheme.hapi.hint
    }
    val style = MaterialTheme.typography.bodyMedium.copy(
        color = tone,
        textDecoration = if (state == ChecklistState.DONE) TextDecoration.LineThrough else null,
    )
    // web: the character, a space, the text — an em box and 4px.
    Row(modifier, verticalAlignment = Alignment.CenterVertically) {
        Icon(
            imageVector = when (state) {
                ChecklistState.DONE -> HapiSquareCheckGlyph
                ChecklistState.IN_PROGRESS -> HapiCircleDotGlyph
                ChecklistState.PENDING -> HapiSquareGlyph
            },
            contentDescription = null,
            modifier = Modifier.padding(end = 5.dp).size(13.dp),
            tint = tone,
        )
        Text(text = text, style = style)
    }
}

/** Web `<details><summary>`: a summary line that unfolds what is under it; closed at first, as there, and remembered for the tool. */
@Composable
private fun DetailsBlock(key: Any, summary: String, tag: String, content: @Composable () -> Unit) {
    var open by rememberSaveable(key, summary) { mutableStateOf(false) }
    TextButton(
        onClick = { open = !open },
        contentPadding = PaddingValues(start = 0.dp, end = 12.dp),
        colors = ButtonDefaults.textButtonColors(contentColor = MaterialTheme.hapi.textSecondary),
        modifier = Modifier.testTag(tag),
    ) {
        Icon(
            imageVector = if (open) HapiIcons.ChevronDown else HapiIcons.ToolDetails,
            contentDescription = null,
            modifier = Modifier.size(16.dp),
        )
        Text(summary, style = HapiTypography.caption, modifier = Modifier.padding(start = 4.dp))
    }
    if (open) content()
}

/** The dialog's `CodeBlock` is the comfortable, unpaged one; the inline card's is the compact one that folds long content. */
@Composable
private fun ViewCodeBlock(code: String, language: String?, title: String? = null, dialog: Boolean) {
    if (dialog) {
        CodeBlock(code = code, language = language, title = title, compact = false)
    } else {
        CodeBlock(code = code, language = language, title = title, compact = true, collapseLongContent = true)
    }
}

private fun checklistState(status: ChecklistStatus): ChecklistState = when (status) {
    ChecklistStatus.COMPLETED -> ChecklistState.DONE
    ChecklistStatus.IN_PROGRESS -> ChecklistState.IN_PROGRESS
    ChecklistStatus.PENDING -> ChecklistState.PENDING
}

// ---------------------------------------------------------------- workflow --

@Composable
private fun WorkflowView(model: ToolViewModel.Workflow, running: Boolean, showDetail: Boolean, showScript: Boolean) {
    val plan = model.plan
    val outcome = model.outcome
    Column(
        Modifier.testTag("tool-workflow-view"),
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        // Web `WorkflowHeader`: the plan's name, else the outcome's; then the description.
        val name = plan?.name ?: (outcome as? WorkflowOutcome.Background)?.name ?: (outcome as? WorkflowOutcome.Completed)?.name
        val description = plan?.description
        if (name != null || description != null) {
            Column {
                // `break-words font-mono text-[13px] font-medium text-[var(--app-fg)]`
                name?.let {
                    Text(
                        text = it,
                        style = MaterialTheme.typography.bodyMedium.copy(fontFamily = HapiTypography.monoFamily, fontWeight = FontWeight.Medium, fontSize = 13.sp, lineHeight = 20.sp),
                        modifier = Modifier.testTag("tool-workflow-name"),
                    )
                }
                description?.let {
                    Text(
                        text = it,
                        style = MaterialTheme.typography.labelMedium,
                        color = MaterialTheme.hapi.hint,
                        modifier = Modifier.padding(top = 2.dp).testTag("tool-workflow-description"),
                    )
                }
            }
        }
        if (plan != null && (plan.phases.isNotEmpty() || plan.strayAgents.isNotEmpty())) {
            Column(Modifier.testTag("tool-workflow-phases"), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                plan.phases.forEachIndexed { index, phase ->
                    Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                        ChecklistLine(
                            state = checklistState(workflowPhaseStatus(index, running, outcome)),
                            text = phase.title,
                            modifier = Modifier.testTag("tool-workflow-phase"),
                        )
                        // `pl-5 break-words text-xs text-[var(--app-hint)]`, the inspector only.
                        if (showDetail) phase.detail?.let { detail ->
                            Text(
                                text = detail,
                                style = MaterialTheme.typography.labelMedium,
                                color = MaterialTheme.hapi.hint,
                                modifier = Modifier.padding(start = 20.dp),
                            )
                        }
                        AgentChips(phase.agents)
                    }
                }
                AgentChips(plan.strayAgents)
            }
        }
        // Only the inline card folds the outcome in; the dialog's Result section has it.
        if (outcome != null && !showDetail) WorkflowOutcomeView(outcome)
        if (plan?.truncated == true) {
            Text(text = "(script truncated)", style = MaterialTheme.typography.labelMedium, color = MaterialTheme.hapi.hint)
        }
        // The inspector alone has the script, behind its fold (web `ScriptSection`).
        if (showScript && model.script != null) {
            DetailsBlock(key = "workflow-script:${model.script.hashCode()}", summary = "Script", tag = "tool-workflow-script") {
                ViewCodeBlock(code = model.script, language = "javascript", dialog = true)
            }
        }
    }
}

@Composable
private fun AgentChips(labels: List<String>) {
    if (labels.isEmpty()) return
    // `flex flex-wrap gap-1 pl-4`
    FlowRow(
        modifier = Modifier.padding(start = 16.dp).testTag("tool-workflow-agents"),
        horizontalArrangement = Arrangement.spacedBy(4.dp),
        verticalArrangement = Arrangement.spacedBy(4.dp),
    ) {
        labels.forEach { label -> ToolChip(label) }
    }
}

/** Result summary (web `WorkflowOutcomeView`): the agent count over the return value, the background job chip, or the failure. */
@Composable
private fun WorkflowOutcomeView(outcome: WorkflowOutcome) {
    when (outcome) {
        is WorkflowOutcome.Completed -> Column(
            Modifier.testTag("tool-workflow-result-completed"),
            verticalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            FlowRow {
                ToneBadge("${outcome.agents} " + if (outcome.agents == 1) "agent" else "agents", tone = HapiPalette.emerald700)
            }
            // Web `ReturnValueSection`: behind a "Return value" fold.
            outcome.returnValue?.let { value ->
                DetailsBlock(key = "workflow-return:$value", summary = "Return value", tag = "tool-workflow-return-value") {
                    ViewCodeBlock(code = value, language = "json", dialog = false)
                }
            }
        }
        is WorkflowOutcome.Background -> Column(Modifier.testTag("tool-workflow-result-background")) {
            ToolChip(outcome.jobId)
        }
        is WorkflowOutcome.Error -> Text(
            text = outcome.message,
            style = MaterialTheme.typography.bodyMedium,
            color = HapiPalette.red600,
            modifier = Modifier.testTag("tool-workflow-result-error"),
        )
    }
}

// ---------------------------------------------------------------- run_code --

/** Web `RunCodeView`: the program behind a "Program" fold, and — inline only — logs and result. */
@Composable
private fun RunCodeView(model: ToolViewModel.RunCode, dialog: Boolean) {
    Column(Modifier.testTag("tool-run-code-view"), verticalArrangement = Arrangement.spacedBy(8.dp)) {
        // Web: `<details data-run-code-program>`, closed at first.
        model.code?.let { code ->
            DetailsBlock(key = "run-code:$code", summary = "Program", tag = "tool-run-code-program") {
                ViewCodeBlock(code = code, language = "typescript", dialog = dialog)
            }
        }
        // Only the inline card folds the outcome in; the dialog's Result section has it.
        if (model.outcome != null && !dialog) RunCodeOutcome(model.outcome, dialog = dialog)
    }
}

@Composable
private fun RunCodeOutcome(outcome: RunCodeOutcome, dialog: Boolean) {
    Column(Modifier.testTag("tool-run-code-outcome"), verticalArrangement = Arrangement.spacedBy(8.dp)) {
        if (outcome.logs.isNotEmpty()) ViewCodeBlock(code = outcome.logs.joinToString("\n"), language = "text", title = "Logs", dialog = dialog)
        outcome.resultText?.let { ViewCodeBlock(code = it, language = "json", title = "Result", dialog = dialog) }
    }
}

// ---------------------------------------------------------- plugin_manager --

/** Web `PluginManagerView`: the action's chips, and — inline only — what came of it. */
@Composable
private fun PluginManagerView(model: ToolViewModel.PluginManager, dialog: Boolean) {
    Column(Modifier.testTag("tool-plugin-manager-view"), verticalArrangement = Arrangement.spacedBy(8.dp)) {
        if (model.action != null || model.target != null || model.registry != null || model.enabled != null) {
            FlowRow(
                modifier = Modifier.testTag("tool-plugin-manager-input"),
                horizontalArrangement = Arrangement.spacedBy(4.dp),
                verticalArrangement = Arrangement.spacedBy(4.dp),
            ) {
                model.action?.let { ToolChip(it, Modifier.testTag("tool-plugin-action")) }
                model.target?.let { ToolChip(it) }
                model.enabled?.let { ToolChip(if (it) "enabled" else "disabled") }
                model.registry?.let { ToolChip(it) }
            }
        }
        if (model.outcome != null && !dialog) PluginManagerOutcomeView(model.outcome)
    }
}

@Composable
private fun PluginManagerOutcomeView(outcome: PluginManagerOutcome) {
    when (outcome) {
        is PluginManagerOutcome.Listed -> FlowRow(
            Modifier.testTag("tool-plugin-result-listed"),
            horizontalArrangement = Arrangement.spacedBy(8.dp),
            verticalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            ToneBadge(if (outcome.total == 1) "1 entry" else "${outcome.total} entries", tone = HapiPalette.emerald700)
            outcome.nextOffset?.let { ToolChip("next: $it") }
        }
        is PluginManagerOutcome.Exemptions -> FlowRow(
            Modifier.testTag("tool-plugin-result-exemptions"),
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            outcome.runtimeVersion?.let { ToolChip(it) }
        }
        is PluginManagerOutcome.Changed -> Column(
            Modifier.testTag("tool-plugin-result-changed"),
            verticalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            ApplicationBadge(outcome.application, outcome.detail)
            outcome.nextStep?.let { NextStepLine(it) }
        }
        is PluginManagerOutcome.Text -> Text(
            text = outcome.message,
            style = MaterialTheme.typography.bodyMedium,
            modifier = Modifier.testTag("tool-plugin-result-text"),
        )
    }
}

/** Web `applicationTone`: applied green, restart-required amber, failed red, cancelled quiet, anything else plain. */
@Composable
private fun ApplicationBadge(application: String, detail: String?) {
    val dark = MaterialTheme.hapiTokens.isDark
    val tone: Color? = when (application) {
        "applied" -> if (dark) HapiPalette.emerald300 else HapiPalette.emerald700
        "restart-required" -> if (dark) HapiPalette.amber300 else HapiPalette.amber700
        "failed" -> if (dark) HapiPalette.red300 else HapiPalette.red700
        else -> null
    }
    val text = application + (detail?.let { " — $it" } ?: "")
    if (tone != null) {
        ToneBadge(text, tone, Modifier.testTag("tool-plugin-application"))
    } else {
        val quiet = if (application == "cancelled") MaterialTheme.hapi.hint else MaterialTheme.hapiTokens.fg
        Text(
            text = text,
            style = MaterialTheme.typography.labelSmall.copy(fontWeight = FontWeight.Medium, lineHeight = 16.sp),
            color = quiet,
            modifier = Modifier
                .background(MaterialTheme.hapiTokens.subtleBg, CircleShape)
                .padding(horizontal = 8.dp, vertical = 2.dp)
                .testTag("tool-plugin-application"),
        )
    }
}

/** Web `NextStepLine`: `rounded-xl bg-[var(--app-subtle-bg)] px-3 py-2 text-xs`, "Next step" over the hint. */
@Composable
private fun NextStepLine(nextStep: String) {
    Column(
        Modifier
            .background(MaterialTheme.hapiTokens.subtleBg, RoundedCornerShape(12.dp))
            .padding(horizontal = 12.dp, vertical = 8.dp)
            .testTag("tool-plugin-next-step"),
    ) {
        // `text-[11px] font-medium uppercase tracking-wide text-[var(--app-hint)]`
        Text(
            text = "Next step".uppercase(),
            style = MaterialTheme.typography.labelSmall.copy(fontWeight = FontWeight.Medium, letterSpacing = 0.5.sp),
            color = MaterialTheme.hapi.hint,
        )
        Text(text = nextStep, style = MaterialTheme.typography.labelMedium, modifier = Modifier.padding(top = 4.dp))
    }
}

// -------------------------------------------------------------------- goal --

/** The tones of `STATUS_TONES`, and the localized status word for a status that has one. */
@Composable
private fun goalStatusTone(status: String): Color? {
    val dark = MaterialTheme.hapiTokens.isDark
    return when (status) {
        "active" -> if (dark) HapiPalette.blue300 else HapiPalette.blue700
        "paused", "budgetLimited", "usageLimited" -> if (dark) HapiPalette.amber300 else HapiPalette.amber700
        "blocked" -> if (dark) HapiPalette.red300 else HapiPalette.red700
        "complete" -> if (dark) HapiPalette.emerald300 else HapiPalette.emerald700
        else -> null
    }
}

@Composable
private fun goalStatusWord(status: String): String = when (status) {
    "active" -> stringResource(R.string.session_status_goal_active)
    "paused" -> stringResource(R.string.session_status_goal_paused)
    "budgetLimited" -> stringResource(R.string.session_status_goal_budget_limited_camel)
    "usageLimited" -> stringResource(R.string.session_status_goal_usage_limited_camel)
    "blocked" -> stringResource(R.string.session_status_goal_blocked)
    "complete" -> stringResource(R.string.session_status_goal_complete)
    else -> status
}

/** Web `formatGoalDate`: the locale's date-and-time of a second timestamp; nothing for none. */
@Composable
private fun goalDate(seconds: Long?): String? {
    val locale = LocalConfiguration.current.locales[0] ?: Locale.getDefault()
    return remember(seconds, locale) {
        seconds?.takeIf { it > 0 }?.let { DateFormat.getDateTimeInstance(DateFormat.DEFAULT, DateFormat.DEFAULT, locale).format(Date(it * 1000)) }
    }
}

private fun goalNumber(value: Long, locale: Locale): String = NumberFormat.getIntegerInstance(locale).format(value)

/** `t('tool.goal.tokens', { value })` with the web's value: "used / budget", or the used count alone. */
@Composable
private fun goalTokens(goal: GoalSnapshot): String? {
    val locale = LocalConfiguration.current.locales[0] ?: Locale.getDefault()
    val used = goal.tokensUsed
    val budget = (goal.tokenBudget as? GoalTokenBudget.Limited)?.tokens
    return when {
        used != null -> stringResource(
            R.string.tool_goal_tokens,
            if (budget != null) "${goalNumber(used, locale)} / ${goalNumber(budget, locale)}" else goalNumber(used, locale),
        )
        budget != null -> stringResource(R.string.tool_goal_budget, goalNumber(budget, locale))
        else -> null
    }
}

/**
 * Web `GoalSummary`: the status pill beside the objective, the numbers line
 * (tokens, budget, duration), the budget bar, and — the inspector only —
 * the thread and the dates.
 */
@Composable
private fun GoalSummary(result: GoalResult, dialog: Boolean, rawResult: JsonElement? = null) {
    if (result is GoalResult.Empty) {
        Text(text = stringResource(R.string.tool_goal_empty), style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.hapi.hint)
        return
    }
    val goal = (result as GoalResult.Goal).goal
    val tokens = goalTokens(goal)
    val durationMs = goal.timeUsedSeconds?.let { it * 1000.0 }
    val duration = durationMs?.let { formatDuration(it) }
    val budget = (goal.tokenBudget as? GoalTokenBudget.Limited)?.tokens
    val percentage = if (budget != null && budget > 0) {
        goal.tokensUsed?.let { minOf(100.0, it.toDouble() / budget * 100) }
    } else {
        null
    }
    val tone = goalStatusTone(goal.status)
    val created = goalDate(goal.createdAt)
    val updated = goalDate(goal.updatedAt)
    Column(
        Modifier.testTag("tool-goal-view"),
        verticalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
            // `max-w-[45%] shrink-0 break-words rounded-full px-2 py-0.5 text-[11px] font-medium`,
            // the tone's word when the status has one, the status itself else.
            Text(
                text = if (tone != null) goalStatusWord(goal.status) else goal.status,
                style = MaterialTheme.typography.labelSmall.copy(fontWeight = FontWeight.Medium, lineHeight = 16.sp),
                color = tone ?: MaterialTheme.hapi.hint,
                modifier = Modifier
                    .widthIn(max = 130.dp)
                    .let { base ->
                        if (tone != null) base.background(tone.copy(alpha = 0.10f), CircleShape)
                        else base.background(MaterialTheme.hapiTokens.subtleBg, CircleShape)
                    }
                    .padding(horizontal = 8.dp, vertical = 2.dp)
                    .testTag("tool-goal-status"),
            )
            Text(text = goal.objective, style = MaterialTheme.typography.bodyMedium, modifier = Modifier.weight(1f).padding(top = 1.dp))
        }
        FlowRow(
            Modifier.testTag("tool-goal-numbers"),
            horizontalArrangement = Arrangement.spacedBy(12.dp),
            verticalArrangement = Arrangement.spacedBy(4.dp),
        ) {
            tokens?.let { Text(it, style = MaterialTheme.typography.labelMedium, color = MaterialTheme.hapi.hint) }
            if (goal.tokenBudget is GoalTokenBudget.Unlimited) {
                Text(stringResource(R.string.tool_goal_unlimited), style = MaterialTheme.typography.labelMedium, color = MaterialTheme.hapi.hint)
            }
            duration?.let { Text(it, style = MaterialTheme.typography.labelMedium, color = MaterialTheme.hapi.hint) }
        }
        if (percentage != null) {
            // `h-1.5 overflow-hidden rounded-full bg-[var(--app-subtle-bg)]`, the link colour as far as used.
            val label = stringResource(R.string.tool_goal_budget_used)
            Box(
                Modifier
                    .fillMaxWidth()
                    .height(6.dp)
                    .background(MaterialTheme.hapiTokens.subtleBg, CircleShape)
                    .semantics {
                        contentDescription = label
                        progressBarRangeInfo = ProgressBarRangeInfo(percentage.toFloat().coerceIn(0f, 100f), 0f..100f)
                    }
                    .testTag("tool-goal-budget-bar"),
            ) {
                Box(
                    Modifier
                        .fillMaxWidth((percentage / 100).toFloat().coerceIn(0f, 1f))
                        .height(6.dp)
                        .background(MaterialTheme.hapi.link, CircleShape),
                )
            }
        }
        if (dialog && (goal.threadId != null || created != null || updated != null)) {
            // `border-t border-[var(--app-border)] pt-2 text-xs`
            Column(Modifier.padding(top = 2.dp)) {
                HorizontalDivider(color = MaterialTheme.hapiTokens.border)
                Column(Modifier.padding(top = 8.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                    GoalMetadataRow(stringResource(R.string.tool_goal_thread), goal.threadId)
                    GoalMetadataRow(stringResource(R.string.tool_goal_created), created)
                    GoalMetadataRow(stringResource(R.string.tool_goal_updated), updated)
                }
            }
        }
        if (dialog) {
            // Web: `<details>` over the raw answer, a string as it is, anything else stringified.
            rawResult?.let { raw ->
                val code = (raw as? JsonPrimitive)?.takeIf { it.isString }?.content ?: prettyPrintJson(raw)
                DetailsBlock(key = "goal-raw:$code", summary = stringResource(R.string.tool_goal_raw), tag = "tool-goal-raw") {
                    ViewCodeBlock(code = code, language = "json", dialog = true)
                }
            }
        }
    }
}

/** One line of the goal's `<dl>`: the label in the hint colour, the value under it; nothing for a value there is not. */
@Composable
private fun GoalMetadataRow(label: String, value: String?) {
    if (value == null) return
    Row(horizontalArrangement = Arrangement.spacedBy(12.dp)) {
        Text(label, style = MaterialTheme.typography.labelMedium, color = MaterialTheme.hapi.hint)
        Text(value, style = MaterialTheme.typography.labelMedium)
    }
}

/**
 * Web `GoalView`: the request a pending call carries — the objective it
 * asks for, or the status it asks about — or the summary of the goal a
 * completed call answered with.
 */
@Composable
private fun GoalView(model: ToolViewModel.Goal, dialog: Boolean, rawResult: JsonElement? = null) {
    val result = model.result
    if (result == null) {
        val request = model.request ?: return
        val isStatus = request.kind == PendingGoalRequest.Kind.STATUS
        val text = if (isStatus && goalStatusTone(request.text) != null) goalStatusWord(request.text) else request.text
        Column(Modifier.testTag("tool-goal-request")) {
            Text(
                text = stringResource(if (isStatus) R.string.tool_goal_requested_status else R.string.tool_goal_requested),
                style = MaterialTheme.typography.labelMedium,
                color = MaterialTheme.hapi.hint,
            )
            Text(text = text, style = MaterialTheme.typography.bodyMedium, modifier = Modifier.padding(top = 4.dp))
        }
        return
    }
    GoalSummary(result, dialog = dialog, rawResult = rawResult)
}
