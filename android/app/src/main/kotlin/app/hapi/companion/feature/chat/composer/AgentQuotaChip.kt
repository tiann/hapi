package app.hapi.companion.feature.chat.composer

import android.icu.text.MeasureFormat
import android.icu.util.Measure
import android.icu.util.MeasureUnit
import android.text.format.DateFormat
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.MaterialTheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.LongState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.shadow
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalWindowInfo
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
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
import app.hapi.companion.feature.chat.composer.StatusColors.Amber500
import app.hapi.companion.feature.chat.composer.StatusColors.Red500
import app.hapi.companion.ui.components.Text
import app.hapi.companion.ui.theme.HapiTypography
import app.hapi.companion.ui.theme.hapi
import app.hapi.companion.ui.theme.hapiTokens
import app.hapi.protocol.wire.AgentQuotaBucket
import app.hapi.protocol.wire.MachineAgentQuotasResponse
import kotlinx.coroutines.delay
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.util.Locale
import kotlin.math.ceil
import kotlin.math.roundToInt

/*
 * The quota chip over the composer: web `components/AssistantChat/AgentQuotaStatus.tsx`.
 */

/** Web `QUOTA_REFRESH_INTERVAL_MS`: how often the numbers are asked of the hub again. */
internal const val AGENT_QUOTA_REFRESH_MS = 120_000L

/** Web `COUNTDOWN_TICK_MS`: how often the reset countdown on the chip is read again. */
internal const val AGENT_QUOTA_COUNTDOWN_TICK_MS = 30_000L

/** Web `WINDOW_SHORT_LABELS`: the account-wide windows the chip lists, in its order, and what it calls each. */
internal val QUOTA_WINDOWS = listOf("5h" to "5h", "weekly" to "7d")

private const val MINUTE_MS = 60_000L
private const val HOUR_MS = 60 * MINUTE_MS
private const val DAY_MS = 24 * HOUR_MS

/**
 * Web `selectComposerQuotaBuckets`: the agent's account-wide 5h and weekly
 * windows, in that order — nothing when the machine's answer has no account
 * of that agent, or its status is not `ok`. A window of a group (a second
 * limit of the same account) is not the chip's.
 */
internal fun composerQuotaBuckets(response: MachineAgentQuotasResponse?, agentFlavor: String?): List<AgentQuotaBucket> {
    if (response == null || agentFlavor == null) return emptyList()
    val account = response.accounts.firstOrNull { it.agent == agentFlavor } ?: return emptyList()
    if (account.status != "ok") return emptyList()
    return QUOTA_WINDOWS.flatMap { (window, _) -> account.buckets.filter { it.group == null && it.window == window } }
}

/** One unit of a countdown: how many, and of what (`day`, `hour`, `minute`). */
internal data class DurationPart(val value: Long, val unit: String)

/** Web `durationParts`: the two most significant units of a duration — days and hours, hours and minutes, or minutes (never less than one). */
internal fun durationParts(ms: Long): List<DurationPart> {
    val totalMinutes = maxOf(1L, ceil(ms / MINUTE_MS.toDouble()).toLong())
    val days = totalMinutes / (DAY_MS / MINUTE_MS)
    val hours = (totalMinutes % (DAY_MS / MINUTE_MS)) / 60
    val minutes = totalMinutes % 60
    val parts = when {
        days > 0 -> listOf(DurationPart(days, "day"), DurationPart(hours, "hour"))
        hours > 0 -> listOf(DurationPart(hours, "hour"), DurationPart(minutes, "minute"))
        else -> listOf(DurationPart(minutes, "minute"))
    }
    return parts.filterIndexed { index, part -> index == 0 || part.value > 0 }
}

/** Web `formatCompactCountdown`: `2d14h`, `2h13m`, `35m`. */
internal fun compactCountdown(ms: Long): String =
    durationParts(ms).joinToString("") { part -> "${part.value}${part.unit[0]}" }

/** Web `formatLongCountdown`: the units spelled in the locale's words (`2小时13分钟`, `2 hours 13 minutes`). */
internal fun formatLongCountdown(ms: Long, locale: Locale): String {
    val measures = durationParts(ms).map { part ->
        Measure(part.value, when (part.unit) {
            "day" -> MeasureUnit.DAY
            "hour" -> MeasureUnit.HOUR
            else -> MeasureUnit.MINUTE
        })
    }
    return MeasureFormat.getInstance(locale, MeasureFormat.FormatWidth.WIDE).formatMeasures(*measures.toTypedArray())
}

/**
 * Web `formatResetTime`: the month short, the day, the hour and the minute,
 * in the locale's own way — the hour as the device shows hours.
 */
internal fun formatResetTime(timestampMs: Long, locale: Locale, zone: ZoneId, is24Hour: Boolean): String {
    val skeleton = if (is24Hour) "MMMdHHmm" else "MMMdjmm"
    val pattern = DateFormat.getBestDateTimePattern(locale, skeleton)
    return DateTimeFormatter.ofPattern(pattern, locale).format(Instant.ofEpochMilli(timestampMs).atZone(zone))
}

/** How little is left: the chip's and the bar's color follow it (web `quotaToneClass`, `quotaBarClass`). */
internal enum class QuotaTone { Normal, Low, Critical }

internal fun quotaTone(remainingPercent: Double): QuotaTone = when {
    remainingPercent <= 5 -> QuotaTone.Critical
    remainingPercent <= 20 -> QuotaTone.Low
    else -> QuotaTone.Normal
}

/** What the chip says of one window: its figure, and how long until it resets. */
internal data class QuotaChipPart(val id: String?, val text: String, val bucket: AgentQuotaBucket)

/** Web the chip's `parts`: `5h 42% (2h13m)` for each window — the countdown only while the reset is still ahead. */
internal fun quotaChipParts(buckets: List<AgentQuotaBucket>, now: Long): List<QuotaChipPart> = buckets.map { bucket ->
    val name = QUOTA_WINDOWS.firstOrNull { it.first == bucket.window }?.second.orEmpty()
    val head = "$name ${bucket.usedPercent.roundToInt()}%"
    val countdown = bucket.resetsAt?.takeIf { it > now }?.let { " (${compactCountdown(it - now)})" }.orEmpty()
    QuotaChipPart(bucket.id, head + countdown, bucket)
}

private val ChipTextStyle = TextStyle(fontSize = 10.sp, lineHeight = 16.sp, letterSpacing = 0.sp)
private val HeaderTextStyle = TextStyle(fontSize = 12.sp, lineHeight = 15.sp, letterSpacing = 0.sp)
private val ResetTextStyle = TextStyle(fontSize = 11.sp, lineHeight = 13.75f.sp, letterSpacing = 0.sp)

/** Web `w-[min(18rem,calc(100vw-1rem))]`. */
private val PopoverWidth = 288.dp
private val PopoverMargin = 8.dp
private val PopoverGap = 6.dp

/**
 * The clock the countdowns are read from: now, read again every [tickMs] —
 * as long as this is composed. Read where the chip is drawn, so that only
 * the chip is drawn again when it moves.
 */
@Composable
internal fun rememberQuotaNow(tickMs: Long = AGENT_QUOTA_COUNTDOWN_TICK_MS): LongState {
    val now = remember { mutableLongStateOf(System.currentTimeMillis()) }
    LaunchedEffect(tickMs) {
        while (true) {
            delay(tickMs)
            now.longValue = System.currentTimeMillis()
        }
    }
    return now
}

internal fun quotaTextColor(tone: QuotaTone, hint: Color): Color = when (tone) {
    QuotaTone.Normal -> hint
    QuotaTone.Low -> Amber500
    QuotaTone.Critical -> Red500
}

/**
 * The chip (web `AgentQuotaStatus`'s trigger): on a phone only the first
 * window's figure and countdown, at 10/16, in the tone of the window with the
 * least left; to accessibility services it says them all. Touched, the
 * [AgentQuotaPopover] opens over it.
 */
@Composable
internal fun AgentQuotaChip(
    parts: List<QuotaChipPart>,
    buckets: List<AgentQuotaBucket>,
    minRemainingPercent: Double,
    now: Long,
    modifier: Modifier = Modifier,
) {
    var expanded by remember { mutableStateOf(false) }
    val color = quotaTextColor(quotaTone(minRemainingPercent), MaterialTheme.hapi.hint)
    val title = stringResource(R.string.quota_title)
    Box(modifier) {
        Text(
            text = parts.firstOrNull()?.text.orEmpty(),
            style = HapiTypography.wholeLines(ChipTextStyle),
            color = color,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
            modifier = Modifier
                .clickable { expanded = true }
                .semantics { contentDescription = "$title: ${parts.joinToString(" · ") { it.text }}" }
                .testTag("chat-composer-quota"),
        )
        AgentQuotaPopover(expanded = expanded, onDismiss = { expanded = false }, buckets = buckets, now = now)
    }
}

/**
 * The popover (web `Popover.Content side="top" align="start" sideOffset=6`):
 * over the chip, its left edge at the chip's, 6 above it (under it when
 * there is no room above); never nearer than 8 to an edge of the window.
 * Each window: its name and how much is used on one line, a bar of 6, and
 * when it resets.
 */
@Composable
internal fun AgentQuotaPopover(
    expanded: Boolean,
    onDismiss: () -> Unit,
    buckets: List<AgentQuotaBucket>,
    now: Long,
) {
    if (!expanded) return
    val density = LocalDensity.current
    val containerSize = LocalWindowInfo.current.containerSize
    // Kept whole: the box's width is this dense-independent size less the margins, and a pixel count is not Dp.
    val windowWidth = with(density) { containerSize.width.toDp() }
    val provider = remember(density) {
        object : PopupPositionProvider {
            override fun calculatePosition(
                anchorBounds: IntRect,
                windowSize: IntSize,
                layoutDirection: LayoutDirection,
                popupContentSize: IntSize,
            ): IntOffset = quotaPopoverPosition(
                anchorBounds, windowSize, popupContentSize,
                margin = with(density) { PopoverMargin.roundToPx() },
                gap = with(density) { PopoverGap.roundToPx() },
            )
        }
    }
    Popup(
        onDismissRequest = onDismiss,
        properties = PopupProperties(focusable = true, excludeFromSystemGesture = true),
        popupPositionProvider = provider,
    ) {
        AgentQuotaPopoverBody(
            buckets = buckets,
            now = now,
            modifier = Modifier.width(minOf(PopoverWidth, windowWidth - PopoverMargin * 2)),
        )
    }
}

/**
 * Where the popover goes: over the chip, its left edge at the chip's, [gap]
 * above it — under it when there is no room above — and never nearer than
 * [margin] to an edge of the window (pixels).
 */
internal fun quotaPopoverPosition(anchor: IntRect, windowSize: IntSize, popupSize: IntSize, margin: Int, gap: Int): IntOffset {
    val x = anchor.left.coerceIn(margin, maxOf(margin, windowSize.width - popupSize.width - margin))
    val above = anchor.top - popupSize.height - gap
    val y = if (above >= margin) above else anchor.bottom + gap
    return IntOffset(x, y)
}

/** The popover's box and what it holds; on its own, which is how it is measured. */
@Composable
internal fun AgentQuotaPopoverBody(
    buckets: List<AgentQuotaBucket>,
    now: Long,
    modifier: Modifier = Modifier,
    /** Where and how the reset times are written: by default this device's zone, calendar and way of showing hours. */
    zone: ZoneId = ZoneId.systemDefault(),
    locale: Locale = LocalConfiguration.current.locales[0] ?: Locale.getDefault(),
    is24Hour: Boolean = DateFormat.is24HourFormat(LocalContext.current),
) {
    val tokens = MaterialTheme.hapiTokens
    val shape = RoundedCornerShape(6.dp)
    // `rounded-md border bg px-3 py-2 shadow-lg`; the border takes a pixel of the box, as a CSS border does.
    Column(
        modifier = modifier
            .shadow(8.dp, shape, clip = false)
            .clip(shape)
            .background(tokens.bg, shape)
            .testTag("chat-quota-popover")
            .border(1.dp, tokens.border, shape)
            .padding(1.dp)
            .padding(horizontal = 12.dp, vertical = 8.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        buckets.forEach { bucket ->
            AgentQuotaBucketView(bucket = bucket, now = now, locale = locale, zone = zone, is24Hour = is24Hour)
        }
    }
}

/** One window: `flex flex-col gap-1` — the name and the figure (`items-baseline justify-between`), the bar, when it resets. */
@Composable
private fun AgentQuotaBucketView(bucket: AgentQuotaBucket, now: Long, locale: Locale, zone: ZoneId, is24Hour: Boolean) {
    val tokens = MaterialTheme.hapiTokens
    val hint = MaterialTheme.hapi.hint
    val tone = quotaTone(bucket.remainingPercent)
    val used = bucket.usedPercent.roundToInt()
    Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
        Row(modifier = Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
            Text(
                text = bucket.label,
                style = HapiTypography.wholeLines(HeaderTextStyle.copy(fontWeight = FontWeight.Medium)),
                color = tokens.fg,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.weight(1f, fill = false),
            )
            Text(
                text = stringResource(R.string.chat_quota_used, used),
                style = HapiTypography.wholeLines(HeaderTextStyle),
                color = hint,
                maxLines = 1,
            )
        }
        // `h-1.5 overflow-hidden rounded-full bg-[subtle-bg]`, filled by what is used, in the tone's color.
        Box(
            Modifier
                .fillMaxWidth()
                .height(6.dp)
                .clip(CircleShape)
                .background(tokens.subtleBg)
                .testTag("chat-quota-bar"),
        ) {
            val fraction = (bucket.usedPercent / 100.0).coerceIn(0.0, 1.0).toFloat()
            if (fraction > 0f) {
                Box(
                    Modifier
                        .fillMaxWidth(fraction)
                        .fillMaxHeight()
                        .background(barColor(tone, tokens.link), CircleShape)
                        .testTag("chat-quota-bar-fill"),
                )
            }
        }
        bucket.resetsAt?.let { resetsAt ->
            val reset = if (resetsAt > now) {
                stringResource(R.string.chat_quota_resets_in, formatLongCountdown(resetsAt - now, locale))
            } else {
                stringResource(R.string.chat_quota_resets_soon)
            }
            Text(
                text = "$reset · ${formatResetTime(resetsAt, locale, zone, is24Hour)}",
                style = HapiTypography.wholeLines(ResetTextStyle),
                color = hint,
            )
        }
    }
}

/** Web `quotaBarClass`: the link color, amber when a fifth is left, red when a twentieth is. */
private fun barColor(tone: QuotaTone, link: Color): Color = when (tone) {
    QuotaTone.Normal -> link
    QuotaTone.Low -> Amber500
    QuotaTone.Critical -> Red500
}
