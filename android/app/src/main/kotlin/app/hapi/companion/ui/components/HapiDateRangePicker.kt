package app.hapi.companion.ui.components

import android.icu.text.DateFormat
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.MaterialTheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.shadow
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.TransformOrigin
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.paneTitle
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.testTagsAsResourceId
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.style.LineHeightStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Density
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.IntOffset
import androidx.compose.ui.unit.IntRect
import androidx.compose.ui.unit.IntSize
import androidx.compose.ui.unit.LayoutDirection
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.window.Popup
import androidx.compose.ui.window.PopupPositionProvider
import androidx.compose.ui.window.PopupProperties
import app.hapi.companion.R
import app.hapi.companion.ui.theme.hapi
import app.hapi.companion.ui.theme.hapiTokens
import java.time.DayOfWeek
import java.time.LocalDate
import java.time.YearMonth
import java.time.ZoneId
import java.util.Date
import java.util.Locale
import kotlin.math.max
import kotlin.math.min

/**
 * The web client's date range picker (`SessionDateRangePicker`): a calendar
 * 288px wide and 12px-cornered, one month at a time, in which a range is
 * picked with two taps — the first chooses its start and takes the place of
 * whatever range was there, the second its end and closes the picker; the
 * footer says which of the two is being picked, with a "Clear" once there is
 * a start. Days that carry session activity are in the foreground color, the
 * others in the hint color; today has the subtle background; the range's days
 * are in the link color on a 15% tint of it, its two ends on the button color.
 *
 * [HapiDateRangePickerPanel] is the calendar on its own; the web floats it
 * next to what opened it, which is [HapiDateRangePickerPopup].
 */
object HapiDatePickerDefaults {
    /** `w-72`, less on a screen narrower than that and the margins. */
    val Width: Dp = 288.dp
    val Shape = RoundedCornerShape(12.dp)
    val DayShape = RoundedCornerShape(8.dp)
    val ArrowShape = RoundedCornerShape(8.dp)
    /** `mb-2` under the month's name, `mb-1` under the weekdays, `mt-2` over the footer. */
    val Gaps: Dp = 8.dp
    // Whole line boxes (`leading-[15px]`): the row is as tall as the line, in
    // every script.
    val WeekdayStyle: TextStyle =
        TextStyle(
            fontSize = 10.sp,
            lineHeight = 15.sp,
            letterSpacing = 0.sp,
            lineHeightStyle = LineHeightStyle(LineHeightStyle.Alignment.Center, LineHeightStyle.Trim.None),
        )
}

/**
 * The range as it is being picked: [start] once the first day is picked,
 * [end] once the second is — and null again when the picking starts over.
 * `selectDate` in the web's picker.
 */
internal class DateRangeSelection(initialStart: Long?, initialEnd: Long?) {
    var start by mutableStateOf(initialStart)
    var end by mutableStateOf(initialEnd)

    /**
     * Picks [epochDay]; true once the range is complete — the caller then
     * tells the list and closes the picker. A day before the start becomes
     * the start, the old start the end.
     */
    fun pick(epochDay: Long): Boolean {
        val current = start
        return if (current == null || end != null) {
            start = epochDay
            end = null
            false
        } else {
            start = min(current, epochDay)
            end = max(current, epochDay)
            true
        }
    }

    fun clear() {
        start = null
        end = null
    }
}

/**
 * The calendar. [start] and [end] are the range as picked so far (epoch
 * days; [end] null while only the start is); [activityEpochDays] the days to
 * paint as having session activity. It is [width] wide; taller than
 * [maxHeight], what is inside its padding scrolls (`overflow-y-auto`).
 */
@Composable
fun HapiDateRangePickerPanel(
    start: Long?,
    end: Long?,
    activityEpochDays: Set<Long>,
    today: Long,
    onPick: (epochDay: Long) -> Unit,
    onClear: () -> Unit,
    modifier: Modifier = Modifier,
    width: Dp = HapiDatePickerDefaults.Width,
    maxHeight: Dp = Dp.Unspecified,
) {
    val tokens = MaterialTheme.hapiTokens
    val hint = MaterialTheme.hapi.hint
    // It opens on the start's month, else the current one.
    var month by remember { mutableStateOf(YearMonth.from(LocalDate.ofEpochDay(start ?: today))) }
    val locale = Locale.getDefault()
    val monthTitle = remember(month, locale) { monthTitleOf(month, locale) }
    // Sunday first, whatever the locale: the web's calendar starts on `getDay()`'s zero.
    val weekdays = remember(locale) {
        listOf(DayOfWeek.SUNDAY, DayOfWeek.MONDAY, DayOfWeek.TUESDAY, DayOfWeek.WEDNESDAY, DayOfWeek.THURSDAY, DayOfWeek.FRIDAY, DayOfWeek.SATURDAY)
            .map { it.getDisplayName(java.time.format.TextStyle.NARROW, locale) }
    }
    val firstWeekday = month.atDay(1).dayOfWeek.value % 7 // Sunday first, as `getDay()`
    // The web's picker is a dialog with this name.
    val label = stringResource(R.string.sessions_time_filter_label)
    Column(
        // The tag comes first, so that the node it names is the whole box, its hairline included.
        modifier
            .testTag("hapi-date-picker")
            .semantics {
                paneTitle = label
                testTagsAsResourceId = true
            }
            .width(width)
            // `rounded-xl border bg p-3 shadow-xl`: the hairline is part of the box, then the 12px of padding.
            .shadow(16.dp, HapiDatePickerDefaults.Shape, clip = false)
            .clip(HapiDatePickerDefaults.Shape)
            .background(tokens.bg, HapiDatePickerDefaults.Shape)
            .border(1.dp, tokens.border, HapiDatePickerDefaults.Shape)
            .padding(1.dp)
            .padding(12.dp),
    ) {
        Column(Modifier.heightIn(max = maxHeight).verticalScroll(rememberScrollState(0))) {
        Box(Modifier.fillMaxWidth().height(36.dp)) {
            // The glyphs are text, 6px wide in an 18px box 6px in from the edges, as the web's are.
            MonthArrow(stringResource(R.string.sessions_time_filter_previous_month), "‹", Modifier.align(Alignment.CenterStart).testTag("date-picker-previous")) {
                month = month.minusMonths(1)
            }
            Box(Modifier.align(Alignment.Center)) {
                Text(
                    text = monthTitle,
                    style = MaterialTheme.typography.bodyMedium.copy(fontWeight = FontWeight.Medium),
                    color = tokens.fg,
                    maxLines = 1,
                    modifier = Modifier.testTag("date-picker-month"),
                )
            }
            MonthArrow(stringResource(R.string.sessions_time_filter_next_month), "›", Modifier.align(Alignment.CenterEnd).testTag("date-picker-next")) {
                month = month.plusMonths(1)
            }
        }
        Spacer(Modifier.height(HapiDatePickerDefaults.Gaps))
        Row(Modifier.fillMaxWidth()) {
            weekdays.forEach { weekday ->
                Box(Modifier.weight(1f).padding(vertical = 4.dp), contentAlignment = Alignment.Center) {
                    Text(text = weekday, style = HapiDatePickerDefaults.WeekdayStyle, color = hint, maxLines = 1, modifier = Modifier)
                }
            }
        }
        Spacer(Modifier.height(4.dp))
        val days = month.lengthOfMonth()
        val weeks = ((firstWeekday + days) + 6) / 7
        Column(verticalArrangement = Arrangement.spacedBy(2.dp)) {
            repeat(weeks) { week ->
                Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(2.dp)) {
                    repeat(7) { column ->
                        val dayOfMonth = week * 7 + column - firstWeekday + 1
                        if (dayOfMonth in 1..days) {
                            val epochDay = month.atDay(dayOfMonth).toEpochDay()
                            val isEndpoint = epochDay == start || (end != null && epochDay == end)
                            val isInRange = start != null && end != null && epochDay > start && epochDay < end
                            val isToday = epochDay == today
                            val hasActivity = epochDay in activityEpochDays
                            val activityLabel = if (hasActivity) stringResource(R.string.sessions_time_filter_day_with_activity, epochDay.toString()) else null
                            // What a day says to accessibility, then the click: a semantics modifier after
                            // `clickable` becomes a node of its own inside the button, and that node cannot be clicked.
                            val daySemantics = Modifier.semantics { if (activityLabel != null) contentDescription = activityLabel }
                            Box(
                                modifier = Modifier
                                    .weight(1f)
                                    .height(32.dp)
                                    .clip(HapiDatePickerDefaults.DayShape)
                                    .background(
                                        when {
                                            isEndpoint -> tokens.button
                                            isInRange -> tokens.link.copy(alpha = 0.15f)
                                            isToday -> tokens.subtleBg
                                            else -> Color.Transparent
                                        },
                                    )
                                    .testTag("date-picker-day-$epochDay")
                                    .then(daySemantics)
                                    .clickable { onPick(epochDay) },
                                contentAlignment = Alignment.Center,
                            ) {
                                Text(
                                    text = dayOfMonth.toString(),
                                    style = MaterialTheme.typography.bodySmall,
                                    color = when {
                                        isEndpoint -> tokens.buttonText
                                        isInRange -> tokens.link
                                        hasActivity -> tokens.fg
                                        else -> hint
                                    },
                                    maxLines = 1,
                                    modifier = Modifier,
                                )
                            }
                        } else {
                            // The blank before the first day and after the last.
                            Spacer(Modifier.weight(1f))
                        }
                    }
                }
            }
        }
        Spacer(Modifier.height(HapiDatePickerDefaults.Gaps))
        Box(Modifier.fillMaxWidth().height(1.dp).background(tokens.divider))
        Spacer(Modifier.height(HapiDatePickerDefaults.Gaps))
        val footerHint = when {
            start == null -> stringResource(R.string.sessions_time_filter_pick_start)
            end == null -> stringResource(R.string.sessions_time_filter_pick_end)
            // The web's footer: the two days as `YYYY-MM-DD`.
            else -> "${LocalDate.ofEpochDay(start)} – ${LocalDate.ofEpochDay(end)}"
        }
        Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.SpaceBetween) {
            Text(
                text = footerHint,
                style = MaterialTheme.typography.bodySmall,
                color = hint,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                // One line of 12/16: the line's box is 16px whatever the script's font (CJK at 12px is taller).
                modifier = Modifier.testTag("date-picker-hint"),
            )
            if (start != null) {
                Text(
                    text = stringResource(R.string.sessions_time_filter_clear),
                    style = MaterialTheme.typography.bodySmall,
                    color = tokens.link,
                    maxLines = 1,
                    modifier = Modifier
                        .clip(HapiDatePickerDefaults.DayShape)
                        .clickable(onClick = onClear)
                        .testTag("date-picker-clear")
                        ,
                )
            }
        }
        }
    }
}

@Composable
private fun MonthArrow(label: String, glyph: String, modifier: Modifier, onClick: () -> Unit) {
    Box(
        // The label before the click, so that the button itself is what accessibility sees.
        modifier = modifier
            .size(18.dp, 36.dp)
            .clip(HapiDatePickerDefaults.ArrowShape)
            .semantics { contentDescription = label }
            .clickable(onClick = onClick),
        contentAlignment = Alignment.Center,
    ) {
        Box(Modifier) {
            Text(text = glyph, style = MaterialTheme.typography.bodyLarge, color = MaterialTheme.hapi.hint, maxLines = 1)
        }
    }
}

/** `toLocaleDateString(undefined, { year: 'numeric', month: 'long' })`: "November 2026", "2026年11月", "ноябрь 2026 г.". */
private fun monthTitleOf(month: YearMonth, locale: Locale): String {
    val date = Date(month.atDay(15).atStartOfDay(ZoneId.systemDefault()).toInstant().toEpochMilli())
    return runCatching { DateFormat.getInstanceForSkeleton("yMMMM", locale).format(date) }
        .getOrElse { "${month.year}-${month.monthValue}" }
}

// ------------------------------------------------------------- where it floats --

/** Where the web's picker goes, in pixels of the screen: [left] of a box [width] wide, [top] under an anchor [maxHeight] tall at most. */
internal data class DatePickerPosition(val left: Int, val top: Int, val width: Int, val maxHeight: Int)

/**
 * `getSessionDatePickerPosition`: under the anchor — [anchorBottom] + 8 —
 * when the picker fits there, else above it, else as high as the margin
 * allows; centered on [anchorCenter] (the list the anchor is in), or with its
 * right edge by the anchor's when there is none; never closer than [margin]
 * to an edge, never wider than the screen less twice that.
 *
 * The box it keeps off is what the window *shows* — [viewportWidth] ×
 * [viewportHeight] starting at [viewportLeft], [viewportTop] — not the whole
 * of it: an edge-to-edge window's last rows sit behind the system bars, so a
 * panel clamped to the window's bottom has no visible margin left. The
 * caller passes the visible display frame, in the coordinates it places in.
 */
internal fun datePickerPosition(
    anchorTop: Int,
    anchorBottom: Int,
    anchorRight: Int,
    anchorCenter: Int?,
    pickerWidth: Int,
    pickerHeight: Int,
    viewportWidth: Int,
    viewportHeight: Int,
    margin: Int = 8,
    gap: Int = 8,
    viewportTop: Int = 0,
    viewportLeft: Int = 0,
): DatePickerPosition {
    val width = min(pickerWidth, max(0, viewportWidth - margin * 2))
    val maxLeft = max(viewportLeft + margin, viewportLeft + viewportWidth - margin - width)
    val desiredLeft = if (anchorCenter == null) anchorRight - width else anchorCenter - width / 2
    val left = min(maxLeft, max(viewportLeft + margin, desiredLeft))
    val maxHeight = min(pickerHeight, max(0, viewportHeight - margin * 2))
    val topEdge = viewportTop
    val bottomEdge = viewportTop + viewportHeight
    var top = anchorBottom + gap
    if (top + maxHeight > bottomEdge - margin) {
        val above = anchorTop - maxHeight - gap
        top = if (above >= topEdge + margin) above else max(topEdge + margin, bottomEdge - margin - maxHeight)
    }
    return DatePickerPosition(left, top.coerceAtLeast(topEdge), width, maxHeight)
}

/**
 * Places a nested picker using the anchor bounds relative to the attached
 * activity window, after Android has fitted its menu to the display.
 *
 * The vertical budget is [visibleFrame] — what the window actually shows, in
 * the window's own coordinates — and not the `windowSize` Compose hands over:
 * a dialog (or an edge-to-edge activity) measures the full height while its
 * last rows lie behind the system bars, so clamping to it leaves the panel's
 * bottom edge flush with the visible area. Narrowed to the window, the frame
 * is only ever the smaller of the two.
 */
internal class DatePickerPositionProvider(
    private val anchor: () -> IntRect?,
    private val density: Density,
    private val visibleFrame: () -> IntRect? = { null },
) : PopupPositionProvider {
    override fun calculatePosition(
        anchorBounds: IntRect,
        windowSize: IntSize,
        layoutDirection: LayoutDirection,
        popupContentSize: IntSize,
    ): IntOffset {
        val row = anchor() ?: return IntOffset.Zero
        val margin = with(density) { 8.dp.roundToPx() }
        // The menu's visual row is 36dp even if the anchor includes a larger touch target.
        val visualHeight = minOf(row.height, with(density) { 36.dp.roundToPx() })
        val visualTop = row.top + (row.height - visualHeight) / 2
        // A frame that is empty or wholly outside the window says nothing: fall back to the window.
        val frame = visibleFrame()
            ?.let {
                IntRect(
                    left = it.left.coerceIn(0, windowSize.width),
                    top = it.top.coerceIn(0, windowSize.height),
                    right = it.right.coerceIn(0, windowSize.width),
                    bottom = it.bottom.coerceIn(0, windowSize.height),
                )
            }
            ?.takeIf { it.width > 0 && it.height > 0 }
        val viewportLeft = frame?.left ?: 0
        val viewportTop = frame?.top ?: 0
        val viewportWidth = frame?.width ?: windowSize.width
        val viewportHeight = frame?.height ?: windowSize.height
        val position = datePickerPosition(
            anchorTop = visualTop,
            anchorBottom = visualTop + visualHeight,
            anchorRight = row.right,
            // Centered on what the window shows, as the web centers on the screen.
            anchorCenter = viewportLeft + viewportWidth / 2,
            pickerWidth = popupContentSize.width,
            pickerHeight = popupContentSize.height,
            viewportWidth = viewportWidth,
            viewportHeight = viewportHeight,
            margin = margin,
            gap = margin,
            viewportTop = viewportTop,
            viewportLeft = viewportLeft,
        )
        return IntOffset(position.left, position.top)
    }
}

/**
 * The panel in a popup of its own, in front of the menu while leaving it
 * open. [anchor] is the fitted date row in the activity window. The panel
 * uses the 8dp gap on the side that fits (see [DatePickerPositionProvider]).
 *
 * The range is picked inside: the first day is the start and the list is
 * told that whatever range it had is gone ([onRangeChanged] with a null
 * end), the second is the end and the list is told ([onRangeChanged] with
 * both) — that is when the caller closes the picker; "Clear" empties it
 * ([onRangeChanged] with no start) and the picker stays. [today] is today's
 * epoch day: it is marked, and the month opened on when there is no start.
 *
 * A touch outside closes everything that is open ([onDismissRequest]): the
 * popup takes touches from the whole screen, as the web's does. It takes no
 * focus of its own, so the popup under it keeps it and back reaches that one
 * — which closes the picker with it. (The web's Escape would close the
 * picker alone; on Android a back that now closes one layer and now two
 * would be the worse half of that.)
 */
@Composable
fun HapiDateRangePickerPopup(
    anchor: () -> IntRect?,
    currentStart: Long?,
    currentEnd: Long?,
    activityEpochDays: Set<Long>,
    onRangeChanged: (startEpochDay: Long?, endEpochDay: Long?) -> Unit,
    onDismissRequest: () -> Unit,
    modifier: Modifier = Modifier,
    today: Long = LocalDate.now(ZoneId.systemDefault()).toEpochDay(),
) {
    val density = LocalDensity.current
    val view = LocalView.current
    // `displayMetrics` is the whole display; the popup is placed in, and clamped by, the window it
    // is attached to (the dialog's, when the menu is a dialog). The visible display frame is both
    // the budget for the panel and the box the provider keeps off — the same source for both, so
    // the panel can never be laid out larger than the space it is placed in, and a panel that has
    // to hug the bottom keeps the 8dp margin off the last *visible* pixel rather than off a window
    // edge that an edge-to-edge window puts behind the system bars. That frame is in screen
    // coordinates; the provider places in the window's, so it is moved by the window's origin.
    val visibleFrame = remember(view) {
        val shown = android.graphics.Rect()
        view.rootView.getWindowVisibleDisplayFrame(shown)
        val origin = IntArray(2)
        view.rootView.getLocationOnScreen(origin)
        val frame = IntRect(shown.left - origin[0], shown.top - origin[1], shown.right - origin[0], shown.bottom - origin[1])
        // Before the window is laid out the frame is empty: fall back to the window itself.
        if (frame.width > 0 && frame.height > 0) frame else IntRect(0, 0, view.rootView.width, view.rootView.height)
    }
    val screenWidth = visibleFrame.width
    val screenHeight = visibleFrame.height
    val margin = with(density) { 8.dp.roundToPx() }
    val selection = remember { DateRangeSelection(currentStart, currentEnd) }
    Popup(
        onDismissRequest = onDismissRequest,
        properties = PopupProperties(focusable = false),
        popupPositionProvider = remember(anchor, density, visibleFrame) {
            DatePickerPositionProvider(anchor, density) { visibleFrame }
        },
    ) {
        val scale = rememberIosPopupScale(initialScale = 0.92f)
        HapiDateRangePickerPanel(
            start = selection.start,
            end = selection.end,
            activityEpochDays = activityEpochDays,
            today = today,
            onPick = { day ->
                if (selection.pick(day)) onRangeChanged(selection.start, selection.end) else onRangeChanged(selection.start, null)
            },
            onClear = {
                selection.clear()
                onRangeChanged(null, null)
            },
            modifier = modifier
                .widthIn(max = with(density) { max(0, screenWidth - margin * 2).toDp() })
                .graphicsLayer {
                    scaleX = scale
                    scaleY = scale
                    transformOrigin = TransformOrigin(0.5f, 0f)
                },
            // `max-h-[calc(100dvh-1rem)]`: what is left of the window that shows it, inside the margins.
            maxHeight = with(density) { max(0, screenHeight - margin * 2).toDp() },
        )
    }
}
