package app.hapi.companion.feature.chat

import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.tween
import androidx.compose.animation.expandVertically
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.shrinkVertically
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.selection.toggleable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.wrapContentWidth
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.MaterialTheme
import app.hapi.companion.ui.components.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.rotate
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.platform.LocalWindowInfo
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import app.hapi.companion.R
import app.hapi.companion.ui.theme.HapiPalette
import app.hapi.companion.ui.theme.HapiTypography
import app.hapi.companion.ui.theme.hapi
import app.hapi.companion.ui.theme.hapiTokens
import app.hapi.companion.feature.chat.blocks.ChecklistItem
import app.hapi.companion.feature.chat.blocks.ChecklistList
import app.hapi.companion.feature.chat.blocks.ChecklistState
import app.hapi.protocol.chat.formatDuration
import app.hapi.protocol.chat.SessionStatusData
import app.hapi.protocol.chat.SessionStatusSubagent
import app.hapi.protocol.chat.SessionSubagentState
import app.hapi.protocol.chat.ThreadGoalStatus
import app.hapi.protocol.chat.elapsedSince
import kotlinx.coroutines.delay

/** Live-state tone for still-running rows (the web's `text-emerald-600`). */
private val RunningTone = HapiPalette.emerald600

/** Live-state tone for rows blocked on someone else (the web's `text-amber-600`). */
private val WaitingTone = HapiPalette.amber600

/** The summary's `▼`: `text-[10px]` on the line height it inherits (4/3). */
private val MarkerStyle = HapiTypography.wholeLines(TextStyle(fontSize = 10.sp, lineHeight = (40f / 3).sp))

/** A section's heading: `mb-1 text-[11px] font-semibold uppercase tracking-wide text-[hint]` on the 1.5 line a bare `text-[11px]` inherits. */
private val HeadingStyle = HapiTypography.wholeLines(
    TextStyle(fontSize = 11.sp, lineHeight = 16.5.sp, fontWeight = FontWeight.SemiBold, letterSpacing = 0.275.sp),
)

/** Two columns once the panel is at least this wide (phone portrait stays single-column). */
private val TwoColumnMinWidth = 640.dp

/** Scroll cap for the expanded body: half the window, never more than 24rem (`max-h-[min(50dvh,24rem)]`). */
private val BodyMaxHeight = 384.dp

/**
 * Collapsible summary of what the session is doing right now: thread goal,
 * todo snapshot, in-flight subagents and background terminals. Collapsed by
 * default; expands in place above the transcript. The clock only ticks while
 * at least one row is still moving.
 *
 * Drawn as the web's `SessionStatusPanel`: a box 12px in from the sides and
 * the top (`mx-3 mt-3`), 6px corners, a hairline border on the subtle
 * background; its one line, 12px in and 8px under, reads "Session status" at
 * 12/16 semibold with a 10px `▼` in the hint color at the other end that
 * turns over once open; under a rule, the sections 12px in, 10px under and
 * 12px apart, each under an 11px semibold upper-case heading in the hint
 * color.
 */
@Composable
internal fun SessionStatusPanel(
    status: SessionStatusData,
    modifier: Modifier = Modifier,
) {
    // A fold of its own, kept across the status updates that arrive while it is
    // open (and across a rotation): every update is a new `status`, and a fold
    // that reset with it would slam shut under the reader's finger.
    var expanded by rememberSaveable { mutableStateOf(false) }
    val fold = animateFloatAsState(
        targetValue = if (expanded) 1f else 0f,
        animationSpec = tween(durationMillis = StatusFoldMillis),
        label = "session-status-fold",
    )

    val tokens = MaterialTheme.hapiTokens
    // The border takes a pixel of the box, as a CSS border does.
    val shape = RoundedCornerShape(6.dp)
    val foldState = stringResource(
        if (expanded) R.string.chat_reasoning_state_expanded else R.string.chat_reasoning_state_collapsed,
    )
    Column(
        modifier = modifier
            .fillMaxWidth()
            .testTag("session-status-panel")
            .padding(start = 12.dp, end = 12.dp, top = 12.dp)
            .clip(shape)
            .background(tokens.subtleBg)
            .border(1.dp, tokens.border, shape)
            .padding(1.dp),
    ) {
        // web: `flex items-center gap-2 px-3 py-2 text-xs font-semibold text-[fg]`.
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .toggleable(
                    value = expanded,
                    role = Role.Button,
                    onValueChange = { expanded = it },
                )
                .semantics { stateDescription = foldState }
                .testTag("session-status-toggle")
                .padding(horizontal = 12.dp, vertical = 8.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Text(
                text = stringResource(R.string.session_status_title),
                style = HapiTypography.wholeLines(MaterialTheme.typography.bodySmall.copy(fontWeight = FontWeight.SemiBold)),
                color = tokens.fg,
            )
            // web: `ml-auto text-[10px] text-[hint]`, turned over once open. The
            // turn is animated with the fold, so the two read as one motion.
            Text(
                text = "▼",
                style = MarkerStyle,
                color = MaterialTheme.hapi.hint,
                modifier = Modifier
                    .weight(1f)
                    .wrapContentWidth(Alignment.End)
                    .rotate(fold.value * 180f),
            )
        }
        // The body is animated open, not swapped in: an `if` here made the box
        // jump by its whole height in one frame — the thread below it, and the
        // reader's place in it, with it — and re-composed every row of the body
        // from nothing on each toggle. `AnimatedVisibility` keeps the body
        // composed on the way in and out, so the sections keep their state and
        // the height grows with the gesture.
        AnimatedVisibility(
            visible = expanded,
            enter = expandVertically(
                animationSpec = tween(durationMillis = StatusFoldMillis),
                expandFrom = Alignment.Top,
            ) + fadeIn(animationSpec = tween(durationMillis = StatusFoldMillis / 2)),
            exit = shrinkVertically(
                animationSpec = tween(durationMillis = StatusFoldMillis),
                shrinkTowards = Alignment.Top,
            ) + fadeOut(animationSpec = tween(durationMillis = StatusFoldMillis / 2)),
        ) {
            Column(Modifier.testTag("session-status-body")) {
                HorizontalDivider(color = tokens.border)
                StatusSections(status = status)
            }
        }
    }
}

/** How long the fold takes to open or close: one gesture, no more. */
internal const val StatusFoldMillis = 180

/**
 * One-second clock shared by every elapsed label; stands still (and costs
 * nothing) while no row is live.
 *
 * Read from inside the open body only: while the fold is closed there is
 * nothing on screen reading a clock, and a panel that recomposed itself once a
 * second behind a closed fold would be the reason a scrolled conversation is
 * never quite still.
 */
@Composable
private fun rememberNowMillis(hasLiveElapsed: Boolean): Long {
    var nowMs by remember { mutableLongStateOf(System.currentTimeMillis()) }
    if (hasLiveElapsed) {
        LaunchedEffect(Unit) {
            while (true) {
                delay(1000)
                nowMs = System.currentTimeMillis()
            }
        }
    }
    return nowMs
}

private enum class StatusSectionKind { GOAL, TASKS, SUBAGENTS, TERMINALS }

@Composable
private fun StatusSections(status: SessionStatusData) {
    val nowMs = rememberNowMillis(status.hasLiveElapsed)
    val sections = remember(status) {
        listOfNotNull(
            StatusSectionKind.GOAL.takeIf { status.goal != null },
            StatusSectionKind.TASKS.takeIf { status.tasks.isNotEmpty() },
            StatusSectionKind.SUBAGENTS.takeIf { status.subagents.isNotEmpty() },
            StatusSectionKind.TERMINALS.takeIf {
                status.terminals.isNotEmpty() || status.undiscoveredTerminalCount > 0
            },
        )
    }
    val halfWindow = with(LocalDensity.current) { LocalWindowInfo.current.containerSize.height.toDp() } * 0.5f

    BoxWithConstraints(
        modifier = Modifier
            .heightIn(max = minOf(halfWindow, BodyMaxHeight))
            .verticalScroll(rememberScrollState()),
    ) {
        val rows: List<List<StatusSectionKind>> = if (maxWidth >= TwoColumnMinWidth) {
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
                        Box(modifier = Modifier.weight(1f)) {
                            SectionContent(kind = kind, status = status, nowMs = nowMs)
                        }
                    }
                    // A lone trailing section still spans only its half, like
                    // the last cell of a flowing grid.
                    if (row.size == 1 && sections.size > 1) {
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
                    " · " + formatDuration(goal.timeUsedSeconds * 1000)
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
            // The same list the to-do and plan cards draw (web `ChecklistList`).
            ChecklistList(
                items = status.tasks.map { task ->
                    ChecklistItem(
                        state = when (task.status) {
                            "completed" -> ChecklistState.DONE
                            "in_progress" -> ChecklistState.IN_PROGRESS
                            else -> ChecklistState.PENDING
                        },
                        text = task.content.ifEmpty { stringResource(R.string.session_status_task_empty) },
                    )
                },
            )
        }

        // web: `flex flex-col gap-1.5`.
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

/** web: `<section class="min-w-0">` under an `h3` of `mb-1 text-[11px] font-semibold uppercase tracking-wide text-[hint]`. */
@Composable
private fun Section(title: String, content: @Composable () -> Unit) {
    Column {
        Text(text = title.uppercase(), style = HeadingStyle, color = MaterialTheme.hapi.hint)
        Column(modifier = Modifier.padding(top = 4.dp)) {
            content()
        }
    }
}

@Composable
private fun SubagentRow(subagent: SessionStatusSubagent, nowMs: Long) {
    val tone = when (subagent.state) {
        SessionSubagentState.ERROR -> HapiPalette.red600
        SessionSubagentState.WAITING -> WaitingTone
        else -> RunningTone
    }
    val label = when (subagent.state) {
        SessionSubagentState.ERROR -> stringResource(R.string.session_status_subagent_error)
        SessionSubagentState.WAITING -> stringResource(R.string.session_status_subagent_waiting)
        else -> stringResource(R.string.session_status_subagent_running)
    }
    val elapsed = elapsedSince(subagent.startedAt, subagent.endedAt ?: nowMs)
    Column {
        // web: `flex min-w-0 items-baseline gap-1.5`: the dot and the state
        // `text-xs` in the tone, the title `text-sm` in the foreground color.
        Row(verticalAlignment = Alignment.Top) {
            Text("●", style = MaterialTheme.typography.labelMedium, color = tone)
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
                color = tone,
                modifier = Modifier.padding(start = 6.dp),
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
