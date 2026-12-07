package app.hapi.companion.feature.chat

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.RowScope
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.annotation.DrawableRes
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.style.TextDecoration
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import app.hapi.companion.R
import app.hapi.companion.ui.theme.hapi
import app.hapi.protocol.chat.SessionStatusData
import app.hapi.protocol.chat.SessionStatusSubagent
import app.hapi.protocol.chat.SessionSubagentState
import app.hapi.protocol.chat.ThreadGoalStatus
import app.hapi.protocol.chat.elapsedSince
import app.hapi.protocol.chat.formatCompactDuration
import kotlinx.coroutines.delay

/** Two columns once the panel is at least this wide (phone portrait stays single-column). */
private val TwoColumnMinWidth = 640.dp

/**
 * Collapsible summary of what the session is doing right now: thread goal,
 * todo snapshot, in-flight subagents and background terminals. Collapsed by
 * default; expands in place above the transcript, its body at most
 * [bodyMaxHeight] tall (scrolling beyond that). Nothing here ticks while it
 * is collapsed, and the clock only runs while a row is still moving.
 *
 * [now] supplies the wall clock the elapsed labels are measured against;
 * tests substitute a counted one. [state] holds the expansion so chat panels
 * can share one height budget ([ChatPanels]); a panel on its own keeps its own.
 */
@Composable
internal fun SessionStatusPanel(
    status: SessionStatusData,
    modifier: Modifier = Modifier,
    now: () -> Long = System::currentTimeMillis,
    state: PanelExpandState = rememberSaveable(saver = PanelExpandState.Saver) { PanelExpandState() },
    bodyMaxHeight: Dp = panelBodyMaxHeight(expandedPanels = 1),
) {
    val expanded = state.expanded
    Surface(
        modifier = modifier
            .testTag("session-status-panel")
            .fillMaxWidth()
            .padding(horizontal = 12.dp, vertical = 6.dp),
        shape = RoundedCornerShape(10.dp),
        color = MaterialTheme.colorScheme.surfaceContainerHigh,
        border = BorderStroke(1.dp, MaterialTheme.hapi.divider),
    ) {
        Column {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .clickable(role = Role.Button) { state.expanded = !state.expanded }
                    .padding(horizontal = 12.dp, vertical = 10.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Text(
                    text = stringResource(R.string.session_status_title),
                    style = MaterialTheme.typography.labelLarge,
                    color = MaterialTheme.colorScheme.onSurface,
                )
                SessionStatusChevron(expanded = expanded)
            }
            if (expanded) {
                HorizontalDivider(color = MaterialTheme.hapi.divider)
                StatusSections(
                    status = status,
                    nowMs = tickingNowMillis(status.hasLiveElapsed, now),
                    bodyMaxHeight = bodyMaxHeight,
                )
            }
        }
    }
}

/** Collapsed: `>`; expanded, like the tool cards: `v` (Material Symbols, never a text glyph). */
@Composable
private fun SessionStatusChevron(expanded: Boolean) {
    Icon(
        painterResource(if (expanded) R.drawable.ic_sym_expand_more else R.drawable.ic_sym_chevron_right),
        contentDescription = null,
        tint = MaterialTheme.hapi.hint,
        modifier = Modifier
            .padding(start = 8.dp)
            .size(16.dp),
    )
}

/**
 * The one-second clock every expanded section reads. It exists only while
 * [ticking]: composed inside the expanded branch, it starts with the current
 * time the moment the panel opens (or the first row starts moving) and is
 * torn down — coroutine included — when the panel collapses or nothing is
 * left to time.
 */
@Composable
private fun tickingNowMillis(ticking: Boolean, now: () -> Long): Long {
    val nowMs = remember { mutableLongStateOf(now()) }
    if (ticking) {
        LaunchedEffect(Unit) {
            while (true) {
                nowMs.longValue = now()
                delay(1000)
            }
        }
    }
    return nowMs.longValue
}

private enum class StatusSectionKind { GOAL, TASKS, SUBAGENTS, TERMINALS }

/** Cell of one section; tagged so tests can measure where a lone section lands. */
@Composable
private fun RowScope.StatusSectionCell(kind: StatusSectionKind, status: SessionStatusData, nowMs: Long) {
    Box(modifier = Modifier.weight(1f).testTag("session-status-${kind.name.lowercase()}")) {
        SectionContent(kind = kind, status = status, nowMs = nowMs)
    }
}

@Composable
private fun StatusSections(status: SessionStatusData, nowMs: Long, bodyMaxHeight: Dp) {
    val sections = listOfNotNull(
        StatusSectionKind.GOAL.takeIf { status.goal != null },
        StatusSectionKind.TASKS.takeIf { status.tasks.isNotEmpty() },
        StatusSectionKind.SUBAGENTS.takeIf { status.subagents.isNotEmpty() },
        StatusSectionKind.TERMINALS.takeIf {
            status.terminals.isNotEmpty() || status.undiscoveredTerminalCount > 0
        },
    )
    BoxWithConstraints(
        modifier = Modifier
            .testTag("session-status-body")
            .heightIn(max = bodyMaxHeight)
            .verticalScroll(rememberScrollState()),
    ) {
        val twoColumns = maxWidth >= TwoColumnMinWidth
        val rows: List<List<StatusSectionKind>> = if (twoColumns) {
            sections.chunked(2)
        } else {
            sections.map { listOf(it) }
        }
        Column(
            modifier = Modifier.padding(horizontal = 12.dp, vertical = 10.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            rows.forEach { row ->
                Row(horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                    row.forEach { kind ->
                        StatusSectionCell(kind = kind, status = status, nowMs = nowMs)
                    }
                    // In two columns a lone trailing section keeps to its
                    // half, like the last cell of a flowing grid. In one
                    // column every section is a lone row and spans the width.
                    if (twoColumns && row.size == 1) {
                        Box(modifier = Modifier.weight(1f))
                    }
                }
            }
        }
    }
}
@Composable
private fun SectionContent(kind: StatusSectionKind, status: SessionStatusData, nowMs: Long) {
    when (kind) {
        StatusSectionKind.GOAL -> status.goal?.let { goal ->
            Section(title = stringResource(R.string.session_status_goal)) {
                Text(
                    text = goal.objective,
                    style = MaterialTheme.typography.bodyMedium,
                    color = MaterialTheme.colorScheme.onSurface,
                )
                val used = if (goal.timeUsedSeconds > 0) {
                    " · " + formatCompactDuration(goal.timeUsedSeconds * 1000)
                } else {
                    ""
                }
                Text(
                    text = goalStatusLabel(goal.status) + used,
                    style = MaterialTheme.typography.labelMedium,
                    color = MaterialTheme.hapi.hint,
                    modifier = Modifier.padding(top = 2.dp),
                )
            }
        }

        StatusSectionKind.TASKS -> Section(
            title = stringResource(R.string.session_status_tasks) +
                " · ${status.tasks.count { it.status == "completed" }}/${status.tasks.size}",
        ) {
            Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                status.tasks.forEach { task ->
                    TaskRow(text = task.content, status = task.status)
                }
            }
        }

        StatusSectionKind.SUBAGENTS -> Section(title = stringResource(R.string.session_status_subagents)) {
            Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                status.subagents.forEach { subagent ->
                    SubagentRow(subagent = subagent, nowMs = nowMs)
                }
            }
        }

        StatusSectionKind.TERMINALS -> Section(title = stringResource(R.string.session_status_terminals)) {
            Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                status.terminals.forEach { terminal ->
                    TerminalRow(
                        command = terminal.command,
                        secondLine = listOfNotNull(
                            terminal.cwd,
                            elapsedSince(terminal.startedAt, nowMs),
                        ).joinToString(" · "),
                    )
                }
                if (status.undiscoveredTerminalCount > 0) {
                    Text(
                        text = stringResource(
                            R.string.session_status_terminals_unavailable,
                            status.undiscoveredTerminalCount,
                        ),
                        style = MaterialTheme.typography.labelMedium,
                        color = MaterialTheme.hapi.hint,
                    )
                    if (status.possibleTerminalCommands.isNotEmpty()) {
                        Column {
                            Text(
                                text = stringResource(R.string.session_status_terminals_possible),
                                style = MaterialTheme.typography.labelSmall,
                                color = MaterialTheme.hapi.hint,
                            )
                            status.possibleTerminalCommands.forEach { command ->
                                Text(
                                    text = command,
                                    style = MaterialTheme.typography.labelSmall,
                                    fontFamily = FontFamily.Monospace,
                                    color = MaterialTheme.colorScheme.onSurface,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis,
                                )
                            }
                        }
                    }
                }
            }
        }
    }
}

/** Localized goal status label; unknown statuses fall back to the raw value. */
@Composable
private fun goalStatusLabel(status: String): String = when (status) {
    ThreadGoalStatus.ACTIVE -> stringResource(R.string.session_status_goal_active)
    ThreadGoalStatus.PAUSED -> stringResource(R.string.session_status_goal_paused)
    ThreadGoalStatus.BUDGET_LIMITED -> stringResource(R.string.session_status_goal_budget_limited)
    ThreadGoalStatus.USAGE_LIMITED -> stringResource(R.string.session_status_goal_usage_limited)
    ThreadGoalStatus.BLOCKED -> stringResource(R.string.session_status_goal_blocked)
    ThreadGoalStatus.COMPLETE -> stringResource(R.string.session_status_goal_complete)
    else -> status
}

@Composable
private fun Section(title: String, content: @Composable () -> Unit) {
    Column {
        Text(
            text = title,
            style = MaterialTheme.typography.labelSmall,
            color = MaterialTheme.hapi.hint,
        )
        Column(modifier = Modifier.padding(top = 4.dp)) {
            content()
        }
    }
}

/** One todo: a checked box once done, a neutral spinner while in progress, an empty box otherwise. */
@Composable
private fun TaskRow(text: String, status: String) {
    val completed = status == "completed"
    val inProgress = status == "in_progress"
    val tone = if (completed) MaterialTheme.hapi.textSecondary else MaterialTheme.colorScheme.onSurface
    val trimmed = text.trim()
    Row {
        Box(modifier = Modifier.size(16.dp), contentAlignment = Alignment.Center) {
            when {
                completed -> Text("☑", style = MaterialTheme.typography.bodyMedium, color = tone)
                inProgress -> CircularProgressIndicator(
                    modifier = Modifier.size(14.dp),
                    strokeWidth = 1.5.dp,
                    color = MaterialTheme.hapi.textSecondary,
                )
                else -> Text("☐", style = MaterialTheme.typography.bodyMedium, color = tone)
            }
        }
        Text(
            text = trimmed.ifEmpty { stringResource(R.string.session_status_task_empty) },
            style = MaterialTheme.typography.bodyMedium,
            color = tone,
            textDecoration = if (completed) TextDecoration.LineThrough else null,
            modifier = Modifier.padding(start = 6.dp),
        )
    }
}

@Composable
private fun SubagentRow(subagent: SessionStatusSubagent, nowMs: Long) {
    val label = when (subagent.state) {
        SessionSubagentState.ERROR -> stringResource(R.string.session_status_subagent_error)
        SessionSubagentState.WAITING -> stringResource(R.string.session_status_subagent_waiting)
        else -> stringResource(R.string.session_status_subagent_running)
    }
    val elapsed = elapsedSince(subagent.startedAt, subagent.endedAt ?: nowMs)
    Column {
        Row(verticalAlignment = Alignment.Top) {
            Box(modifier = Modifier.size(16.dp), contentAlignment = Alignment.Center) {
                // Same vocabulary as the tool cards: a neutral spinner while
                // running, an amber hourglass while someone else is expected
                // to act, a red symbol once it failed.
                when (subagent.state) {
                    SessionSubagentState.ERROR -> StatusSymbol(
                        icon = R.drawable.ic_sym_error,
                        tint = MaterialTheme.colorScheme.error,
                        label = label,
                    )
                    SessionSubagentState.WAITING -> StatusSymbol(
                        icon = R.drawable.ic_sym_hourglass_empty,
                        tint = MaterialTheme.hapi.warning,
                        label = label,
                    )
                    else -> CircularProgressIndicator(
                        modifier = Modifier.size(14.dp),
                        strokeWidth = 1.5.dp,
                        color = MaterialTheme.hapi.textSecondary,
                    )
                }
            }
            Text(
                text = subagent.title,
                style = MaterialTheme.typography.bodyMedium,
                color = MaterialTheme.colorScheme.onSurface,
                modifier = Modifier
                    .weight(1f)
                    .padding(start = 6.dp),
            )
            Text(
                text = label + (elapsed?.let { " · $it" } ?: ""),
                style = MaterialTheme.typography.labelMedium,
                color = when (subagent.state) {
                    SessionSubagentState.ERROR -> MaterialTheme.colorScheme.error
                    SessionSubagentState.WAITING -> MaterialTheme.hapi.warning
                    else -> MaterialTheme.hapi.textSecondary
                },
                modifier = Modifier.padding(start = 8.dp),
            )
        }
        subagent.detail?.let { detail ->
            Text(
                text = detail,
                style = MaterialTheme.typography.labelMedium,
                color = MaterialTheme.hapi.hint,
                modifier = Modifier.padding(start = 14.dp, top = 1.dp),
            )
        }
    }
}

/** A tinted Material Symbol that names its meaning to accessibility services. */
@Composable
private fun StatusSymbol(@DrawableRes icon: Int, tint: Color, label: String) {
    Icon(
        painterResource(icon),
        contentDescription = label,
        tint = tint,
        modifier = Modifier.size(16.dp),
    )
}

@Composable
private fun TerminalRow(command: String, secondLine: String?) {
    Column {
        Text(
            text = command,
            style = MaterialTheme.typography.labelMedium,
            fontFamily = FontFamily.Monospace,
            color = MaterialTheme.colorScheme.onSurface,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
        )
        if (secondLine != null && secondLine.isNotEmpty()) {
            Text(
                text = secondLine,
                style = MaterialTheme.typography.labelSmall,
                color = MaterialTheme.hapi.hint,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
        }
    }
}
