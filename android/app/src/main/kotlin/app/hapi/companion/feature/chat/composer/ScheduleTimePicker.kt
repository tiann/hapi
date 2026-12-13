package app.hapi.companion.feature.chat.composer

import androidx.compose.foundation.background
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.MaterialTheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.shadow
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.TextRange
import androidx.compose.ui.text.input.TextFieldValue
import androidx.compose.ui.unit.dp
import app.hapi.companion.R
import app.hapi.companion.feature.chat.tasks.EMPTY_QUEUE_DRAFT
import app.hapi.companion.feature.chat.tasks.EMPTY_REPEAT_DRAFT
import app.hapi.companion.feature.chat.tasks.QueueTaskForm
import app.hapi.companion.feature.chat.tasks.RepeatTaskForm
import app.hapi.companion.feature.chat.tasks.TaskDraftsHolder
import app.hapi.companion.feature.chat.TaskTextButton
import app.hapi.companion.feature.chat.tasks.TaskHistoryView
import app.hapi.companion.feature.chat.tasks.TaskFieldBox
import app.hapi.companion.feature.chat.tasks.TaskPickerBridge
import app.hapi.companion.feature.chat.tasks.TaskPrimaryButton
import app.hapi.companion.feature.chat.tasks.TaskRed
import app.hapi.companion.feature.chat.tasks.TaskSegment
import app.hapi.companion.feature.chat.tasks.TaskMaker
import app.hapi.companion.feature.chat.tasks.fieldTextStyle
import app.hapi.companion.feature.chat.tasks.taskAlpha
import app.hapi.companion.feature.chat.tasks.taskLineStyle
import app.hapi.companion.ui.components.Text
import app.hapi.companion.ui.theme.hapiTokens
import androidx.compose.ui.tooling.preview.Preview
import java.time.ZoneId
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardOptions

/** What the clock panel shows (web `PickerMode`): the scheduled send, or a task the hub keeps running. */
internal enum class ScheduleMode { Send, Repeat, Queue }

/** The scheduled send's two tabs. */
private enum class SchedulePickerTab { Relative, Specific }

/** The web's `bg-blue-500`, the chosen preset and the button that does the thing. */
private val PickerBlue = Color(0xFF3B82F6)

/**
 * The clock panel (web `ScheduleTimePicker.tsx`): a scheduled send — Relative
 * (the web's four presets in a 2×2 grid) or Specific (a date and a time) —
 * and, where the hub has the task routes, two modes more that make a task the
 * hub keeps running: Repeat and Queue (`SessionTaskForms.tsx`). The panel is
 * the web's sheet: a 12px-rounded box with a hairline, its mode's name in
 * small print at the top, a pressed-state pill for each mode (and, on the
 * send, for each tab), fields of 38 with the page's colour inside a hairline,
 * and the blue button that does the thing.
 *
 * web 同构/分歧:
 * - 分歧 (placement): the web anchors a fixed panel above the clock button
 *   (a bottom sheet on touch viewports); Android renders it above the input
 *   card like the slash/mention dropdowns, the composer's popup precedent.
 * - 分歧 (entry): the web's single `datetime-local` box relies on browser
 *   affordances for the `YYYY-MM-DDTHH:mm` shape; Android splits it into two
 *   digit-keyboard fields (minute resolution) whose separators the masks
 *   insert as digits arrive ([ScheduleSend.maskDateInput] /
 *   [ScheduleSend.maskTimeInput] — a numeric IME has no `-`/`:` keys), with
 *   the 30 s-grace / 7-day validation, error shown red and cleared on edit
 *   (plus an Android-only invalid-shape error, since two text fields can be
 *   submitted half-typed), Submit disabled while either field is empty.
 * - 分歧 (dismiss): the web closes on outside-pointer-down; Android closes on
 *   the clock-button toggle and on selection, matching the dropdown
 *   precedent. Closing without picking never touches the pending value.
 * - 分歧 (mutual exclusion): an open panel is dismissed the moment the
 *   attachment tray grows a chip ([ChatComposer]); the ViewModel rejects
 *   arming over the tray regardless, and validates again before consuming
 *   uploads on send.
 * - The web's `min`/`max` input attributes are browser affordances; the real
 *   gate is [ScheduleSend.validateSpecificDatetime], as on the web.
 * - The header's History (the runs of the session's tasks) is `TaskHistoryView`.
 * - 同构 (in-flight lock): the web's `creating` counter — a create that is out
 *   disables the form's button, the mode switch and History (`474`, `496`).
 *   The forms here report it up through their `onCreating`, the panel holds it,
 *   and each form also refuses a second submit of its own: a tap that lands
 *   before the disabled button recomposes still asks the hub exactly once. A
 *   refusal from the hub clears the lock and leaves what was typed where it was.
 */
@Composable
internal fun ScheduleTimePicker(
    pendingSchedule: PendingSchedule?,
    onSchedule: (PendingSchedule) -> Unit,
    modifier: Modifier = Modifier,
    /** Injectable clock for previews; validation runs on submit, like the web. */
    now: () -> Long = System::currentTimeMillis,
    /** The Repeat and Queue modes (web `tasks`): null where the hub has no task routes, or this chat has no task store. */
    tasks: TaskPickerBridge? = null,
    /** What the two task forms have typed; kept while the chat is open, so closing the panel loses nothing. */
    drafts: TaskDraftsHolder = remember { TaskDraftsHolder() },
    /** The panel asks to be closed: after a task was made, as after a send was scheduled. */
    onClose: () -> Unit = {},
) {
    var picked by rememberSaveable { mutableStateOf(ScheduleMode.Send) }
    // The runs replace the forms while open; closing the panel forgets it (web `historyOpen`).
    var historyOpen by remember { mutableStateOf(false) }
    var tab by rememberSaveable { mutableStateOf(SchedulePickerTab.Relative) }
    var dateText by rememberSaveable { mutableStateOf("") }
    var timeText by rememberSaveable { mutableStateOf("") }
    var specificError by remember { mutableStateOf<ScheduleSend.SpecificError?>(null) }
    // Web `ScheduleTimePicker.tsx`'s `creating`: a create is out, so the panel's own ways out
    // (the mode switch, History) are locked until the hub answers, as they are on the web.
    var creating by remember { mutableStateOf(false) }
    // Without the task routes there is nothing to switch to.
    val mode = if (tasks == null) ScheduleMode.Send else picked
    val title = stringResource(
        when (mode) {
            ScheduleMode.Send -> R.string.chat_schedule_send
            ScheduleMode.Repeat -> R.string.tasks_mode_repeat
            ScheduleMode.Queue -> R.string.tasks_mode_queue
        },
    )
    val tokens = MaterialTheme.hapiTokens
    val shape = RoundedCornerShape(12.dp)
    Column(
        modifier
            .fillMaxWidth()
            // The web's `shadow-lg`: 0 10px 15px -3px, 0 4px 6px -4px, a tenth black.
            .shadow(12.dp, shape, clip = false, ambientColor = Color.Black.copy(alpha = 0.10f), spotColor = Color.Black.copy(alpha = 0.10f))
            .clip(shape)
            .background(tokens.bg)
            .border(1.dp, tokens.border, shape)
            .padding(1.dp)
            .verticalScroll(rememberScrollState())
            .testTag("schedule-panel")
            .semantics { contentDescription = title },
    ) {
        // Header: the mode's name (and, on the web, History where the hub has it).
        Row(Modifier.padding(start = 12.dp, top = 12.dp, end = 12.dp, bottom = 8.dp), verticalAlignment = Alignment.CenterVertically) {
            Text(title, style = taskLineStyle.copy(fontWeight = FontWeight.SemiBold), color = tokens.hint, modifier = Modifier.weight(1f))
            // The header's History (web `ScheduleTaskHistoryToggle`): where the hub has the route, until it says it has not.
            tasks?.history?.let { history ->
                TaskTextButton(stringResource(R.string.tasks_history), Color.Transparent, tokens.hint, enabled = !creating, onClick = { historyOpen = !historyOpen }, tag = "schedule-history")
            }
        }
        if (tasks != null && !historyOpen) {
            // Mode switch: scheduled send, or a task the hub keeps running.
            Row(Modifier.padding(start = 12.dp, end = 12.dp).padding(bottom = 8.dp), horizontalArrangement = Arrangement.spacedBy(4.dp)) {
                // Web: `disabled={creating > 0}` on each mode pill — the form underneath keeps its request.
                TaskSegment(stringResource(R.string.tasks_mode_send), mode == ScheduleMode.Send, { picked = ScheduleMode.Send }, Modifier.weight(1f), enabled = !creating, tag = "schedule-mode-send")
                TaskSegment(stringResource(R.string.tasks_mode_repeat), mode == ScheduleMode.Repeat, { picked = ScheduleMode.Repeat }, Modifier.weight(1f), enabled = !creating, tag = "schedule-mode-repeat")
                TaskSegment(stringResource(R.string.tasks_mode_queue), mode == ScheduleMode.Queue, { picked = ScheduleMode.Queue }, Modifier.weight(1f), enabled = !creating, tag = "schedule-mode-queue")
            }
        }
        // The runs in place of the forms while History is open, fetched while shown, and shown alone (web `ScheduleTaskHistoryView`).
        when (if (historyOpen && tasks?.history != null) null else mode) {
            null -> tasks?.history?.let { history ->
                TaskHistoryView(
                    history,
                    onUnsupported = { historyOpen = false },
                    invalidateOn = tasks.historyInvalidation,
                )
            }
            ScheduleMode.Send -> {
                Row(Modifier.padding(start = 12.dp, end = 12.dp).padding(bottom = 8.dp), horizontalArrangement = Arrangement.spacedBy(4.dp)) {
                    TaskSegment(stringResource(R.string.chat_schedule_relative_tab), tab == SchedulePickerTab.Relative, { tab = SchedulePickerTab.Relative }, Modifier.weight(1f), tag = "schedule-tab-relative")
                    TaskSegment(stringResource(R.string.chat_schedule_specific_tab), tab == SchedulePickerTab.Specific, { tab = SchedulePickerTab.Specific }, Modifier.weight(1f), tag = "schedule-tab-specific")
                }
                Column(Modifier.padding(start = 12.dp, end = 12.dp, bottom = 12.dp)) {
                    when (tab) {
                        // The 2×2 preset grid as two rows of two (web `grid grid-cols-2 gap-1.5`); cell order follows [ScheduleSend.PRESETS].
                        SchedulePickerTab.Relative -> Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                            ScheduleSend.PRESETS.chunked(2).forEach { pair ->
                                Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                                    pair.forEach { preset ->
                                        PresetCell(preset, pendingSchedule, { onSchedule(it); onClose() }, Modifier.weight(1f))
                                    }
                                }
                            }
                        }
                        SchedulePickerTab.Specific -> SpecificFields(
                            dateText = dateText,
                            timeText = timeText,
                            error = specificError,
                            onDateChange = { dateText = ScheduleSend.maskDateInput(it); specificError = null },
                            onTimeChange = { timeText = ScheduleSend.maskTimeInput(it); specificError = null },
                            onSubmit = {
                                val parsed = ScheduleSend.parseSpecificInput(dateText, timeText, ZoneId.systemDefault())
                                // A shape the mask cannot complete (partial date, "9:9", Feb 30) surfaces as an inline error
                                // instead of silently failing the submit tap.
                                if (parsed == null) {
                                    specificError = ScheduleSend.SpecificError.Invalid
                                    return@SpecificFields
                                }
                                val error = ScheduleSend.validateSpecificDatetime(parsed, now())
                                if (error != null) {
                                    specificError = error
                                } else {
                                    onSchedule(PendingSchedule.Absolute(parsed))
                                    onClose()
                                }
                            },
                        )
                    }
                }
            }
            ScheduleMode.Repeat -> Box(Modifier.padding(start = 12.dp, end = 12.dp, bottom = 12.dp)) {
                RepeatTaskForm(
                    draft = drafts.repeat,
                    onDraftChange = { drafts.repeat = it },
                    composerDraft = tasks?.composerText?.invoke().orEmpty(),
                    make = tasks?.make ?: TaskMakerNone,
                    onCreated = { drafts.repeat = EMPTY_REPEAT_DRAFT; onClose() },
                    permissionMode = tasks?.permissionMode?.invoke(),
                    modeLabel = tasks?.modeLabel?.invoke(),
                    now = now,
                    onCreating = { creating = it },
                )
            }
            ScheduleMode.Queue -> Box(Modifier.padding(start = 12.dp, end = 12.dp, bottom = 12.dp)) {
                QueueTaskForm(
                    draft = drafts.queue,
                    onDraftChange = { drafts.queue = it },
                    composerDraft = tasks?.composerText?.invoke().orEmpty(),
                    make = tasks?.make ?: TaskMakerNone,
                    onCreated = { drafts.queue = EMPTY_QUEUE_DRAFT; onClose() },
                    permissionMode = tasks?.permissionMode?.invoke(),
                    modeLabel = tasks?.modeLabel?.invoke(),
                    now = now,
                    onCreating = { creating = it },
                )
            }
        }
    }
}

/** The forms with no chat behind them (previews): nothing is made, and they hear it went well. */
private val TaskMakerNone = app.hapi.companion.feature.chat.tasks.TaskMaker { _, _, onDone -> onDone(null) }

/**
 * One preset cell (web: `rounded-lg border px-3 py-2 text-sm font-medium`): 38
 * tall; the active preset is blue with white words, the others the page's
 * colour in a hairline.
 */
@Composable
private fun PresetCell(preset: String, pendingSchedule: PendingSchedule?, onSchedule: (PendingSchedule) -> Unit, modifier: Modifier = Modifier) {
    val tokens = MaterialTheme.hapiTokens
    val selected = pendingSchedule is PendingSchedule.Preset && pendingSchedule.preset == preset
    Box(
        modifier
            .height(38.dp)
            .border(1.dp, if (selected) PickerBlue else tokens.border, RoundedCornerShape(8.dp))
            .background(if (selected) PickerBlue else tokens.bg, RoundedCornerShape(8.dp))
            .clickable(role = Role.Button) { onSchedule(PendingSchedule.Preset(preset)) }
            .testTag("schedule-preset-$preset"),
        contentAlignment = Alignment.Center,
    ) {
        Text(preset, style = fieldTextStyle.copy(fontWeight = FontWeight.Medium), color = if (selected) Color.White else tokens.fg, maxLines = 1)
    }
}

/** The Specific tab: the date and the time in two fields (the web's one box), the sentence under them, the button that schedules. */
@Composable
private fun SpecificFields(
    dateText: String,
    timeText: String,
    error: ScheduleSend.SpecificError?,
    onDateChange: (String) -> Unit,
    onTimeChange: (String) -> Unit,
    onSubmit: () -> Unit,
) {
    val tokens = MaterialTheme.hapiTokens
    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
        // Format hints, not prose — kept unlocalized like the web's datetime-local pattern (YYYY-MM-DDTHH:mm).
        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            TaskFieldBox(Modifier.weight(1.4f)) {
                MaskedField(dateText, onDateChange, ScheduleSend::maskDateInput, "YYYY-MM-DD", tag = "schedule-date-input")
            }
            TaskFieldBox(Modifier.weight(1f)) {
                MaskedField(timeText, onTimeChange, ScheduleSend::maskTimeInput, "HH:mm", tag = "schedule-time-input")
            }
        }
        Text(
            text = when (error) {
                ScheduleSend.SpecificError.Past -> stringResource(R.string.chat_schedule_error_past)
                ScheduleSend.SpecificError.TooFar -> stringResource(R.string.chat_schedule_error_too_far)
                ScheduleSend.SpecificError.Invalid -> stringResource(R.string.chat_schedule_error_invalid)
                null -> stringResource(R.string.chat_schedule_specific_hint)
            },
            style = taskLineStyle,
            color = if (error != null) TaskRed else tokens.hint,
        )
        TaskPrimaryButton(stringResource(R.string.chat_schedule_send), onSubmit, Modifier.fillMaxWidth(), enabled = dateText.isNotBlank() && timeText.isNotBlank(), tag = "schedule-submit")
    }
}

/**
 * One of the Specific tab's two fields. A number pad has no key for the date's `-` or the time's `:`, so what is typed is
 * reshaped by [mask]; the caret then goes after the digit just typed ([ScheduleSend.caretAfterDigits]). The text is the
 * caller's; the caret is kept here from the last change, and goes to the end when the text changes some other way.
 */
@Composable
private fun MaskedField(value: String, onValueChange: (String) -> Unit, mask: (String) -> String, placeholder: String, tag: String) {
    val tokens = MaterialTheme.hapiTokens
    var field by remember { mutableStateOf(TextFieldValue(value, TextRange(value.length))) }
    SideEffect { if (field.text != value) field = TextFieldValue(value, TextRange(value.length)) }
    BasicTextField(
        value = field,
        onValueChange = { typed ->
            val shaped = mask(typed.text)
            val before = typed.text.substring(0, typed.selection.min.coerceIn(0, typed.text.length)).count { it in '0'..'9' }
            field = TextFieldValue(shaped, TextRange(ScheduleSend.caretAfterDigits(shaped, before)))
            onValueChange(shaped)
        },
        textStyle = fieldTextStyle.copy(color = tokens.fg),
        singleLine = true,
        cursorBrush = SolidColor(tokens.fg),
        keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Number),
        modifier = Modifier.fillMaxWidth().testTag(tag),
        decorationBox = { inner ->
            Box(contentAlignment = Alignment.CenterStart) {
                if (value.isEmpty()) {
                    Text(placeholder, style = fieldTextStyle, color = tokens.hint, maxLines = 1, overflow = TextOverflow.Ellipsis)
                }
                inner()
            }
        },
    )
}

// -------------------------------------------------------------- previews --

@Preview(showBackground = true)
@Composable
private fun ScheduleTimePickerPreview() {
    MaterialTheme {
        ScheduleTimePicker(pendingSchedule = null, onSchedule = {}, modifier = Modifier.padding(12.dp), now = { 1_797_000_000_000L })
    }
}

@Preview(showBackground = true)
@Composable
private fun ScheduleTimePickerRepeatPreview() {
    MaterialTheme {
            ScheduleTimePicker(pendingSchedule = null, onSchedule = {}, modifier = Modifier.padding(12.dp), now = { 1_797_000_000_000L }, tasks = TaskPickerBridge({ "" }, { null }, { null }, TaskMakerNone))
    }
}
