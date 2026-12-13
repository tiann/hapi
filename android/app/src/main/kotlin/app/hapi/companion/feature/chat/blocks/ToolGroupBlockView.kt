package app.hapi.companion.feature.chat.blocks

import android.content.res.Resources
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import app.hapi.companion.ui.components.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.tooling.preview.Preview
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import app.hapi.companion.R
import app.hapi.companion.feature.chat.LocalChatInspection
import app.hapi.companion.feature.chat.ToolCardPresentation
import app.hapi.companion.feature.chat.TranscriptCardTarget
import app.hapi.companion.feature.chat.toolCardPresentation
import app.hapi.companion.ui.components.HapiIcons
import app.hapi.companion.ui.theme.HapiPalette
import app.hapi.companion.ui.theme.LocalHapiTypeStyles
import app.hapi.companion.ui.theme.HapiTheme
import app.hapi.companion.ui.theme.HapiTypography
import app.hapi.companion.ui.theme.hapi
import app.hapi.companion.ui.theme.hapiTokens
import app.hapi.protocol.chat.CodexCommandAction
import app.hapi.protocol.chat.ToolCallBlock
import app.hapi.protocol.chat.ToolGroupBlock
import app.hapi.protocol.chat.ToolState
import app.hapi.protocol.chat.getCodexCommandActions
import kotlinx.coroutines.delay

/**
 * Several tools in one card (web `ToolGroupCard`): a header that says what the
 * tools did — "Inspect package.json" — with how long the group took and a
 * badge for how many actions there were, and, once opened, one bordered row
 * per tool (the Codex exploration group lists what was read, listed and
 * searched instead). A row opens the tool's inspector.
 */
@Composable
fun ToolGroupBlockView(block: ToolGroupBlock, basePath: String?, modifier: Modifier = Modifier) =
    ToolGroupBlockView(block, basePath, modifier, target = null)

/**
 * How many backward pages an opened group asks for at most before it says the
 * earlier activity is unavailable: the web's effect has no such bound (the
 * window's `hasMoreMessages` is its only stop), but a group that keeps landing
 * pages without reaching its own first tool must not turn one tap into an
 * endless read.
 */
private const val EARLIER_PAGE_ATTEMPTS = 6

/**
 * What the thread's own paging says to an opened group that starts at the
 * oldest loaded message (web `ToolGroupCard`'s `useHappyChatStatus()`:
 * `hasMoreMessages`, `isLoadingMoreMessages`, `loadOlderMessagesPreservingScroll`).
 *
 * A group the grouping could only cut at the window's beginning needs the
 * pages before it; the card asks for them once it is open, and its tail says
 * which of the two things is true meanwhile — the page is on its way, or there
 * is nothing older left to ask for.
 */
data class EarlierHistoryStatus(
    /** The hub still has pages before the loaded window (`status.hasMoreMessages`). */
    val canLoadEarlier: Boolean = false,
    /** A backward page is on its way (`status.isLoadingMoreMessages`). */
    val loadingEarlier: Boolean = false,
    /** Asks for one page before the window (web `loadOlderMessagesPreservingScroll`). */
    val onLoadEarlier: () -> Unit = {},
)

/**
 * The thread's paging, for the groups whose activity starts below the loaded
 * window. Null (previews, the card drawn where no thread pages — a share
 * preview, an inspector) means the host has no such answer to give: the group
 * then neither asks nor claims anything about the activity before it.
 */
val LocalEarlierHistory = staticCompositionLocalOf<EarlierHistoryStatus?> { null }

@Composable
internal fun ToolGroupBlockView(
    block: ToolGroupBlock,
    basePath: String?,
    modifier: Modifier,
    target: TranscriptCardTarget?,
) {
    val inspection = LocalChatInspection.current
    val resources = LocalContext.current.resources
    val exploration = block.presentationMode == "codex-exploration"
    var open by key(block.id, block.presentationMode, block.defaultOpen) {
        // Ordinary tool updates keep a user's explicit fold; a setting change
        // supplies a new default even if the group keeps its boundary ids.
        rememberSaveable { mutableStateOf(block.defaultOpen) }
    }
    // A new navigation can repeat the same target after this row is disposed.
    var revealedTarget by remember(block.id) { mutableStateOf<String?>(null) }
    val revealKey = target?.revealKey
    val reveal = revealKey != null && revealedTarget != revealKey
    // Compose an unopened group's member on its first locate measure, rather
    // than scrolling to a collapsed card and waiting for another layout pass.
    val expanded = open || reveal
    if (reveal) SideEffect {
        open = true
        revealedTarget = revealKey
    }
    val title = remember(block, resources) { groupHeaderTitle(block, resources) }
    // On a phone the detail line is a badge with the count of actions; it is
    // only there when the group has a detail line to summarise.
    val badge = remember(block, resources, exploration) {
        if (exploration) null else groupHeaderSubtitle(block, resources)?.let { block.tools.size }
    }
    val summary = block.summary
    val earlier = LocalEarlierHistory.current
    // Web `ToolGroupCard`'s two flags: the card is fetching the pages before
    // this group, or it asked and there were none left. Only a group the
    // grouping cut at the window's beginning needs them; a page that lands
    // moves the group off that boundary (a new id), which resets both.
    var askedPages by remember(block.id) { mutableIntStateOf(0) }
    var earlierUnavailable by remember(block.id) { mutableStateOf(false) }
    // Web `block.needsOlderHistory` and its `historyState` say the same thing
    // ('needs-older-history'); either one is enough to ask.
    val startsAtTheBoundary = block.needsOlderHistory || block.historyState == "needs-older-history"
    val needsEarlier = expanded && startsAtTheBoundary && earlier != null
    LaunchedEffect(needsEarlier, earlier?.loadingEarlier, earlier?.canLoadEarlier) {
        val status = earlier
        if (!needsEarlier || status == null) {
            askedPages = 0
            earlierUnavailable = false
            return@LaunchedEffect
        }
        // A backward page of its own is on its way: the tail says so, and
        // nothing is asked twice over it.
        if (status.loadingEarlier) return@LaunchedEffect
        if (!status.canLoadEarlier || askedPages >= EARLIER_PAGE_ATTEMPTS) {
            // Asked, and the window has nothing more before it.
            earlierUnavailable = true
            return@LaunchedEffect
        }
        // The web's effect asks again while the group still starts at the
        // boundary: the page that landed did not reach back to its first tool.
        earlierUnavailable = false
        askedPages += 1
        status.onLoadEarlier()
    }
    // Web `ToolGroupCard.tsx:420-431`: at the tail of an opened body — the
    // page is on its way, or what the group needs is not there.
    val earlierHint = when {
        !expanded || !startsAtTheBoundary || earlier == null -> null
        earlier.loadingEarlier -> R.string.chat_group_loading_earlier
        earlierUnavailable -> R.string.chat_group_history_unavailable
        else -> null
    }
    // What TalkBack says of the fold, in the reader's language (P6f).
    val foldState = stringResource(
        if (expanded) R.string.chat_reasoning_state_expanded else R.string.chat_reasoning_state_collapsed,
    )

    ToolCardSurface(modifier) {
        Column {
            // web: `CardHeader px-3 pt-2`, 8px below it with a badge, 12 without.
            Row(
                Modifier
                    .fillMaxWidth()
                    .clickable(role = Role.Button) { open = !open }
                    .semantics { stateDescription = foldState }
                    .testTag("tool-group-header-${block.id}")
                    .padding(start = 12.dp, end = 12.dp, top = 8.dp, bottom = if (badge == null) 12.dp else 8.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Row(
                    Modifier.weight(1f),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    // web `DetailsIcon`: the tool-card accent colour; it has
                    // turned a quarter turn once the card is open.
                    Icon(
                        imageVector = if (expanded) HapiIcons.ChevronDown else HapiIcons.ToolDetails,
                        contentDescription = null,
                        tint = MaterialTheme.hapiTokens.toolCardAccent,
                        modifier = Modifier.size(14.dp).testTag("tool-group-chevron"),
                    )
                    Text(
                        text = title,
                        style = MaterialTheme.typography.bodyMedium.copy(lineHeight = 17.5.sp, fontWeight = FontWeight.Medium),
                        color = MaterialTheme.colorScheme.onSurface,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
                Row(
                    Modifier.padding(start = 12.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    ToolGroupTiming(block.tools)
                    if (summary.runningCount > 0) ToolStatusIndicator(ToolState.RUNNING)
                    badge?.let {
                        Pill(stringResource(R.string.chat_group_mobile_tool_count, it), Modifier.testTag("tool-group-count-badge"))
                    }
                    if (summary.runningCount > 0) {
                        Pill(stringResource(R.string.chat_group_badge_running, summary.runningCount), content = HapiPalette.sky600, container = HapiPalette.sky500.copy(alpha = 0.1f))
                    }
                    if (summary.pendingCount > 0) {
                        Pill(stringResource(R.string.chat_group_badge_pending, summary.pendingCount), content = HapiPalette.amber700, container = HapiPalette.amber500.copy(alpha = 0.1f))
                    }
                    if (summary.errorCount > 0) {
                        Pill(stringResource(R.string.chat_group_badge_error, summary.errorCount), content = HapiPalette.red600, container = HapiPalette.red500.copy(alpha = 0.1f))
                    }
                    if (summary.fileTargets.isNotEmpty()) {
                        Pill(stringResource(R.string.chat_group_badge_files, summary.fileTargets.size))
                    }
                }
            }
            if (expanded) {
                // web: `CardContent px-3 pb-3 pt-1`.
                Column(
                    Modifier.fillMaxWidth().padding(start = 12.dp, end = 12.dp, top = 4.dp, bottom = 12.dp),
                    verticalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    block.tools.forEach { tool ->
                        val memberMarker = target?.takeIf { it.memberId == tool.id }?.modifier
                        if (exploration) {
                            val actions = codexActionLabels(tool, resources)
                            if (memberMarker != null && actions.isNotEmpty()) {
                                // One Codex tool can show several action lines: locate their card as a unit.
                                Column(memberMarker.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                                    actions.forEach { (name, detail) ->
                                        ExplorationRow(name, detail, Modifier.testTag("tool-group-row-${tool.id}")) { inspection?.openTool(tool.id) }
                                    }
                                }
                            } else {
                                actions.forEach { (name, detail) ->
                                    ExplorationRow(name, detail, Modifier.testTag("tool-group-row-${tool.id}")) { inspection?.openTool(tool.id) }
                                }
                            }
                        } else {
                            GroupToolRow(tool, basePath, Modifier.testTag("tool-group-row-${tool.id}"), memberMarker ?: Modifier) {
                                inspection?.openTool(tool.id)
                            }
                        }
                    }
                    // Web `mt-3 text-xs text-[var(--app-hint)]`: the group's own
                    // word about the activity before it (12px under the last row).
                    earlierHint?.let { words ->
                        Text(
                            stringResource(words),
                            style = LocalHapiTypeStyles.current.caption,
                            color = MaterialTheme.hapi.hint,
                            modifier = Modifier
                                .padding(top = 4.dp)
                                .testTag("tool-group-earlier-history"),
                        )
                    }
                }
            }
        }
    }
}

/** Web `SummaryBadge`: `inline-flex items-center rounded-full px-2 py-0.5 text-xs font-normal`, on the subtle background unless told otherwise. */
@Composable
private fun Pill(text: String, modifier: Modifier = Modifier, content: Color = MaterialTheme.hapi.hint, container: Color = MaterialTheme.hapiTokens.subtleBg) {
    Text(
        text = text,
        // (A whole 16px line, as the web's badge is 20px with its 2px of padding.)
        style = HapiTypography.wholeLines(HapiTypography.caption),
        color = content,
        maxLines = 1,
        modifier = modifier
            .background(container, CircleShape)
            .padding(horizontal = 8.dp, vertical = 2.dp)
            .testTag("tool-group-badge"),
    )
}

/**
 * One tool of the group once it is open (web `ToolGroupCard`'s row):
 * `rounded-[16px] border bg-[app-bg] px-3 py-2` — the status icon, the tool's
 * own glyph, title and detail line, how long it took and a badge for a tool
 * that is not done.
 */
@Composable
private fun GroupToolRow(
    tool: ToolCallBlock,
    basePath: String?,
    modifier: Modifier = Modifier,
    cardModifier: Modifier = Modifier,
    onClick: () -> Unit,
) {
    val resources = LocalContext.current.resources
    val tokens = MaterialTheme.hapiTokens
    val presentation: ToolCardPresentation = remember(tool, basePath, resources) {
        toolCardPresentation(tool.tool.copy(result = null), basePath, resources)
    }
    // How long the tool took, counted while it runs (web `getToolTimingDetails` over a ticking `now`).
    val live = tool.tool.state == ToolState.RUNNING
    var now by remember(tool.id, live) { mutableLongStateOf(System.currentTimeMillis()) }
    LaunchedEffect(tool.id, live) {
        while (live) {
            delay(1_000)
            now = System.currentTimeMillis()
        }
    }
    val durationMs = toolDurationMs(tool.tool, now)
    // (The row is only as tall as its content — a Material clickable surface
    // would make it 48px for the finger.)
    //
    // The press belongs to the row, not to the box around it: `clickable` above
    // the Surface drew its ripple over the whole rectangle, square-cornered and
    // running out past the hairline, so pressing a rounded card flashed a
    // rectangle. Inside the Surface the indication is clipped to the card's own
    // corner and the row is inset by the border, so the press is a rounded,
    // inset mark that leaves the geometry alone.
    val rowShape = RoundedCornerShape(ToolGroupRowRadius)
    Surface(
        shape = rowShape,
        color = tokens.bg,
        border = BorderStroke(1.dp, tokens.border),
        modifier = cardModifier.fillMaxWidth(),
    ) {
        Row(
            Modifier
                .fillMaxWidth()
                // The hairline keeps its pixel of the box, as it did when it was a
                // border modifier on the row itself: the content is inset by it.
                .padding(1.dp)
                .clip(ToolGroupRowPressShape)
                .clickable(role = Role.Button, onClick = onClick)
                .testTag("tool-group-row-press-${tool.id}")
                .padding(horizontal = 12.dp, vertical = 8.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            ToolStatusIndicator(tool.tool.state)
            Row(Modifier.weight(1f), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                Icon(
                    imageVector = presentation.icon,
                    contentDescription = null,
                    tint = tokens.toolCardAccent,
                    modifier = Modifier.size(14.dp),
                )
                // (What the caller passes marks the title and its detail line.)
                Column(modifier) {
                    Text(
                        text = presentation.title,
                        style = MaterialTheme.typography.bodyMedium.copy(fontWeight = FontWeight.Medium),
                        color = MaterialTheme.colorScheme.onSurface,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                    presentation.subtitle?.let {
                        Text(
                            text = it,
                            style = HapiTypography.code.copy(fontSize = 12.sp, lineHeight = 16.sp),
                            color = tokens.toolCardSubtitle,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                    }
                }
            }
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                durationMs?.let {
                    Text(
                        formatToolDuration(it),
                        style = HapiTypography.wholeLines(HapiTypography.code.copy(fontSize = 12.sp, lineHeight = 16.sp)),
                        color = MaterialTheme.hapi.hint,
                    )
                }
                when (tool.tool.state) {
                    ToolState.ERROR -> Pill(stringResource(R.string.chat_group_status_error), content = HapiPalette.red600, container = HapiPalette.red500.copy(alpha = 0.1f))
                    ToolState.RUNNING -> Pill(stringResource(R.string.chat_group_status_running), content = HapiPalette.sky600, container = HapiPalette.sky500.copy(alpha = 0.1f))
                    ToolState.PENDING -> Pill(stringResource(R.string.chat_group_status_pending), content = HapiPalette.amber700, container = HapiPalette.amber500.copy(alpha = 0.1f))
                }
            }
        }
    }
}

/**
 * The Codex exploration group's lines (web `codexActionLabel`): what each
 * command did — read, list, search — and to what.
 */
private fun codexActionLabels(tool: ToolCallBlock, resources: Resources): List<Pair<String, String?>> =
    getCodexCommandActions(tool).map { action ->
        when (action) {
            is CodexCommandAction.Read -> {
                val detail = safeGroupedLabelValue(action.name) ?: safeGroupedLabelValue(action.path)
                resources.getString(R.string.chat_group_codex_read) to detail?.let(::basename)
            }
            is CodexCommandAction.ListFiles ->
                resources.getString(R.string.chat_group_codex_list) to safeGroupedLabelValue(action.path)
            is CodexCommandAction.Search -> {
                val query = safeGroupedLabelValue(action.query)
                val path = safeGroupedLabelValue(action.path)
                resources.getString(R.string.chat_group_codex_search) to when {
                    query != null && path != null -> resources.getString(R.string.chat_group_codex_search_in, query, path)
                    else -> query ?: path
                }
            }
            is CodexCommandAction.Unknown -> resources.getString(R.string.chat_group_generic_command) to null
        }
    }

/** A group row's corner, as the web draws it (`rounded-[16px]`). */
internal val ToolGroupRowRadius = 16.dp

/** The row's press: the card's corner a hair inside it, so the hairline stays clean. */
internal val ToolGroupRowPressRadius = ToolGroupRowRadius - 1.dp

/** The clip the row's press is drawn inside ([ToolGroupRowPressRadius]). */
internal val ToolGroupRowPressShape = RoundedCornerShape(ToolGroupRowPressRadius)

/** An exploration line's press corner (web `rounded-lg`). */
private val ExplorationRowPressShape = RoundedCornerShape(10.dp)

private fun basename(value: String): String =
    value.replace('\\', '/').split('/').filter { it.isNotEmpty() }.lastOrNull() ?: value

/** `flex items-start gap-2 rounded-lg px-2 py-1`: "└", the action, its target. */
@Composable
private fun ExplorationRow(name: String, detail: String?, modifier: Modifier = Modifier, onClick: () -> Unit) {
    Row(
        modifier
            .fillMaxWidth()
            // The same rule the group's own rows follow: the press is rounded and
            // stays inside the row instead of painting a square over the card.
            .clip(ExplorationRowPressShape)
            .clickable(role = Role.Button, onClick = onClick)
            .padding(horizontal = 8.dp, vertical = 4.dp),
        verticalAlignment = Alignment.Top,
        horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Text("└", style = MaterialTheme.typography.bodySmall, color = MaterialTheme.hapi.hint, modifier = Modifier.padding(top = 4.dp))
        Text(
            text = name,
            style = MaterialTheme.typography.bodyMedium.copy(fontWeight = FontWeight.Medium),
            color = MaterialTheme.hapiTokens.toolCardAccent,
        )
        detail?.let {
            Text(
                text = it,
                style = MaterialTheme.typography.bodyMedium,
                color = MaterialTheme.colorScheme.onSurface,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
        }
    }
}

@Preview(showBackground = true)
@Composable
private fun ToolGroupBlockPreview() {
    HapiTheme {
        Surface {
            Column(Modifier.padding(12.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                val tools = listOf(
                    previewToolCall("g1", "Read", input = mapOf("file_path" to "web/src/chat/reducer.ts")),
                    previewToolCall("g2", "Grep", input = mapOf("pattern" to "tailRevision")),
                    previewToolCall("g3", "Bash", input = mapOf("command" to "bun test")),
                )
                val group = app.hapi.protocol.chat.buildVisibleChatBlocks(
                    tools,
                    app.hapi.protocol.chat.ToolGroupingOptions(hasMoreMessages = false),
                ).filterIsInstance<ToolGroupBlock>().first()
                ToolGroupBlockView(group, basePath = null)
            }
        }
    }
}
