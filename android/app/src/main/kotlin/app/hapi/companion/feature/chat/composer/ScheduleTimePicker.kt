package app.hapi.companion.feature.chat.composer

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.Button
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.TextRange
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.TextFieldValue
import androidx.compose.ui.tooling.preview.Preview
import androidx.compose.ui.unit.dp
import app.hapi.companion.R
import app.hapi.companion.ui.theme.HapiTheme
import app.hapi.companion.ui.theme.hapi
import java.time.Instant
import java.time.ZoneId
import java.time.temporal.ChronoUnit
import kotlin.random.Random

/**
 * The schedule panel (B-M16b, web `ScheduleTimePicker.tsx` twin): one row for
 * the time after the usage limit resets, and a prefilled custom time.
 *
 * 分歧: it renders above the input card like the slash/mention dropdowns; it
 * closes on the clock-button toggle and on selection, and when the attachment
 * tray grows a chip ([ChatComposer]); and the custom time is two
 * digit-keyboard fields whose separators the masks insert, because a numeric
 * IME has no `-`/`:` keys.
 */
@Composable
internal fun ScheduleTimePicker(
    onSchedule: (PendingSchedule) -> Unit,
    /** When the session's limit resets; null when unknown. Read on each opening. */
    loadLimitResetAt: suspend () -> Long?,
    modifier: Modifier = Modifier,
    now: () -> Long = System::currentTimeMillis,
) {
    val zone = ZoneId.systemDefault()
    // The full hour closest to one hour from now.
    val prefill = remember {
        Instant.ofEpochMilli(now()).plus(90, ChronoUnit.MINUTES).atZone(zone).truncatedTo(ChronoUnit.HOURS)
    }
    var dateText by remember { mutableStateOf(prefill.toLocalDate().toString()) }
    var timeText by remember { mutableStateOf(prefill.toLocalTime().toString()) }
    var error by remember { mutableStateOf<ScheduleSend.SpecificError?>(null) }
    var loadingReset by remember { mutableStateOf(true) }
    var sendAfterReset by remember { mutableStateOf<Long?>(null) }
    LaunchedEffect(Unit) {
        // 1 to 5 minutes, so sessions waiting for the same reset do not all send at once.
        sendAfterReset = loadLimitResetAt()?.plus(Random.nextLong(60_000, 300_000))
            ?.takeIf { ScheduleSend.validateSpecificDatetime(it, now()) == null }
        loadingReset = false
    }
    fun pick(ms: Long?) {
        error = if (ms == null) ScheduleSend.SpecificError.Invalid else ScheduleSend.validateSpecificDatetime(ms, now())
        if (ms != null && error == null) onSchedule(PendingSchedule(ms))
    }
    val panelDescription = stringResource(R.string.chat_schedule_send)

    Surface(
        color = MaterialTheme.colorScheme.surfaceContainerHigh,
        shape = RoundedCornerShape(12.dp),
        tonalElevation = 2.dp,
        modifier = modifier
            .fillMaxWidth()
            .testTag("schedule-panel")
            .semantics { contentDescription = panelDescription },
    ) {
        Column(modifier = Modifier.padding(12.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
            if (loadingReset || sendAfterReset != null) {
                LimitResetRow(sendAt = sendAfterReset, onClick = { pick(sendAfterReset) })
            }
            Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                DigitField(
                    initial = dateText,
                    mask = ScheduleSend::maskDateInput,
                    onChange = { dateText = it; error = null },
                    placeholder = "YYYY-MM-DD",
                    modifier = Modifier.weight(1.4f).testTag("schedule-date-input"),
                )
                DigitField(
                    initial = timeText,
                    mask = ScheduleSend::maskTimeInput,
                    onChange = { timeText = it; error = null },
                    placeholder = "HH:mm",
                    modifier = Modifier.weight(1f).testTag("schedule-time-input"),
                )
            }
            Text(
                text = when (error) {
                    ScheduleSend.SpecificError.Past -> stringResource(R.string.chat_schedule_error_past)
                    ScheduleSend.SpecificError.TooFar -> stringResource(R.string.chat_schedule_error_too_far)
                    ScheduleSend.SpecificError.Invalid -> stringResource(R.string.chat_schedule_error_invalid)
                    null -> stringResource(R.string.chat_schedule_specific_hint)
                },
                style = MaterialTheme.typography.labelSmall,
                color = if (error != null) MaterialTheme.colorScheme.error else MaterialTheme.hapi.hint,
            )
            Button(
                onClick = { pick(ScheduleSend.parseSpecificInput(dateText, timeText, zone)) },
                enabled = dateText.isNotBlank() && timeText.isNotBlank(),
                modifier = Modifier.fillMaxWidth().testTag("schedule-submit"),
            ) {
                Text(stringResource(R.string.chat_schedule_send))
            }
        }
    }
}

/** "After limit reset" with its send time; disabled until the reading arrives. */
@Composable
private fun LimitResetRow(sendAt: Long?, onClick: () -> Unit) {
    Surface(
        onClick = onClick,
        enabled = sendAt != null,
        color = MaterialTheme.colorScheme.surfaceContainerHigh,
        shape = RoundedCornerShape(10.dp),
        border = BorderStroke(0.5.dp, MaterialTheme.colorScheme.outlineVariant),
        modifier = Modifier.fillMaxWidth().testTag("schedule-after-reset"),
    ) {
        Row(
            horizontalArrangement = Arrangement.spacedBy(12.dp),
            modifier = Modifier.padding(horizontal = 12.dp, vertical = 12.dp),
        ) {
            Text(
                text = stringResource(R.string.chat_schedule_after_reset),
                style = MaterialTheme.typography.bodyMedium,
                modifier = Modifier.weight(1f),
            )
            Text(
                text = sendAt?.let { ScheduleSend.formatScheduledTime(it) } ?: "…",
                style = MaterialTheme.typography.bodyMedium,
                color = MaterialTheme.hapi.hint,
            )
        }
    }
}

/** A masked digit field. Focus selects its prefilled text, so typing replaces it. */
@Composable
private fun DigitField(
    initial: String,
    mask: (String) -> String,
    onChange: (String) -> Unit,
    placeholder: String,
    modifier: Modifier = Modifier,
) {
    var field by remember { mutableStateOf(TextFieldValue(initial)) }
    var focused by remember { mutableStateOf(false) }
    LaunchedEffect(focused) {
        if (focused) field = field.copy(selection = TextRange(0, field.text.length))
    }
    OutlinedTextField(
        value = field,
        onValueChange = { next ->
            val masked = mask(next.text)
            val edited = masked != field.text
            field = if (masked == next.text) next else TextFieldValue(masked, TextRange(masked.length))
            if (edited) onChange(masked)
        },
        modifier = modifier.onFocusChanged { focused = it.isFocused },
        singleLine = true,
        placeholder = { Text(placeholder) },
        keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Number),
    )
}

// -------------------------------------------------------------- previews --

@Preview(showBackground = true)
@Composable
private fun ScheduleTimePickerPreview() {
    HapiTheme {
        Surface {
            ScheduleTimePicker(onSchedule = {}, loadLimitResetAt = { System.currentTimeMillis() + 3_600_000 })
        }
    }
}
