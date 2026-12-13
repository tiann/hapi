package app.hapi.companion.feature.sessions

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.MaterialTheme
import app.hapi.companion.ui.components.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.layout.LayoutCoordinates
import androidx.compose.ui.layout.onGloballyPositioned
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.semantics.testTagsAsResourceId
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.IntOffset
import androidx.compose.ui.unit.IntRect
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.round
import app.hapi.companion.R
import app.hapi.companion.ui.components.FueCalloutCard
import app.hapi.companion.ui.components.FueCalloutTexts
import app.hapi.companion.ui.components.HapiDateRangePickerPopup
import app.hapi.companion.ui.components.HapiMenuDateRow
import app.hapi.companion.feature.passkey.findActivity
import app.hapi.companion.ui.components.HapiMenuDetailItem
import app.hapi.companion.ui.components.HapiMenuHeading
import app.hapi.companion.ui.components.HapiMenuItem
import app.hapi.companion.ui.components.HapiMenuSeparator
import app.hapi.companion.ui.theme.hapi
import app.hapi.protocol.wire.SessionListSort
import java.time.LocalDate
import java.time.format.DateTimeFormatter
import java.time.format.FormatStyle
import java.util.Locale as JavaLocale

@Composable
internal fun machineFilterLabel(filter: MachineFilterUi): String = when {
    filter.id == UNKNOWN_MACHINE_ID -> stringResource(R.string.sessions_filter_unknown_machine)
    filter.unnamed -> stringResource(R.string.sessions_machine_fallback, filter.label)
    else -> filter.label
}

/**
 * The session list's sort and filter menu — the web's `SessionListViewMenu`,
 * which is a menu on a phone, not a sheet: a section "Sort by", a section
 * "Show", then the machines when there are several, every row with a check
 * mark when it is the choice. A choice applies at once and the menu stays
 * open, so several can be combined; "Reset to default" is offered while
 * anything differs from the default and puts everything back, the order too.
 *
 * The rows are the ones the list has: the web's "Active now", "Working only"
 * and drafts rows — the first two when their callbacks are wired, as the web
 * gates them on `onActiveChange` / `onWorkingChange`.
 *
 * The date row opens the web's date range picker, which floats over this
 * menu from the row and leaves the menu under it; picking is reported through
 * [onDateRangeChange] (both days picked) and [onClearDates] (the picking
 * started over, or "Clear" in the picker: there is no range until the second
 * day is picked, as on web). A touch outside the menu or the picker is
 * [onDismissRequest], and so does back: the picker takes no focus, and the
 * menu's own back closes both. (The web's Escape closes the picker alone.)
 */
@Composable
internal fun SessionViewMenu(
    state: SessionListUiState,
    onSelectSort: (SessionListSort) -> Unit,
    onSetActiveFirst: (Boolean) -> Unit,
    onSelectStatus: (SessionListStatus) -> Unit,
    onSetUnreadOnly: (Boolean) -> Unit,
    onSelectMachine: (String?) -> Unit,
    onDateRangeChange: (startEpochDay: Long, endEpochDay: Long) -> Unit,
    onClearDates: () -> Unit,
    onDismissRequest: () -> Unit,
    onReset: () -> Unit,
    todayEpochDay: Long = LocalDate.now(java.time.ZoneId.systemDefault()).toEpochDay(),
    /**
     * "Active now" (web `sessions.view.activeOnly`, checked against the
     * transient `showActiveOnly` lens). Null leaves the row out — a host that
     * has no lens of its own to drive.
     */
    onSetActiveOnly: ((Boolean) -> Unit)? = null,
    onSetWorkingOnly: ((Boolean) -> Unit)? = null,
    onSetScratchlistOnly: ((Boolean) -> Unit)? = null,
    /**
     * The menu's one-time explainer (web `useFue('session-list-view-menu')` and
     * its `FueCallout`): shown at the top of the menu until the operator
     * dismisses it, and never again. Null — an acknowledged menu, or a host
     * with no first-sighting store — leaves the menu as it was.
     */
    fueCallout: FueCalloutTexts? = null,
) {
    val order = state.order
    if (fueCallout != null) {
        // The web portals its callout over the trigger; here it heads the menu it
        // explains, where the operator is looking when the menu first opens.
        FueCalloutCard(
            texts = fueCallout,
            tag = "fue-callout-session-list-view-menu",
            modifier = Modifier.padding(start = 8.dp, end = 8.dp, top = 8.dp),
        )
        HapiMenuSeparator()
    }
    HapiMenuHeading(stringResource(R.string.sessions_view_sort))
    HapiMenuItem(
        text = { Text(stringResource(R.string.sessions_view_sort_last_message)) },
        checked = order.sort == SessionListSort.LastMessage,
        onClick = { onSelectSort(SessionListSort.LastMessage) },
        modifier = Modifier.testTag("session-sort-last-message"),
    )
    HapiMenuItem(
        text = { Text(stringResource(R.string.sessions_view_sort_created)) },
        checked = order.sort == SessionListSort.Created,
        onClick = { onSelectSort(SessionListSort.Created) },
        modifier = Modifier.testTag("session-sort-created"),
    )
    HapiMenuItem(
        text = { Text(stringResource(R.string.sessions_view_active_first)) },
        checked = order.activeFirst,
        onClick = { onSetActiveFirst(!order.activeFirst) },
        modifier = Modifier.testTag("session-active-first"),
    )
    HapiMenuSeparator()
    HapiMenuHeading(stringResource(R.string.sessions_view_status))
    SessionListStatus.entries.forEach { status ->
        HapiMenuItem(
            text = { Text(statusLabel(status)) },
            checked = status == state.statusFilter,
            onClick = { onSelectStatus(status) },
            modifier = Modifier.testTag("session-status-${status.name.lowercase()}"),
        )
    }
    HapiMenuItem(
        text = { Text(stringResource(R.string.sessions_view_unread_only)) },
        checked = state.unreadOnly,
        onClick = { onSetUnreadOnly(!state.unreadOnly) },
        modifier = Modifier.testTag("session-unread-only"),
    )
    // The web's "Active now" sits right under "Unread only" (`SessionListViewMenu`
    // renders it after the unread row), and the date row follows it.
    if (onSetActiveOnly != null) {
        HapiMenuItem(
            text = { Text(stringResource(R.string.sessions_view_active_only)) },
            checked = state.showActiveOnly,
            onClick = { onSetActiveOnly(!state.showActiveOnly) },
            modifier = Modifier.testTag("session-active-only"),
        )
    }
    DateRow(state, onDateRangeChange, onClearDates, onDismissRequest, todayEpochDay)
    if (onSetWorkingOnly != null) {
        HapiMenuItem(
            text = { Text(stringResource(R.string.sessions_view_working_only)) },
            checked = state.workingOnly,
            onClick = { onSetWorkingOnly(!state.workingOnly) },
            modifier = Modifier.testTag("session-working-only"),
        )
    }
    if (onSetScratchlistOnly != null) {
        HapiMenuItem(
            text = { Text(stringResource(R.string.sessions_view_scratchlist_only)) },
            checked = state.scratchlistOnly,
            onClick = { onSetScratchlistOnly(!state.scratchlistOnly) },
            modifier = Modifier.testTag("session-scratchlist-only"),
        )
    }
    if (state.hasMachineFilters) {
        HapiMenuSeparator()
        HapiMenuHeading(stringResource(R.string.sessions_machine_filter_label))
        // "All" counts every session of the hub, like the web's.
        MachineRow(
            label = stringResource(R.string.sessions_filter_all),
            count = state.machineFilters.sumOf { it.sessionCount },
            health = null,
            checked = state.activeMachineFilter == null,
            onClick = { onSelectMachine(null) },
            tag = "session-machine-all",
        )
        state.machineFilters.forEach { filter ->
            MachineRow(
                label = machineFilterLabel(filter),
                count = filter.sessionCount,
                health = filter.health,
                checked = filter.id == state.activeMachineFilter,
                onClick = { onSelectMachine(filter.id) },
                tag = "session-machine-${filter.id}",
            )
        }
    }
    if (state.isCustomized) {
        HapiMenuSeparator()
        // A plain `menuitem`: it keeps the check slot, empty, so its label lines up.
        HapiMenuItem(
            text = { Text(stringResource(R.string.sessions_view_reset)) },
            onClick = onReset,
            leadingIcon = {},
            modifier = Modifier.testTag("session-view-reset"),
        )
    }
}

/**
 * "Updated date", checked while a range is set; the range itself is picked
 * in the picker that opens from the row.
 */
@Composable
private fun DateRow(
    state: SessionListUiState,
    onDateRangeChange: (startEpochDay: Long, endEpochDay: Long) -> Unit,
    onClearDates: () -> Unit,
    onDismissRequest: () -> Unit,
    todayEpochDay: Long,
) {
    var pickerOpen by remember { mutableStateOf(false) }
    // Use the fitted menu position, not its requested WindowManager offset:
    // Android can move the menu to avoid system bars after Compose places it.
    //
    // The origin is the window the row is *drawn in*, not the activity's: since the sort/filter menu
    // became a dialog (`HapiChoiceDialog`), the row lives in the dialog's window, whose origin is inset
    // from the activity decor by the status bar — anchoring to the activity put the popover one inset
    // off the row (and the window-size clamp below was computed for the wrong window). In an activity
    // the two are the same view, so this changes nothing outside the dialog.
    val rowWindowRoot = LocalView.current.rootView
    var rowCoordinates by remember { mutableStateOf<LayoutCoordinates?>(null) }
    Box {
        HapiMenuDateRow(
            label = stringResource(R.string.sessions_view_date),
            checked = state.dateRange != null,
            onClick = { pickerOpen = true },
            modifier = Modifier
                .testTag("session-date-filter")
                .semantics { testTagsAsResourceId = true }
                .onGloballyPositioned { rowCoordinates = it },
        )
        val row = rowCoordinates
        if (pickerOpen && row != null) {
            HapiDateRangePickerPopup(
                anchor = {
                    val screenPosition = if (row.isAttached) row.localToScreen(Offset.Zero) else Offset.Unspecified
                    if (screenPosition == Offset.Unspecified) null else {
                        val origin = IntArray(2)
                        rowWindowRoot.getLocationOnScreen(origin)
                        IntRect(screenPosition.round() - IntOffset(origin[0], origin[1]), row.size)
                    }
                },
                currentStart = state.dateRange?.startEpochDay,
                currentEnd = state.dateRange?.endEpochDay,
                activityEpochDays = state.dateActivityEpochDays,
                // Only a whole range filters; a start on its own means the old range is gone. The second
                // day is the end, and the picker closes on it (the web's `onClose`).
                onRangeChanged = { start, end ->
                    if (start == null || end == null) {
                        onClearDates()
                    } else {
                        onDateRangeChange(start, end)
                        pickerOpen = false
                    }
                },
                onDismissRequest = onDismissRequest,
                today = todayEpochDay,
            )
        }
    }
}

/** Locale-aware day label for the list's date chip (the machine `YYYY-MM-DD` stays in [SessionDateRangeFilter]). */
internal fun formatEpochDayLocalized(epochDay: Long): String =
    LocalDate.ofEpochDay(epochDay)
        .format(DateTimeFormatter.ofLocalizedDate(FormatStyle.MEDIUM).withLocale(JavaLocale.getDefault()))

/**
 * One machine of the section: its name, then "(n)" in the hint color; under
 * it, in two lines, what the runner reports of itself — the percents with the
 * 1-minute load average against its cores, then the storage of the home
 * filesystem (`df` Use%, ≥ 85 warn, ≥ 95 critical), or the uptime when the
 * runner sent no disk read. The lines take the health's tone color; the
 * status word the web's tooltip header says is the row's spoken description.
 */
@Composable
private fun MachineRow(label: String, count: Int, health: MachineHealthUi.Presentation?, checked: Boolean, onClick: () -> Unit, tag: String) {
    val statusWord = health?.let { presentation ->
        stringResource(
            when (presentation.status) {
                MachineHealthUi.Status.HEALTHY -> R.string.sessions_machine_health_status_healthy
                MachineHealthUi.Status.ELEVATED -> R.string.sessions_machine_health_status_elevated
                MachineHealthUi.Status.HIGH -> R.string.sessions_machine_health_status_high
                MachineHealthUi.Status.UNKNOWN -> R.string.sessions_machine_health_status_unknown
            },
        )
    }
    HapiMenuDetailItem(
        label = {
            Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                Text(label, maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.alignByBaseline())
                Text(
                    text = "($count)",
                    style = MaterialTheme.typography.bodySmall.copy(fontFeatureSettings = "tnum"),
                    color = MaterialTheme.hapi.hint,
                    maxLines = 1,
                    modifier = Modifier.alignByBaseline(),
                )
            }
        },
        detail = health?.takeIf { it.hasDetail }?.let { presentation ->
            {
                Column(verticalArrangement = Arrangement.spacedBy(2.dp)) {
                    val toneColor = healthToneColor(presentation.tone)
                    val style = MaterialTheme.typography.bodySmall.copy(fontFeatureSettings = "tnum")
                    // Line 1: the percent metrics, with the load average after them.
                    val metrics = listOfNotNull(
                        presentation.label.takeIf { it.isNotEmpty() },
                        presentation.loadDetail?.let { stringResource(R.string.sessions_machine_health_load, it) },
                    ).joinToString(" · ")
                    if (metrics.isNotEmpty()) {
                        Text(metrics, style = style, color = toneColor, maxLines = 1, overflow = TextOverflow.Ellipsis)
                    }
                    // Line 2: the home filesystem's storage — else the uptime it also reports.
                    val disk = presentation.disk
                    if (disk != null) {
                        Text(
                            text = stringResource(
                                R.string.sessions_machine_health_disk,
                                MachineHealthUi.formatStorageBytes(disk.usedBytes),
                                MachineHealthUi.formatStorageBytes(disk.totalBytes),
                                disk.percent,
                            ),
                            style = style,
                            color = healthToneColor(disk.tone),
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                    } else {
                        presentation.uptimeDetail?.let { uptime ->
                            Text(
                                text = stringResource(R.string.sessions_machine_health_uptime, uptime),
                                style = style,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                            )
                        }
                    }
                }
            }
        },
        onClick = onClick,
        modifier = Modifier
            .testTag(tag)
            .then(if (statusWord != null) Modifier.semantics { stateDescription = statusWord } else Modifier),
        checked = checked,
    )
}

@Composable
private fun statusLabel(status: SessionListStatus): String = stringResource(
    when (status) {
        SessionListStatus.All -> R.string.sessions_view_status_all
        SessionListStatus.Active -> R.string.sessions_view_status_active
        SessionListStatus.Archived -> R.string.sessions_view_status_archived
    },
)
