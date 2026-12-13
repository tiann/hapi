package app.hapi.companion.feature.chat.blocks

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import app.hapi.companion.ui.components.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.rotate
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.semantics.testTag
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.tooling.preview.Preview
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import app.hapi.companion.R
import app.hapi.companion.feature.chat.LocalChatInteractions
import app.hapi.companion.feature.chat.rememberMessageTimestamp
import app.hapi.companion.ui.components.FitCentered
import app.hapi.companion.ui.components.FlexRow
import app.hapi.companion.ui.components.HapiIcons
import app.hapi.companion.ui.markdown.Markdown
import app.hapi.companion.ui.theme.HapiTheme
import app.hapi.companion.ui.theme.HapiTypography
import app.hapi.companion.ui.theme.hapi
import app.hapi.companion.ui.theme.hapiTokens
import app.hapi.protocol.chat.AgentEvent
import app.hapi.protocol.chat.GoalResult
import app.hapi.protocol.chat.GoalTokenBudget
import app.hapi.protocol.chat.parseGoalToolResult
import app.hapi.protocol.wire.HapiJson
import app.hapi.protocol.chat.AgentEventBlock
import app.hapi.protocol.chat.getCompactionPresentation
import app.hapi.protocol.chat.getEventPresentation
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive

/**
 * The `'event'` family (ready / limits / compaction / switch / errors / turn
 * duration / …), drawn as the web draws it (`HappySystemMessage`): a
 * compaction with a summary or token facts is the `CompactSummaryCard`,
 * anything else is the one centred status line. Wording comes
 * from the shared protocol presentation (`getEventPresentation`),
 * the web `chat/presentation.ts` port), and its icon is an emoji the web shows
 * as-is — so does this, in the system's emoji font.
 */
/**
 * A time inside a 12/16 line, as the web's `MessageTimestamp` without
 * `leading-none` is (`text-[10px]` under `text-xs`): 10px type on a line of
 * 10 × 4/3, and narrow enough to wrap when the row is tight.
 */
private val lineTime = HapiTypography.wholeLines(
    HapiTypography.caption.copy(fontSize = 10.sp, lineHeight = (40f / 3).sp, fontFeatureSettings = "tnum"),
)

/**
 * Web `parseGoalStatusMessage` (`ToolCard/goalTools.ts`): the shared Codex
 * `/goal` command emits a standalone status message whose only key is
 * `goal` — `{"goal": {…}}`, `{"goal": null}` for "no goal any more".
 *
 * Only that one document is a goal card: a message with any other key, and a
 * message that does not parse at all, is not one — the event draws its ordinary
 * status line instead (P6s). The snapshot's own rules (objective + status,
 * `phase` accepted as an alias, numbers only when they are non-negative) are
 * the shared parser's, so the card and the `/goal` tool card can never
 * disagree about a snapshot.
 */
internal fun parseGoalStatusMessage(message: String): GoalResult? {
    val trimmed = message.trim()
    if (!trimmed.startsWith("{")) return null
    val parsed = runCatching { HapiJson.parseToJsonElement(trimmed) }.getOrNull() as? JsonObject ?: return null
    if (parsed.keys.size != 1 || !parsed.containsKey("goal")) return null
    return parseGoalToolResult(parsed)
}

/** The stand-in line a goal message that would not parse keeps: the event's own words (`getEventPresentation`). */
internal fun goalStatusText(event: AgentEvent): String? =
    (event as? AgentEvent.Message)?.message

/**
 * The goal status card (P6s, web `SystemMessage.tsx`'s goal branch +
 * `GoalSummary` on the inline surface): the status pill beside the objective,
 * the usage line, and the raw JSON behind its own fold. The words are the ones
 * the `/goal` tool card already says, so the two read alike.
 */
@Composable
private fun GoalStatusCard(block: AgentEventBlock, result: GoalResult, raw: String) {
    var expanded by rememberSaveable(block.id) { mutableStateOf(false) }
    val tokens = MaterialTheme.hapiTokens
    val hint = MaterialTheme.hapi.hint
    val body = HapiTypography.wholeLines(MaterialTheme.typography.bodySmall)
    // web: a message padded 4px above and below, the card at most 92% wide,
    // `rounded-[20px] bg-[var(--app-tool-card-bg)] p-3`.
    Box(modifier = Modifier.fillMaxWidth().padding(vertical = 4.dp), contentAlignment = Alignment.Center) {
        Surface(
            modifier = Modifier.fillMaxWidth(0.92f).testTag("goal-status-card-${block.id}"),
            shape = RoundedCornerShape(20.dp),
            color = tokens.toolCardBg,
        ) {
            Column(Modifier.padding(12.dp)) {
                // "Goal" · the time (web: a 14px medium line, the stamp 10px under it).
                Row(
                    modifier = Modifier.fillMaxWidth().padding(bottom = 8.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    Text(
                        text = stringResource(R.string.session_status_goal),
                        style = body.copy(fontWeight = FontWeight.Medium),
                        color = tokens.fg,
                    )
                    Text(
                        text = rememberMessageTimestamp(block.createdAt),
                        style = lineTime,
                        color = hint,
                    )
                }
                GoalInlineSummary(result)
                // The raw JSON, folded away: a status message is read for its
                // words, the document is what an operator checks it against.
                Box(
                    Modifier
                        .padding(top = 12.dp)
                        .fillMaxWidth()
                        .clickable(role = Role.Button) { expanded = !expanded }
                        .testTag("goal-status-raw-toggle-${block.id}"),
                ) {
                    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(4.dp)) {
                        Icon(
                            imageVector = HapiIcons.ChevronDown,
                            contentDescription = null,
                            tint = hint,
                            modifier = Modifier.size(12.dp).rotate(if (expanded) 180f else 0f),
                        )
                        Text(stringResource(R.string.tool_goal_raw), style = body, color = hint)
                    }
                }
                if (expanded) {
                    Markdown(
                        text = "```json\n" + raw + "\n```",
                        modifier = Modifier.padding(top = 4.dp).testTag("goal-status-raw-${block.id}"),
                    )
                }
            }
        }
    }
}

/** Web `GoalSummary` on the inline surface: the status word, the objective, and what the goal used. */
@Composable
private fun GoalInlineSummary(result: GoalResult) {
    val tokens = MaterialTheme.hapiTokens
    val hint = MaterialTheme.hapi.hint
    if (result is GoalResult.Empty) {
        Text(stringResource(R.string.tool_goal_empty), style = MaterialTheme.typography.bodyMedium, color = hint)
        return
    }
    val goal = (result as GoalResult.Goal).goal
    val locale = LocalConfiguration.current.locales[0] ?: java.util.Locale.getDefault()
    val budget = (goal.tokenBudget as? GoalTokenBudget.Limited)?.tokens
    val numbers = buildList {
        goal.tokensUsed?.let { used ->
            add(
                stringResource(
                    R.string.tool_goal_tokens,
                    if (budget != null) {
                        "${java.text.NumberFormat.getIntegerInstance(locale).format(used)} / " +
                            java.text.NumberFormat.getIntegerInstance(locale).format(budget)
                    } else {
                        java.text.NumberFormat.getIntegerInstance(locale).format(used)
                    },
                ),
            )
        } ?: budget?.let {
            add(stringResource(R.string.tool_goal_budget, java.text.NumberFormat.getIntegerInstance(locale).format(it)))
        }
        if (goal.tokenBudget is GoalTokenBudget.Unlimited) add(stringResource(R.string.tool_goal_unlimited))
        goal.timeUsedSeconds?.let { seconds -> add(formatGoalDuration(seconds * 1000L)) }
    }
    Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
        Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
            // `max-w-[45%] shrink-0 … rounded-full px-2 py-0.5 text-[11px] font-medium`
            Text(
                text = goalStatusWord(goal.status),
                style = MaterialTheme.typography.labelSmall.copy(fontWeight = FontWeight.Medium),
                color = hint,
                modifier = Modifier
                    .widthIn(max = 130.dp)
                    .background(tokens.subtleBg, RoundedCornerShape(50))
                    .padding(horizontal = 8.dp, vertical = 2.dp)
                    .testTag("goal-status-word"),
            )
            Text(
                text = goal.objective,
                style = MaterialTheme.typography.bodyMedium,
                color = tokens.fg,
                modifier = Modifier.weight(1f).testTag("goal-status-objective"),
            )
        }
        if (numbers.isNotEmpty()) {
            FlowRow(
                horizontalArrangement = Arrangement.spacedBy(12.dp),
                modifier = Modifier.testTag("goal-status-numbers"),
            ) {
                numbers.forEach { Text(it, style = MaterialTheme.typography.labelMedium, color = hint) }
            }
        }
    }
}

/** The status word the app already says for a goal (`session.status.goal.*`), the raw status for anything else. */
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

/** Web `formatDuration`'s plain form: minutes and seconds of a used time. */
private fun formatGoalDuration(ms: Long): String {
    val totalSeconds = ms / 1000
    if (totalSeconds < 60) return "${totalSeconds}s"
    val minutes = totalSeconds / 60
    val seconds = totalSeconds % 60
    return if (seconds == 0L) "${minutes}m" else "${minutes}m ${seconds}s"
}

@Composable
fun AgentEventBlockView(block: AgentEventBlock, modifier: Modifier = Modifier) {
    val compact = remember(block) { getCompactionPresentation(block.event) }
    if (compact != null && (compact.hasSummary || compact.tokenDelta != null)) {
        var expanded by rememberSaveable(block.id) { mutableStateOf(false) }
        val interactions = LocalChatInteractions.current
        LaunchedEffect(block.id, expanded) {
            if (expanded) interactions?.ensureFullMessage?.invoke(block.id)
        }
        val hint = MaterialTheme.hapi.hint
        val tokens = MaterialTheme.hapiTokens
        // (Lines whole, as the web's 16px line boxes are.)
        val body = HapiTypography.wholeLines(MaterialTheme.typography.bodySmall)
        // A message is padded 4px above and below; the card is a block at most
        // 92% of the row wide, centred: `mx-auto max-w-[92%] rounded-lg border
        // border-[app-border] bg-[app-subtle-bg] px-3 py-2`.
        Box(modifier.fillMaxWidth().padding(vertical = 4.dp), contentAlignment = Alignment.Center) {
            // The border is drawn outside the padding, as a CSS border takes
            // a pixel of the box: 1px, then the 12px of `px-3 py-2`.
            Surface(
                modifier = Modifier
                    .fillMaxWidth(0.92f)
                    .border(1.dp, tokens.border, RoundedCornerShape(8.dp))
                    .testTag("compaction-card-${block.id}"),
                shape = RoundedCornerShape(8.dp),
                color = tokens.subtleBg,
            ) {
                Box(Modifier.padding(1.dp)) {
                Column(Modifier.padding(start = 12.dp, end = 12.dp, bottom = 8.dp)) {
                    // The header is a button when there is a summary to open —
                    // the header alone (web: the `button` is the flex row, the
                    // summary under it is not part of it); its 8px of padding
                    // above is in the button's reach, since the row can be one
                    // 16px line.
                    // What TalkBack says of the fold: the app's own words, so
                    // it is said in the reader's language (P6f; it was the
                    // English "Expanded"/"Collapsed" for every locale).
                    val foldState = stringResource(
                        if (expanded) R.string.chat_reasoning_state_expanded else R.string.chat_reasoning_state_collapsed,
                    )
                    val header = if (compact.hasSummary) {
                        Modifier
                            .clickable(role = Role.Button) { expanded = !expanded }
                            .semantics { stateDescription = foldState }
                            .testTag("compaction-header-${block.id}")
                    } else {
                        Modifier.testTag("compaction-header-${block.id}")
                    }
                    Box(
                        Modifier
                            .fillMaxWidth()
                            .then(header)
                            .padding(top = 8.dp),
                    ) {
                        // 📦, "Context compacted" in medium, "· <delta>", the time
                        // and — when there is a summary — a chevron at the far
                        // end that turns around once the summary is open.
                        FlexRow(Modifier.fillMaxWidth(), gap = 6.dp, fill = true) {
                            StatusEmoji("\uD83D\uDCE6", Modifier.noShrink())
                            Text("Context compacted", style = body.copy(fontWeight = FontWeight.Medium), color = hint)
                            compact.tokenDelta?.let { Text("· $it", style = body, color = hint) }
                            Text(
                                text = rememberMessageTimestamp(block.createdAt),
                                style = lineTime,
                                color = hint,
                            )
                            if (compact.hasSummary) Icon(
                                imageVector = HapiIcons.ChevronDown,
                                contentDescription = null,
                                tint = hint,
                                modifier = Modifier
                                    .noShrink()
                                    .autoStart()
                                    .size(14.dp)
                                    .rotate(if (expanded) 180f else 0f)
                                    // (Drawn, not read: a tag is the node's one property.)
                                    .clearAndSetSemantics { this.testTag = "compaction-chevron" },
                            )
                        }
                    }
                    if (compact.hasSummary && expanded) Markdown(
                        text = compact.summary,
                        // web: `max-h-96 overflow-y-auto pr-1`.
                        modifier = Modifier
                            .fillMaxWidth()
                            .heightIn(max = 384.dp)
                            .verticalScroll(rememberScrollState())
                            .padding(end = 4.dp)
                            .testTag("compaction-summary-${block.id}"),
                    )
                }
            }
        }
        }
        return
    }
    // Web `SystemMessage.tsx`: a `message` event whose words are the /goal
    // status document is the goal card; anything else — including one that
    // would not parse — keeps the status line below.
    val goal = remember(block) {
        val text = goalStatusText(block.event) ?: return@remember null
        parseGoalStatusMessage(text)
    }
    if (goal != null) {
        GoalStatusCard(block, goal, goalStatusText(block.event).orEmpty())
        return
    }
    val presentation = remember(block) { getEventPresentation(block.event) }
    val hint = MaterialTheme.hapi.hint
    val body = HapiTypography.wholeLines(MaterialTheme.typography.bodySmall)
    val time = lineTime
    // web `SystemStatusLine`: a message padded 4px above and below, its line
    // centred and at most 92% of the row wide — `mx-auto w-fit max-w-[92%] px-2
    // text-center text-xs text-[app-hint] opacity-80` — one flex row of the
    // event's emoji, the text 4px on, the time (`inline-flex items-center
    // gap-1`). A long text wraps inside its own box; the emoji and the time
    // keep their width either way.
    Box(
        modifier
            .fillMaxWidth()
            .padding(vertical = 4.dp),
        contentAlignment = Alignment.Center,
    ) {
        FitCentered {
            FlexRow(
                modifier = Modifier.padding(horizontal = 8.dp).alpha(0.8f),
                gap = 4.dp,
            ) {
                presentation.icon?.let { StatusEmoji(it, Modifier.noShrink()) }
                Text(text = presentation.text, style = body, color = hint, textAlign = TextAlign.Center)
                // web `MessageTimestamp`: the event's own time, 10px on a 13.3px
                // line; a time with its date in it wraps when the row is tight.
                Text(
                    text = rememberMessageTimestamp(block.createdAt), style = time, color = hint,
                    modifier = Modifier.testTag("status-time"),
                )
            }
        }
    }
}

private fun previewEvent(vararg pairs: Pair<String, String>): AgentEvent =
    AgentEvent.of(JsonObject(pairs.associate { (k, v) -> k to JsonPrimitive(v) }))

@Preview(showBackground = true)
@Composable
private fun AgentEventBlockPreview() {
    HapiTheme {
        Surface {
            Column(modifier = Modifier.padding(vertical = 8.dp)) {
                listOf(
                    previewEvent("type" to "switch", "mode" to "remote"),
                    previewEvent("type" to "compact"),
                    previewEvent("type" to "error", "message" to "Agent process exited unexpectedly"),
                    previewEvent("type" to "title-changed", "title" to "Pagination fix"),
                ).forEachIndexed { index, event ->
                    AgentEventBlockView(
                        AgentEventBlock(
                            id = "e$index",
                            createdAt = 0,
                            invokedAt = null,
                            event = event,
                            meta = null,
                        ),
                    )
                }
            }
        }
    }
}

/**
 * An event's emoji as the web shows it: in a 15px box of a 12px line (the
 * system emoji font draws larger than the web's at the same size, so it is
 * drawn a little smaller), and not part of the line's text.
 */
@Composable
private fun StatusEmoji(emoji: String, modifier: Modifier = Modifier) {
    Text(
        text = emoji,
        style = HapiTypography.wholeLines(MaterialTheme.typography.bodySmall.copy(fontSize = 11.sp)),
        color = MaterialTheme.hapi.hint,
        textAlign = TextAlign.Center,
        // (Drawn, not read: a tag is the node's one property.)
        modifier = modifier.width(15.dp).clearAndSetSemantics { this.testTag = "status-emoji" },
    )
}
