package app.hapi.companion.feature.chat

import androidx.annotation.DrawableRes
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.dp
import app.hapi.companion.R
import app.hapi.companion.ui.theme.hapi
import app.hapi.protocol.chat.TeamMemberDot
import app.hapi.protocol.chat.TeamRosterModel
import app.hapi.protocol.chat.TeamTaskMark
import app.hapi.protocol.chat.rosterDot
import app.hapi.protocol.chat.rosterMark

/** Scroll cap for the expanded body: half the screen, never more than 24rem (same as the status panel). */
private val BodyMaxHeight = 384.dp

/** Dot size for a member chip status indicator. */
private val MemberDotSize = 6.dp

/**
 * Presence green for a member that is working: the same Tailwind green the
 * session list's presence badge uses for a working session (`PRESENCE_GREEN`
 * there). Red for shutdown and the neutral hint for idle come from the theme.
 */
private val MemberActiveDot = Color(0xFF34C759)

/**
 * Collapsible roster of the session's subagent team: members with live
 * status, tracked tasks with progress, and the most recent member-to-member
 * messages. Mounted only while the session carries team state; collapsed by
 * default, expands in place above the transcript. The expanded body scrolls
 * inside a height cap so a large team never squeezes the transcript out.
 */
@Composable
internal fun TeamRosterPanel(
    roster: TeamRosterModel,
    modifier: Modifier = Modifier,
) {
    var expanded by rememberSaveable { mutableStateOf(false) }

    Surface(
        modifier = modifier
            .testTag("team-roster-panel")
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
                    .clickable(role = Role.Button) { expanded = !expanded }
                    .padding(horizontal = 12.dp, vertical = 10.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Text(
                    text = stringResource(R.string.team_roster_title, roster.teamName),
                    style = MaterialTheme.typography.labelLarge,
                    color = MaterialTheme.colorScheme.onSurface,
                )
                Text(
                    text = rosterCountsLine(roster),
                    style = MaterialTheme.typography.labelSmall,
                    color = MaterialTheme.hapi.hint,
                    modifier = Modifier
                        .weight(1f)
                        .padding(start = 8.dp),
                )
                RosterChevron(expanded = expanded)
            }
            if (expanded) {
                HorizontalDivider(color = MaterialTheme.hapi.divider)
                RosterBody(roster = roster)
            }
        }
    }
}

/** Collapsed: `>`; expanded, like the tool cards and the status panel: `v` (Material Symbols, never a text glyph). */
@Composable
private fun RosterChevron(expanded: Boolean) {
    Icon(
        painterResource(if (expanded) R.drawable.ic_sym_expand_more else R.drawable.ic_sym_chevron_right),
        contentDescription = null,
        tint = MaterialTheme.hapi.hint,
        modifier = Modifier.size(16.dp),
    )
}

/** "N members (M active) · done/total tasks" summary for the collapsed header. */
@Composable
private fun rosterCountsLine(roster: TeamRosterModel): String = buildString {
    append(
        stringResource(
            if (roster.usesSingularMemberNoun) R.string.team_roster_members_one
            else R.string.team_roster_members_many,
            roster.members.size,
        )
    )
    if (roster.showsActiveMembers) {
        append(" ")
        append(stringResource(R.string.team_roster_active_members, roster.activeMemberCount))
    }
    if (roster.showsTaskProgress) {
        append(" · ")
        append(
            stringResource(
                R.string.team_roster_task_progress,
                roster.completedTaskCount,
                roster.tasks.size,
            )
        )
    }
}

/**
 * The expanded body. The hub accumulates tasks and messages without a
 * display-size limit, and ChatScreen measures this panel before its weighted
 * transcript, so an unbounded body could take the whole chat height and leave
 * the transcript nothing. The body is therefore capped (half the screen, at
 * most [BodyMaxHeight]) and scrolls vertically; the header stays put above it.
 */
@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun RosterBody(roster: TeamRosterModel) {
    val halfScreen = LocalConfiguration.current.screenHeightDp.dp * 0.5f
    Column(
        modifier = Modifier
            .testTag("team-roster-body")
            .heightIn(max = minOf(halfScreen, BodyMaxHeight))
            .verticalScroll(rememberScrollState())
            .padding(horizontal = 12.dp, vertical = 10.dp),
        verticalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        roster.description?.let { description ->
            Text(
                text = description,
                style = MaterialTheme.typography.labelMedium,
                color = MaterialTheme.hapi.hint,
            )
        }
        if (roster.members.isNotEmpty()) {
            RosterSection(title = stringResource(R.string.team_roster_members_section)) {
                FlowRow(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                    roster.members.forEach { member ->
                        MemberChip(
                            name = member.name,
                            agentType = member.agentType,
                            dot = member.rosterDot(),
                        )
                    }
                }
            }
        }
        if (roster.tasks.isNotEmpty()) {
            RosterSection(title = stringResource(R.string.team_roster_tasks_section)) {
                Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                    roster.tasks.forEach { task ->
                        TaskRow(
                            title = task.title,
                            owner = task.owner,
                            mark = task.rosterMark(),
                        )
                    }
                }
            }
        }
        if (roster.recentMessages.isNotEmpty()) {
            RosterSection(title = stringResource(R.string.team_roster_messages_section)) {
                Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                    roster.recentMessages.forEach { message ->
                        MessageRow(from = message.from, to = message.to, summary = message.summary)
                    }
                }
            }
        }
    }
}

@Composable
private fun RosterSection(title: String, content: @Composable () -> Unit) {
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

/**
 * Pill with a status dot, the member name and its optional agent type. The
 * dot follows the session list's presence badge: green while working, red
 * once shut down, neutral otherwise.
 */
@Composable
private fun MemberChip(name: String, agentType: String?, dot: TeamMemberDot) {
    val dotColor = when (dot) {
        TeamMemberDot.ACTIVE -> MemberActiveDot
        TeamMemberDot.SHUTDOWN -> MaterialTheme.colorScheme.error
        TeamMemberDot.NEUTRAL -> MaterialTheme.hapi.hint
    }
    Surface(
        shape = RoundedCornerShape(50),
        color = MaterialTheme.colorScheme.surfaceContainerHighest,
    ) {
        Row(
            modifier = Modifier.padding(horizontal = 8.dp, vertical = 3.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(4.dp),
        ) {
            Box(
                modifier = Modifier
                    .size(MemberDotSize)
                    .background(dotColor, CircleShape),
            )
            Text(
                text = name,
                style = MaterialTheme.typography.labelMedium,
                color = MaterialTheme.colorScheme.onSurface,
            )
            agentType?.let { type ->
                Text(
                    text = "($type)",
                    style = MaterialTheme.typography.labelMedium,
                    color = MaterialTheme.hapi.hint,
                )
            }
        }
    }
}

/**
 * One tracked task. Like the status panel's todo rows and the transcript's
 * Markdown, a done task is `☑` and a pending one `☐` (the house style for
 * checklists); in progress and blocked follow the transcript's
 * `ToolStatusIndicator` instead — a neutral spinner, a red symbol. The title
 * keeps its status tone; the owner is a dimmed suffix.
 */
@Composable
private fun TaskRow(title: String, owner: String?, mark: TeamTaskMark) {
    val tone = when (mark) {
        TeamTaskMark.COMPLETED -> MaterialTheme.hapi.textSecondary
        TeamTaskMark.IN_PROGRESS -> MaterialTheme.colorScheme.onSurface
        TeamTaskMark.BLOCKED -> MaterialTheme.colorScheme.error
        TeamTaskMark.PENDING -> MaterialTheme.hapi.textSecondary
    }
    val text = buildAnnotatedString {
        append(title)
        owner?.let {
            withStyle(SpanStyle(color = MaterialTheme.hapi.hint)) {
                append(" [$it]")
            }
        }
    }
    Row(verticalAlignment = Alignment.CenterVertically) {
        Box(modifier = Modifier.size(16.dp), contentAlignment = Alignment.Center) {
            when (mark) {
                TeamTaskMark.COMPLETED -> Text("☑", style = MaterialTheme.typography.bodyMedium, color = tone)
                TeamTaskMark.IN_PROGRESS -> CircularProgressIndicator(
                    modifier = Modifier.size(14.dp),
                    strokeWidth = 1.5.dp,
                    color = MaterialTheme.hapi.textSecondary,
                )
                TeamTaskMark.BLOCKED -> StatusSymbol(icon = R.drawable.ic_sym_error, tint = MaterialTheme.colorScheme.error)
                TeamTaskMark.PENDING -> Text("☐", style = MaterialTheme.typography.bodyMedium, color = tone)
            }
        }
        Text(
            text = text,
            style = MaterialTheme.typography.labelMedium,
            color = tone,
            modifier = Modifier.padding(start = 6.dp),
        )
    }
}

/** A tinted Material Symbol; decorative here, the row text carries the meaning. */
@Composable
private fun StatusSymbol(@DrawableRes icon: Int, tint: Color) {
    Icon(
        painterResource(icon),
        contentDescription = null,
        tint = tint,
        modifier = Modifier.size(16.dp),
    )
}

/** One member-to-member message: sender and recipient emphasized, body dimmed. */
@Composable
private fun MessageRow(from: String, to: String, summary: String) {
    val fg = MaterialTheme.colorScheme.onSurface
    val text = buildAnnotatedString {
        withStyle(SpanStyle(color = fg)) { append(from) }
        append(" → ")
        withStyle(SpanStyle(color = fg)) { append(to) }
        append(": ")
        append(summary)
    }
    Text(
        text = text,
        style = MaterialTheme.typography.labelSmall,
        color = MaterialTheme.hapi.hint,
    )
}
