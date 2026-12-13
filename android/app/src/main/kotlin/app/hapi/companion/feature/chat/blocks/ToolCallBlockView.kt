package app.hapi.companion.feature.chat.blocks

import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import app.hapi.companion.ui.components.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.rotate
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.text
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.tooling.preview.Preview
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import app.hapi.companion.ui.components.DiffView
import app.hapi.companion.ui.components.HapiIcons
import app.hapi.companion.R
import app.hapi.companion.feature.chat.LocalChatInteractions
import app.hapi.companion.feature.chat.LocalChatSettings
import app.hapi.companion.feature.chat.PermissionRowOverride
import app.hapi.companion.feature.settings.ToolCardDisplayMode
import app.hapi.companion.ui.components.rememberSpinnerTurns
import app.hapi.companion.ui.theme.HapiPalette
import app.hapi.companion.ui.theme.HapiTheme
import app.hapi.companion.ui.theme.LocalHapiTypeStyles
import app.hapi.companion.ui.theme.HapiTypography
import app.hapi.companion.ui.theme.hapi
import app.hapi.companion.ui.theme.hapiTokens
import app.hapi.protocol.chat.ChatToolCall
import app.hapi.protocol.chat.ToolCallBlock
import app.hapi.protocol.chat.ToolGroupActionKind
import app.hapi.protocol.chat.ToolPermission
import app.hapi.protocol.chat.ToolState
import app.hapi.protocol.chat.getInputStringAny
import app.hapi.protocol.chat.getToolGroupActionKind
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive

/** Web `isTerminalToolBlock`, plus the local aliases whose inspector uses the terminal view. */
internal fun isTerminalToolCard(block: ToolCallBlock): Boolean =
    getToolGroupActionKind(block) == ToolGroupActionKind.COMMAND || toolPresentationName(block.tool.name) in TERMINAL_TOOLS

/**
 * Conversation summary; the header opens the screen-owned tool inspector.
 * Plan proposals stay readable inline in every mode, before approval.
 * Standalone terminal calls show their body only in the detailed mode.
 */
@Composable
fun ToolCallBlockView(block: ToolCallBlock, basePath: String?, modifier: Modifier = Modifier, processSteps: Int? = null) {
    if (isQuestionDetailsTool(block.tool.name)) {
        QuestionToolCard(block, modifier)
    } else {
        ActivityToolCard(block, basePath, modifier, processSteps)
    }
}

@Composable
private fun ActivityToolCard(block: ToolCallBlock, basePath: String?, modifier: Modifier, processSteps: Int?) {
    val tool = block.tool
    val resources = LocalContext.current.resources
    val presentation = remember(tool.name, tool.input, tool.description, basePath, resources) {
        app.hapi.companion.feature.chat.toolSummaryPresentation(tool, basePath, resources)
    }
    val inspection = app.hapi.companion.feature.chat.LocalChatInspection.current
    val steps = processSteps ?: block.children.size.takeIf { app.hapi.companion.feature.chat.opensToolProcess(block) }
    val planProposal = isPlanProposalTool(tool.name)
    val terminal = isTerminalToolCard(block)
    val inlineTerminal = terminal && LocalChatSettings.current.toolCardDisplayMode == ToolCardDisplayMode.DETAILED
    val pendingApproval = tool.permission?.takeIf { it.status == "pending" }
    val interactions = LocalChatInteractions.current
    // A subagent card draws its last few child calls under its header and the
    // model the subagent ran under (web `renderTaskSummary`, `subagentModel`).
    // The rows a card shows are remembered by how many children it has — a
    // subagent's trace only grows while it works — and re-derived when the
    // three it draws are not the three they were, or when one of those changed
    // state.
    val subagentTrace = showsSubagentTrace(toolPresentationName(tool.name))
    val peekKey = remember(block.children) {
        block.children.size to block.children.takeLast(SUBAGENT_PEEK_LIMIT)
            .joinToString(",") { it.id + ":" + (it as? ToolCallBlock)?.tool?.state }
    }
    val peek = remember(peekKey, subagentTrace) { if (subagentTrace) subagentPeek(block.children) else null }
    val modelBadge = remember(block.children, peekKey, subagentTrace) {
        if (!subagentTrace) null else subagentModel(block.children, getInputStringAny(tool.input, listOf("model")))
    }
    LaunchedEffect(block.id, planProposal, interactions?.ensureFullMessage) {
        if (planProposal) interactions?.ensureFullMessage?.invoke(block.id)
    }

    ToolCardSurface(modifier) {
        Column {
            ToolSummaryRow(
                presentation, tool.state,
                tool = tool,
                // The card under the header owns the pending state ("Waiting for
                // approval…" inside it); a "pending" chip beside it would repeat it (iOS showsStatus).
                showStatus = pendingApproval == null,
                compactSubtitle = terminal && !inlineTerminal,
                modelBadge = modelBadge,
                onClick = { inspection?.openTool(block.id) },
            )

            // The subagent's own last calls: a state glyph and a one-line label
            // each, and how many rows the card left out.
            if (peek != null) {
                SubagentTracePeek(peek, basePath, resources) { id -> inspection?.openTool(id) }
            }

            // Checklists and plans are independent of terminal display and the
            // exploration-group fold. An expanded terminal preview uses the
            // inspection screen only when the reader asks for full details.
            val checklist = isChecklistTool(toolPresentationName(tool.name)) && hasChecklist(tool.input)
            // DSH's `workflow` / `run_code` / `plugin_manager` and the goal tools
            // have a dedicated view whose body the card shows (web
            // `getToolViewComponent`), when there is something for it to draw.
            val toolView = remember(tool) { toolViewKind(tool)?.takeIf { hasToolViewContent(tool) } }
            if (planProposal || checklist || inlineTerminal || toolView != null) {
                // web: a `px-3 pb-3 pt-1` box around the body, 4px further
                // down (`mt-1`) under a detail line.
                ToolCallBody(
                    tool = tool,
                    basePath = basePath,
                    modifier = Modifier.padding(
                        start = 12.dp, end = 12.dp, bottom = 12.dp,
                        top = if (presentation.subtitle == null) 4.dp else 8.dp,
                    ),
                    showSourceToggle = false,
                    checklistOnly = checklist,
                    toolView = toolView,
                )
            }

            if (planProposalMarkdown(tool) != null) {
                interactions?.let { CodexPlanActionsView(planId = tool.id, interactions = it) }
            }

            // P6t B — a Codex patch/diff small enough to read stays in the card
            // (web `CodexPatchView` / `CodexDiffCompactView` draw it in place).
            // The body is not a door: a tap on the diff stays in the diff, and
            // only a folded one asks the details page, through its own row.
            val diffPreview = remember(tool.name, tool.input) { toolDiffPreview(tool) }
            if (diffPreview != null && diffPreview.files.isNotEmpty()) {
                Column(
                    modifier = Modifier
                        .padding(start = 12.dp, end = 12.dp, top = 4.dp, bottom = 12.dp)
                        .testTag("tool-inline-diff"),
                    verticalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    diffPreview.files.forEach { file -> DiffView(file = file, compact = false) }
                }
            }
            if (diffPreview?.folded == true) {
                ToolCardLink(
                    text = stringResource(R.string.chat_tool_diff_folded),
                    onClick = { inspection?.openTool(block.id) },
                    modifier = Modifier.testTag("tool-inline-diff-fold"),
                )
            }

            tool.permission?.let { permission ->
                if (pendingApproval != null && interactions != null) {
                    // Web `CardContent` (`px-3 pb-3 pt-1`) around `PermissionFooter`.
                    Box(Modifier.padding(start = 12.dp, end = 12.dp, top = 4.dp, bottom = 12.dp)) {
                        PendingPermissionFooter(
                            tool = tool, requestId = permission.id, flavor = interactions.flavor,
                            override = interactions.permissionOverrides[permission.id],
                            onAction = interactions.resolvePermission,
                        )
                    }
                } else PermissionStateFooter(permission, tool)
            }
            if (steps != null) {
                ToolCardLink(
                    text = stringResource(R.string.chat_view_process, steps),
                    onClick = { inspection?.openTool(block.id) },
                )
            }
        }
    }
}

/** Neutral rounded card shared by tool, group and approval rows: the web's `--app-tool-card-bg` at `rounded-[20px]`. */
@Composable
internal fun ToolCardSurface(modifier: Modifier = Modifier, content: @Composable () -> Unit) {
    Surface(
        shape = RoundedCornerShape(20.dp),
        color = MaterialTheme.hapi.cardSurface,
        modifier = modifier.fillMaxWidth(),
        content = content,
    )
}

/** Caption-sized navigation row inside a tool card ("View process · 4 steps ›"). */
@Composable
private fun ToolCardLink(text: String, onClick: () -> Unit, modifier: Modifier = Modifier) {
    Row(
        verticalAlignment = Alignment.CenterVertically,
        modifier = modifier
            .fillMaxWidth()
            .clickable(role = Role.Button, onClick = onClick)
            .heightIn(min = 40.dp)
            .padding(horizontal = 12.dp),
    ) {
        Text(
            text, style = HapiTypography.rowSubtitle, color = MaterialTheme.hapi.textSecondary,
            modifier = Modifier.weight(1f),
        )
        // web `DetailsIcon`: a 16px chevron.
        Icon(
            HapiIcons.ToolDetails, contentDescription = null,
            tint = MaterialTheme.hapi.textSecondary, modifier = Modifier.size(16.dp),
        )
    }
}

/**
 * One tool summary: the web tool card's header — the tool's glyph, a 14/17.5
 * medium title that wraps as any text does, a monospace detail line under it
 * (where there is one), the elapsed time, the status ring and the chevron.
 * At large font scales the trailing icons move under the text.
 */
@Composable
internal fun ToolSummaryRow(
    presentation: app.hapi.companion.feature.chat.ToolCardPresentation,
    state: String,
    expanded: Boolean? = null,
    showStatus: Boolean = true,
    /** The call whose timing closes the title line; null leaves it out. */
    tool: ChatToolCall? = null,
    compactSubtitle: Boolean = false,
    /**
     * The model a subagent ran under, as the badge beside the timing names it
     * (web `ToolCard.tsx` `subagentModel`); null — every card but a subagent's —
     * draws no badge.
     */
    modelBadge: String? = null,
    onClick: () -> Unit,
) {
    ToolSummaryLayout(
        icon = presentation.icon,
        title = presentation.title,
        subtitle = presentation.subtitle,
        expanded = expanded,
        compactSubtitle = compactSubtitle,
        modelBadge = modelBadge,
        onClick = onClick,
    ) {
        // The web lists a finished tool with its duration and a green check.
        tool?.let { ToolTiming(it) }
        if (showStatus) ToolStatusIndicator(state)
    }
}

/**
 * [title] with a word joiner (U+2060) after every `/`, which is where the
 * web's engine never ends a line and Android's does. Zero width, and the
 * caller keeps the text as written for whatever reads it.
 */
internal fun unbrokenPaths(title: String): String =
    if ('/' in title) title.replace("/", "/\u2060") else title

@Composable
internal fun ToolSummaryLayout(
    icon: ImageVector,
    title: String,
    subtitle: String?,
    expanded: Boolean? = null,
    compactSubtitle: Boolean = false,
    /** The subagent's model, as a pill at the end of the title line (web: `max-w-28 truncate`). */
    modelBadge: String? = null,
    onClick: () -> Unit,
    status: @Composable () -> Unit,
) {
    val stacked = LocalDensity.current.fontScale >= 1.5f
    val tokens = MaterialTheme.hapiTokens
    val hint = MaterialTheme.hapi.hint
    // What TalkBack says of the header's button (P6f): a card that folds says
    // whether it is open; one that opens the inspector says so.
    val headerState = stringResource(
        when (expanded) {
            null -> R.string.chat_block_header_opens_details
            true -> R.string.chat_reasoning_state_expanded
            false -> R.string.chat_reasoning_state_collapsed
        },
    )
    // The web tool card header (`CardHeader p-3`, `pb-2` under a detail line):
    // 12px of padding — 8px below when there is a detail line — then a column
    // (`flex-1 flex-col gap-1`) of a row and, 4px under it, the detail line.
    // The row: a 14px glyph 8px before a 14/17.5 medium title (`break-words`:
    // it wraps). The detail line starts where the column does, under the glyph
    // too, in monospace at 12/16 (`font-mono text-xs text-[tool-card-subtitle]
    // break-all`). The trailing icons sit beside the column, centred on it,
    // 2px up when there is a detail line.
    Column(
        Modifier.fillMaxWidth().clickable(role = Role.Button, onClick = onClick)
            .semantics { stateDescription = headerState }
            .heightIn(min = 38.dp)
            .padding(start = 12.dp, end = 12.dp, top = 12.dp, bottom = if (subtitle == null) 12.dp else 8.dp),
        verticalArrangement = Arrangement.Center,
    ) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                Row(verticalAlignment = Alignment.CenterVertically) {
                    // The web's glyph for the tool, 14px, stroked at 1.8.
                    Icon(
                        imageVector = icon, contentDescription = null, tint = tokens.toolCardAccent,
                        modifier = Modifier.padding(top = 1.75.dp, end = 8.dp).size(14.dp),
                    )
                    // web: `break-words`. Chrome never breaks a line after a
                    // `/`, so a path in the title is one word, cut where it
                    // stops fitting; Android's line breaker breaks after every
                    // `/`. A word joiner after each keeps it whole, and the
                    // node still reads as written.
                    Text(
                        unbrokenPaths(title),
                        style = MaterialTheme.typography.bodyMedium.copy(lineHeight = 17.5.sp, fontWeight = FontWeight.Medium),
                        color = MaterialTheme.colorScheme.onSurface,
                        maxLines = if (stacked) 2 else Int.MAX_VALUE,
                        overflow = if (stacked) TextOverflow.Ellipsis else TextOverflow.Clip,
                        modifier = Modifier
                            .weight(1f)
                            .clearAndSetSemantics { text = AnnotatedString(title) },
                    )
                }
                subtitle?.let {
                    Text(
                        it,
                        style = HapiTypography.code.copy(fontSize = 12.sp, lineHeight = 16.sp),
                        color = tokens.toolCardSubtitle,
                        maxLines = if (compactSubtitle) 1 else if (stacked) 2 else Int.MAX_VALUE,
                        overflow = if (compactSubtitle || stacked) TextOverflow.Ellipsis else TextOverflow.Clip,
                    )
                }
            }
            if (!stacked) {
                SummaryTrailing(expanded, modelBadge, status, if (subtitle == null) Modifier else Modifier.offset(y = -2.dp))
            }
        }
        if (stacked) Row(Modifier.padding(start = 22.dp, top = 6.dp)) { SummaryTrailing(expanded, modelBadge, status) }
    }
}

@Composable
private fun SummaryTrailing(
    expanded: Boolean?,
    modelBadge: String?,
    status: @Composable () -> Unit,
    modifier: Modifier = Modifier,
) {
    Row(
        modifier.padding(start = 12.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        modelBadge?.let { SubagentModelBadge(it) }
        status()
        // web `DetailsIcon`; an expanded card (Android's inline body) points down.
        Icon(
            imageVector = if (expanded == true) HapiIcons.ChevronDown else HapiIcons.ToolDetails,
            contentDescription = null,
            tint = MaterialTheme.hapi.hint,
            modifier = Modifier.size(16.dp),
        )
    }
}

/**
 * The web's `ToolStatusIcon`: a 12px glyph and no label — a ring that turns
 * while the tool runs, an amber lock while it waits on the operator, a red
 * crossed circle when it failed, a green circled check when it is done.
 */
@Composable
internal fun ToolStatusIndicator(state: String) {
    // Tailwind's `animate-spin`: one turn a second, in a straight line.
    // P6f: one turn a second — the glyph alone while the device asks for
    // reduced motion; its state is also in the words beside it.
    val turn = rememberSpinnerTurns(label = "tool-running")
    when (state) {
        ToolState.RUNNING -> Icon(
            imageVector = HapiIcons.ToolStatusRunning,
            contentDescription = stringResource(R.string.chat_tool_status_running),
            tint = MaterialTheme.hapi.hint,
            modifier = Modifier.size(12.dp).rotate(turn),
        )
        ToolState.PENDING -> Icon(
            imageVector = HapiIcons.ToolStatusPending,
            contentDescription = stringResource(R.string.chat_tool_status_pending),
            tint = HapiPalette.amber600,
            modifier = Modifier.size(12.dp),
        )
        ToolState.ERROR -> Icon(
            imageVector = HapiIcons.ToolStatusError,
            contentDescription = stringResource(R.string.chat_tool_status_error),
            tint = HapiPalette.red600,
            modifier = Modifier.size(12.dp),
        )
        else -> Icon(
            imageVector = HapiIcons.ToolStatusDone,
            contentDescription = stringResource(R.string.chat_tool_status_done),
            tint = HapiPalette.emerald600,
            modifier = Modifier.size(12.dp),
        )
    }
}

/**
 * The model a subagent ran under, at the end of its card's title line (web
 * `ToolCard.tsx`: `rounded-full bg-[var(--app-subtle-bg)] px-1.5 py-px
 * font-mono text-[10px] text-[var(--app-hint)]`, at most `max-w-28`, cut with
 * an ellipsis — the whole name is still there for a reader that asks for it,
 * in what the pill says of itself).
 */
@Composable
internal fun SubagentModelBadge(model: String, modifier: Modifier = Modifier) {
    val tokens = MaterialTheme.hapiTokens
    Surface(
        shape = RoundedCornerShape(999.dp),
        color = tokens.subtleBg,
        contentColor = tokens.hint,
        modifier = modifier
            .widthIn(max = 112.dp)
            .testTag("tool-subagent-model")
            .semantics { contentDescription = model },
    ) {
        Text(
            text = model,
            style = HapiTypography.code.copy(fontSize = 10.sp, lineHeight = 12.sp),
            color = tokens.hint,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
            modifier = Modifier.padding(horizontal = 6.dp, vertical = 1.dp),
        )
    }
}

/**
 * A subagent's own last calls, under its card's header (web
 * `renderTaskSummary`): a state glyph and a one-line label each, then, in
 * italics, how many older calls the card left out. A row opens that call's
 * details page, as the trace on a tool's own page does.
 */
@Composable
private fun SubagentTracePeek(
    peek: SubagentPeek,
    basePath: String?,
    resources: android.content.res.Resources,
    onOpen: (String) -> Unit,
) {
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .padding(start = 12.dp, end = 12.dp, bottom = 8.dp)
            .testTag("tool-subagent-peek"),
        verticalArrangement = Arrangement.spacedBy(4.dp),
    ) {
        peek.visible.forEach { child ->
            val label = remember(child.tool.name, child.tool.input, child.tool.description, basePath, resources) {
                val presentation = app.hapi.companion.feature.chat.toolSummaryPresentation(child.tool, basePath, resources)
                taskChildLabel(presentation.title, presentation.subtitle)
            }
            Row(
                verticalAlignment = Alignment.CenterVertically,
                modifier = Modifier
                    .fillMaxWidth()
                    .clickable(role = Role.Button) { onOpen(child.id) }
                    .heightIn(min = 20.dp)
                    .testTag("tool-subagent-peek-row-${child.id}"),
            ) {
                Box(Modifier.width(16.dp).height(16.dp), contentAlignment = Alignment.Center) {
                    ToolStatusIndicator(child.tool.state)
                }
                Text(
                    text = label,
                    style = HapiTypography.code.copy(fontSize = 12.sp, lineHeight = 16.sp),
                    color = MaterialTheme.hapi.hint,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.padding(start = 8.dp),
                )
            }
        }
        if (peek.remaining > 0) {
            Text(
                text = stringResource(R.string.chat_task_more_tools, peek.remaining),
                style = HapiTypography.caption.copy(fontStyle = androidx.compose.ui.text.font.FontStyle.Italic),
                color = MaterialTheme.hapi.hint,
                modifier = Modifier.padding(start = 24.dp).testTag("tool-subagent-peek-more"),
            )
        }
    }
}

/**
 * What the card shows of its request when no answer can be given here, or
 * once none is waited for (web `permissionFooterContent` and the two other
 * renderings of `PermissionFooter`): the line that says it is waiting; one
 * line for a request resolved elsewhere; the reason, in a red block, for a
 * refusal or a cancellation that gave one; and nothing for an approval or a
 * refusal without a reason — the card's own status shows that. Each sits in
 * the web's `CardContent` (`px-3 pb-3 pt-1`), `mt-2` under what precedes it.
 */
@Composable
private fun PermissionStateFooter(permission: ToolPermission, tool: ChatToolCall) {
    val reason = permission.reason?.takeIf { it.isNotBlank() }
    val summary = when {
        permission.status == "pending" -> stringResource(R.string.tool_waiting_for_approval)
        permission.status == "resolved" -> stringResource(R.string.tool_resolved)
        permission.status == "canceled" && isQuestionDetailsTool(tool.name) ->
            stringResource(R.string.tool_canceled) + (reason?.let { ": $it" } ?: "")
        permission.status == "denied" || permission.status == "canceled" -> {
            // The reason alone, in red; nothing at all when there is none.
            if (reason != null) {
                Box(Modifier.padding(start = 12.dp, end = 12.dp, top = 12.dp, bottom = 12.dp)) {
                    PermissionReplyError(reason)
                }
            }
            return
        }
        else -> return
    }
    Box(Modifier.padding(start = 12.dp, end = 12.dp, top = 12.dp, bottom = 12.dp)) {
        Text(text = summary, style = HapiTypography.wholeLines(HapiTypography.caption), color = MaterialTheme.hapi.hint)
    }
}

// -------------------------------------------------------------- previews --

internal fun previewToolCall(
    id: String,
    name: String,
    state: String = ToolState.COMPLETED,
    input: Map<String, String> = emptyMap(),
    permission: ToolPermission? = null,
): ToolCallBlock = ToolCallBlock(
    id = id,
    localId = null,
    createdAt = 0,
    invokedAt = null,
    tool = ChatToolCall(
        id = id,
        name = name,
        state = state,
        input = JsonObject(input.mapValues { (_, value) -> JsonPrimitive(value) }),
        createdAt = 0,
        description = null,
        permission = permission,
    ),
    children = emptyList(),
    meta = null,
)

@Preview(showBackground = true)
@Composable
private fun ToolCallBlockPreview() {
    HapiTheme {
        Surface {
            Column(
                modifier = Modifier.padding(12.dp),
                verticalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                ToolCallBlockView(
                    previewToolCall("t1", "Bash", ToolState.RUNNING, mapOf("command" to "bun test --watch")),
                    basePath = null,
                )
                ToolCallBlockView(
                    previewToolCall("t2", "Read", input = mapOf("file_path" to "/repo/web/src/chat/reducer.ts")),
                    basePath = "/repo",
                )
                ToolCallBlockView(
                    previewToolCall(
                        "t3",
                        "Bash",
                        ToolState.PENDING,
                        mapOf("command" to "rm -rf build"),
                        permission = ToolPermission(
                            id = "p1",
                            status = "pending",
                            presence = setOf("id", "status"),
                        ),
                    ),
                    basePath = null,
                )
            }
        }
    }
}
