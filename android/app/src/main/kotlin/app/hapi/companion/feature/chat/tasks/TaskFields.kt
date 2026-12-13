package app.hapi.companion.feature.chat.tasks

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxScope
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.MaterialTheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.key
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.StrokeJoin
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import app.hapi.companion.R
import app.hapi.companion.feature.chat.TaskIconButton
import app.hapi.companion.feature.chat.TaskTextButton
import app.hapi.companion.feature.chat.TaskIntervalUnit
import app.hapi.companion.feature.chat.composer.ScheduleSend
import app.hapi.companion.feature.chat.countText
import app.hapi.companion.feature.chat.describeIntervalMs
import app.hapi.companion.ui.components.HapiBareSelect
import app.hapi.companion.ui.components.HapiIcons
import app.hapi.companion.ui.components.Text
import app.hapi.companion.ui.components.shape
import app.hapi.companion.ui.components.spec
import app.hapi.companion.ui.components.webIcon
import app.hapi.companion.ui.theme.HapiTypography
import app.hapi.companion.ui.theme.hapiTokens
import app.hapi.protocol.wire.SessionTaskLimits
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive

/*
 * The fields of the task forms (web `components/AssistantChat/SessionTaskFields.tsx`), as the
 * clock panel's Repeat and Queue forms and the task row's editor use them. Measurements are
 * the web's own on a phone 412 wide (`webref/taskforms-shoot.cjs`).
 */

/** The web's `text-xs` line, 12px of text in a 16px box: labels, hints, the small buttons' words. */
internal val taskLineStyle: androidx.compose.ui.text.TextStyle = HapiTypography.wholeLines(HapiTypography.caption)

/** 14px of text in a 20px box: what a field and a button are written in (`text-sm`). */
internal val fieldTextStyle: androidx.compose.ui.text.TextStyle = HapiTypography.wholeLines(androidx.compose.ui.text.TextStyle(fontSize = 14.sp, lineHeight = 20.sp))

/** Full colour while enabled, 40% while not — always in the chain, at its very outside. */
internal fun Modifier.taskAlpha(enabled: Boolean): Modifier = graphicsLayer { alpha = if (enabled) 1f else 0.4f }

/** The web's `bg-blue-500`, the button that does the thing. */
internal val TaskBlue = Color(0xFF3B82F6)

/** The web's `text-red-500`, what went wrong. */
internal val TaskRed = Color(0xFFEF4444)

/**
 * One of the web's pills — the clock panel's mode switch and tabs, "Now" / "At a set time":
 * `rounded-md px-2 py-1 text-xs font-medium`, 24 tall; the chosen one on the secondary colour in the foreground colour,
 * the others in the hint colour.
 */
@Composable
internal fun TaskSegment(
    label: String,
    chosen: Boolean,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
    enabled: Boolean = true,
    tag: String = "task-segment",
) {
    val tokens = MaterialTheme.hapiTokens
    Box(
        modifier
            .taskAlpha(enabled)
            .height(24.dp)
            .clip(RoundedCornerShape(6.dp))
            .background(if (chosen) tokens.secondaryBg else Color.Transparent)
            .clickable(enabled = enabled, role = Role.Tab, onClick = onClick)
            .testTag(tag)
            .semantics { selected = chosen }
            .padding(horizontal = 8.dp),
        contentAlignment = Alignment.Center,
    ) {
        Text(
            label,
            style = taskLineStyle.copy(fontWeight = FontWeight.Medium),
            color = if (chosen) tokens.fg else tokens.hint,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
        )
    }
}

/**
 * The web's field box (`FIELD_CLASS`): `rounded-lg border px-3 py-2 text-sm` — 38 tall for
 * one line, the page's colour inside a hairline that turns the link colour while focused.
 */
@Composable
internal fun TaskFieldBox(modifier: Modifier = Modifier, focused: Boolean = false, content: @Composable BoxScope.() -> Unit) {
    val tokens = MaterialTheme.hapiTokens
    Box(
        modifier
            .height(38.dp)
            .border(1.dp, if (focused) tokens.link else tokens.border, RoundedCornerShape(8.dp))
            .padding(1.dp)
            .background(tokens.bg, RoundedCornerShape(7.dp))
            .padding(start = 12.dp, end = 12.dp, top = 8.dp, bottom = 8.dp),
        content = content,
    )
}

/** What a person types into a field: one line, or as many as it takes (a prompt). */
@Composable
internal fun TaskText(
    value: String,
    onValueChange: (String) -> Unit,
    modifier: Modifier = Modifier,
    placeholder: String? = null,
    lines: Int = 1,
    enabled: Boolean = true,
    keyboard: KeyboardType = KeyboardType.Text,
    tag: String = "task-input",
) {
    val tokens = MaterialTheme.hapiTokens
    BasicTextField(
        value = value,
        onValueChange = onValueChange,
        enabled = enabled,
        textStyle = fieldTextStyle.copy(color = tokens.fg),
        singleLine = lines == 1,
        minLines = lines,
        // As far as the web's field grows (`useAutosize`): 16 lines of 20 in its 320px.
        maxLines = if (lines == 1) 1 else 16,
        cursorBrush = SolidColor(tokens.fg),
        keyboardOptions = KeyboardOptions(keyboardType = keyboard),
        modifier = modifier.fillMaxWidth().testTag(tag),
        decorationBox = { inner ->
            Box(contentAlignment = if (lines == 1) Alignment.CenterStart else Alignment.TopStart) {
                if (value.isEmpty() && placeholder != null) {
                    Text(placeholder, style = fieldTextStyle, color = tokens.hint, maxLines = if (lines == 1) 1 else 2, overflow = TextOverflow.Ellipsis)
                }
                inner()
            }
        },
    )
}

/** One line in a field box: the number of an interval or of runs (web `input[type=number]`, `w-24` = 96 wide). */
@Composable
internal fun TaskNumberField(value: String, onValueChange: (String) -> Unit, modifier: Modifier = Modifier, enabled: Boolean = true, tag: String = "task-number") {
    TaskFieldBox(modifier.width(96.dp).testTag("$tag-box")) {
        TaskText(value, onValueChange, enabled = enabled, keyboard = KeyboardType.Number, tag = tag)
    }
}

/** A prompt in a field box that grows with it (web `TaskPromptTextarea`): [lines] rows to begin with. */
@Composable
internal fun TaskPromptField(
    value: String,
    onValueChange: (String) -> Unit,
    modifier: Modifier = Modifier,
    placeholder: String? = null,
    lines: Int = 2,
    enabled: Boolean = true,
    tag: String = "task-prompt",
    /** What the field is to a screen reader (the web's `aria-label`); null leaves it unnamed. */
    label: String? = null,
) {
    // As the web's field measures: 38 for one line, 16 and the lines' 20 each for more (its box is a hairline short of its text).
    TaskFieldBox(modifier.height((16 + 20 * lines).dp).testTag("$tag-box").then(if (label != null) Modifier.semantics { contentDescription = label } else Modifier)) {
        TaskText(value, onValueChange, placeholder = placeholder, lines = lines, enabled = enabled, tag = tag)
    }
}

/**
 * A field with the label that names it (web: a `div` holding a `LABEL_CLASS`
 * label and what it names): 12/16 in the hint colour, 4 above the field. The
 * column around leaves 8 between two such fields and nothing inside one.
 */
@Composable
internal fun TaskLabeled(label: String, content: @Composable () -> Unit) {
    Column(Modifier.fillMaxWidth()) {
        Text(label, style = taskLineStyle, color = MaterialTheme.hapiTokens.hint, modifier = Modifier.padding(bottom = 4.dp))
        content()
    }
}

/** A line of small print (web `text-xs text-[var(--app-hint)]`). */
@Composable
internal fun TaskHint(text: String, modifier: Modifier = Modifier) {
    Text(text, style = taskLineStyle, color = MaterialTheme.hapiTokens.hint, modifier = modifier)
}

/** How often, or the gap (web `IntervalField`): the number 96 wide, the unit beside it 8 after. */
@Composable
internal fun TaskIntervalField(interval: TaskInterval, onChange: (TaskInterval) -> Unit, label: String, enabled: Boolean = true, tag: String = "task-interval") {
    val units = listOf(
        TaskUnit.MINUTE to stringResource(R.string.tasks_unit_option_minutes),
        TaskUnit.HOUR to stringResource(R.string.tasks_unit_option_hours),
        TaskUnit.DAY to stringResource(R.string.tasks_unit_option_days),
    )
    TaskLabeled(label) {
        Row(Modifier.fillMaxWidth().testTag(tag), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            TaskNumberField(interval.value, { onChange(interval.copy(value = it)) }, enabled = enabled, tag = "$tag-value")
            val unitLabel = stringResource(R.string.tasks_interval_unit)
            TaskFieldBox(Modifier.weight(1f).testTag("$tag-unit-box").semantics { contentDescription = unitLabel }) {
                HapiBareSelect(
                    selected = interval.unit.name,
                    options = units.map { (unit, text) -> unit.name to text },
                    onSelect = { picked -> units.firstOrNull { it.first.name == picked }?.let { onChange(interval.copy(unit = it.first)) } },
                    enabled = enabled,
                    height = 20.dp,
                    style = fieldTextStyle,
                    tag = "$tag-unit",
                )
            }
        }
    }
}

/**
 * The first run (web `FirstRunField`): now, or at a time typed as a date and a
 * time — the web's one date-and-time box, split for a numeric keyboard as the
 * scheduled send's is. The box stands 8 under the two pills.
 */
@Composable
internal fun TaskFirstRunField(first: FirstRun, onChange: (FirstRun) -> Unit, enabled: Boolean = true, tag: String = "task-first-run") {
    val scheduled = first is FirstRun.At
    TaskLabeled(stringResource(R.string.tasks_first_run)) {
    Row(Modifier.fillMaxWidth().padding(bottom = if (scheduled) 8.dp else 0.dp), horizontalArrangement = Arrangement.spacedBy(4.dp)) {
        TaskSegment(stringResource(R.string.tasks_first_run_now), !scheduled, { onChange(FirstRun.Now) }, Modifier.weight(1f), enabled, "$tag-now")
        TaskSegment(
            stringResource(R.string.tasks_first_run_at), scheduled,
            { onChange((first as? FirstRun.At) ?: earliestFirstRun(System.currentTimeMillis())) },
            Modifier.weight(1f), enabled, "$tag-at",
        )
    }
    if (first is FirstRun.At) {
        Row(Modifier.fillMaxWidth().testTag("$tag-fields"), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            val dateLabel = stringResource(R.string.tasks_first_run_at_value)
            TaskFieldBox(Modifier.weight(1.4f).testTag("$tag-date-box").semantics { contentDescription = dateLabel }) {
                TaskText(
                    first.date, { onChange(first.copy(date = ScheduleSend.maskDateInput(it))) },
                    placeholder = "YYYY-MM-DD", enabled = enabled, keyboard = KeyboardType.Number, tag = "$tag-date",
                )
            }
            TaskFieldBox(Modifier.weight(1f).testTag("$tag-time-box")) {
                TaskText(
                    first.time, { onChange(first.copy(time = ScheduleSend.maskTimeInput(it))) },
                    placeholder = "HH:mm", enabled = enabled, keyboard = KeyboardType.Number, tag = "$tag-time",
                )
            }
        }
    }
    }
}

/** How many times a repeat task runs (web `RunLimitField`): the number, and on its baseline what an empty field means. */
@Composable
internal fun TaskRunLimitField(value: String, onValueChange: (String) -> Unit, enabled: Boolean = true, tag: String = "task-run-limit") {
    TaskLabeled(stringResource(R.string.tasks_stop_after)) {
        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            TaskNumberField(value, onValueChange, enabled = enabled, tag = tag)
            // The web's `items-baseline`: the hint's 16px line starts 12 under the top of the number's 38.
            TaskHint(stringResource(R.string.tasks_stop_after_hint), Modifier.weight(1f).padding(top = 12.dp))
        }
    }
}

/** What went wrong with what was typed, or with what the hub said of it: 12/16 in the web's red. */
@Composable
internal fun TaskFormError(text: String?) {
    if (text == null) return
    Text(text, style = taskLineStyle, color = TaskRed, modifier = Modifier.testTag("task-form-error"))
}

/** The modes that act without asking (web `YOLO_STYLE_PERMISSION_MODES`). */
internal val YOLO_STYLE_MODES: Set<String> = setOf("yolo", "safe-yolo", "bypassPermissions", "always-proceed")

/**
 * A task sends its prompts with the session's stored permission mode; said only
 * where that mode does not ask before it acts (web `TaskPermissionHint`). The
 * web's `--app-warning-text` is a variable it never defines: it reads in the foreground colour.
 */
@Composable
internal fun TaskPermissionHint(permissionMode: String?, modeLabel: String?) {
    if (permissionMode !in YOLO_STYLE_MODES) return
    Text(stringResource(R.string.tasks_hint_permission_mode, modeLabel ?: permissionMode.orEmpty()), style = taskLineStyle, color = MaterialTheme.hapiTokens.fg)
}

/**
 * The web's button that does the thing (`PRIMARY_BUTTON_CLASS`): blue, 36 tall,
 * white 14/20 medium, 40% opaque while it cannot.
 */
@Composable
internal fun TaskPrimaryButton(text: String, onClick: () -> Unit, modifier: Modifier = Modifier, enabled: Boolean = true, tag: String = "task-primary") {
    Box(
        modifier
            .taskAlpha(enabled)
            .height(36.dp)
            .clip(RoundedCornerShape(8.dp))
            .background(TaskBlue)
            .clickable(enabled = enabled, role = Role.Button, onClick = onClick)
            .testTag(tag)
            .padding(horizontal = 12.dp),
        contentAlignment = Alignment.Center,
    ) {
        Text(text, style = fieldTextStyle.copy(fontWeight = FontWeight.Medium), color = Color.White, maxLines = 1)
    }
}

/** The button beside it that does nothing (web `SECONDARY_BUTTON_CLASS`): the page's colour in a hairline, 38 tall. */
@Composable
internal fun TaskSecondaryButton(text: String, onClick: () -> Unit, modifier: Modifier = Modifier, enabled: Boolean = true, tag: String = "task-secondary") {
    val tokens = MaterialTheme.hapiTokens
    Box(
        modifier
            .taskAlpha(enabled)
            .height(38.dp)
            .border(1.dp, tokens.border, RoundedCornerShape(8.dp))
            .background(tokens.bg, RoundedCornerShape(8.dp))
            .clickable(enabled = enabled, role = Role.Button, onClick = onClick)
            .testTag(tag)
            .padding(horizontal = 12.dp),
        contentAlignment = Alignment.Center,
    ) {
        Text(text, style = fieldTextStyle.copy(fontWeight = FontWeight.Medium), color = tokens.fg, maxLines = 1)
    }
}

/**
 * The prompts of a queue, one growing field each, with up, down and remove
 * beside every row (web `QueueEditor`); blank rows are allowed here and left
 * out when the request is built. [firstPlaceholder] is offered by the first
 * row while it is blank (the composer's text).
 */
@Composable
internal fun QueueEditor(
    items: List<String>,
    onChange: (List<String>) -> Unit,
    firstPlaceholder: String?,
    firstPromptCount: Int,
    enabled: Boolean = true,
    tag: String = "queue-editor",
) {
    Column(Modifier.fillMaxWidth()) {
    Text(stringResource(R.string.tasks_queue_messages), style = taskLineStyle, color = MaterialTheme.hapiTokens.hint, modifier = Modifier.padding(bottom = 4.dp))
    Column(Modifier.fillMaxWidth().testTag(tag), verticalArrangement = Arrangement.spacedBy(8.dp)) {
        items.forEachIndexed { index, item ->
            key(index) {
                Row(Modifier.fillMaxWidth().testTag("$tag-row"), horizontalArrangement = Arrangement.spacedBy(4.dp)) {
                    TaskPromptField(
                        item,
                        { text -> onChange(items.mapIndexed { at, old -> if (at == index) text else old }) },
                        Modifier.weight(1f),
                        placeholder = if (index == 0) firstPlaceholder else null,
                        enabled = enabled,
                        tag = "$tag-prompt",
                        label = stringResource(R.string.tasks_queue_prompt, index + 1),
                    )
                    // Three 32px squares 2 apart at the row's top: up, down, remove.
                    Column(verticalArrangement = Arrangement.spacedBy(2.dp)) {
                        TaskIconButton(
                            stringResource(R.string.tasks_queue_move_up, index + 1), enabled && index > 0,
                            { onChange(moveQueueItem(items, index, index - 1)) }, "$tag-up", TaskChevronUp,
                        )
                        TaskIconButton(
                            stringResource(R.string.tasks_queue_move_down, index + 1), enabled && index < items.lastIndex,
                            { onChange(moveQueueItem(items, index, index + 1)) }, "$tag-down", TaskChevronDown,
                        )
                        TaskIconButton(
                            stringResource(R.string.tasks_queue_remove, index + 1), enabled,
                            { onChange(if (items.size > 1) items.filterIndexed { at, _ -> at != index } else listOf("")) }, "$tag-remove", HapiIcons.Close,
                        )
                    }
                }
            }
        }
        // 8 under the rows: how many prompts that is, and the way to add one.
        // The column's own 8 is the web's `mt-2`.
        Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
            TaskHint(
                if (firstPromptCount == 1) stringResource(R.string.tasks_queue_count_one) else stringResource(R.string.tasks_queue_count, firstPromptCount),
                Modifier.weight(1f),
            )
            TaskTextButton(
                stringResource(R.string.tasks_queue_add), Color.Transparent, MaterialTheme.hapiTokens.link,
                enabled = enabled && items.size < SessionTaskLimits.MAX_ITEMS, onClick = { onChange(items + "") }, tag = "$tag-add",
            )
        }
    }
    }
}

/** The two rules a queue follows (web `QueueHints`): the order, and the gap measured from the agent's take. */
@Composable
internal fun QueueHints(interval: TaskInterval) {
    val ms = intervalMs(interval)
    Column(Modifier.fillMaxWidth()) {
        TaskHint(stringResource(R.string.tasks_queue_hint))
        if (ms != null) {
            TaskHint(stringResource(R.string.tasks_queue_gap_hint, taskCadenceText(ms, counted = true)), Modifier.padding(top = 2.dp))
        }
    }
}

/** The interval with its count for a sentence; a queue keeps the count of a one-unit gap (web `formatTaskIntervalCount`). */
@Composable
internal fun taskCadenceText(ms: Long, counted: Boolean = false): String {
    val (value, unit) = describeIntervalMs(ms)
    val phrase = if (value == 1.0) stringResource(unit.alone) else stringResource(unit.counted, countText(value))
    return if (counted && value == 1.0) stringResource(R.string.tasks_count_one, phrase) else phrase
}

/** The web's sentence for what is the matter with a draft (`taskFailureText`); [sent] is what a limit below it is compared with. */
@Composable
internal fun taskDraftErrorText(error: TaskDraftError, sent: Int = 0): String = when (error) {
    TaskDraftError.Interval -> stringResource(R.string.tasks_error_interval)
    TaskDraftError.IntervalTooLong -> stringResource(R.string.tasks_error_interval_too_long, (SessionTaskLimits.MAX_INTERVAL_MS / 86_400_000L).toInt())
    TaskDraftError.Message -> stringResource(R.string.tasks_error_message)
    TaskDraftError.MessageTooLong -> stringResource(R.string.tasks_error_message_too_long, SessionTaskLimits.MAX_TEXT_LENGTH)
    TaskDraftError.Queue -> stringResource(R.string.tasks_error_queue)
    TaskDraftError.TooMany -> stringResource(R.string.tasks_error_too_many, SessionTaskLimits.MAX_ITEMS)
    TaskDraftError.FirstRun -> stringResource(R.string.tasks_error_first_run)
    TaskDraftError.FirstRunTooFar -> stringResource(R.string.tasks_error_first_run_too_far, (SessionTaskLimits.MAX_START_OFFSET_MS / 86_400_000L).toInt())
    TaskDraftError.Runs -> stringResource(R.string.tasks_error_runs)
    TaskDraftError.RunsBelowSent -> stringResource(R.string.tasks_error_runs_below_sent, sent)
    TaskDraftError.QueueStale -> stringResource(R.string.tasks_error_queue_stale)
}

/** The hub's own sentence of an error body (`{error: string, code?}`), when it gave one. */
internal fun hubErrorSentence(body: String?): String? = runCatching {
    Json.parseToJsonElement(body.orEmpty()).jsonObject["error"]?.jsonPrimitive?.content
}.getOrNull()?.takeIf { it.isNotBlank() }

/** The queue editor's two marks — drawn inline in the web's `QueueEditor`. */
private val TaskChevronUp: ImageVector by lazy {
    webIcon(spec("TaskChevronUp", viewport = 16f, shapes = arrayOf(shape("M4 10l4-4 4 4", stroke = true, strokeWidth = 1.5f, cap = StrokeCap.Round, join = StrokeJoin.Round))))
}
private val TaskChevronDown: ImageVector by lazy {
    webIcon(spec("TaskChevronDown", viewport = 16f, shapes = arrayOf(shape("M4 6l4 4 4-4", stroke = true, strokeWidth = 1.5f, cap = StrokeCap.Round, join = StrokeJoin.Round))))
}
