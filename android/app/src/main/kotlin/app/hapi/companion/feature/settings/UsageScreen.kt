package app.hapi.companion.feature.settings

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.MaterialTheme
import app.hapi.companion.ui.components.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import app.hapi.companion.R
import app.hapi.companion.ui.theme.hapi
import app.hapi.companion.ui.theme.hapiTokens
import app.hapi.protocol.wire.UsageSummaryBucket
import app.hapi.protocol.wire.UsageSummaryResponse
import java.text.NumberFormat
import kotlin.math.max

/**
 * Owner-only token-usage dashboard (web `web/src/routes/settings/usage.tsx`
 * twin): the CLI account quotas, the range control, the stat tiles, the daily
 * rows and the byAgent/byModel bar lists.
 */
@Composable
fun UsageScreen(
    viewModel: UsageViewModel,
    onBack: () -> Unit,
) {
    DisposableEffect(viewModel) {
        viewModel.start()
        onDispose { viewModel.stop() }
    }
    val quotas by viewModel.quotas.collectAsState()
    val quotaAutoRefresh by viewModel.quotaAutoRefresh.collectAsState()
    val range by viewModel.range.collectAsState()
    val state by viewModel.state.collectAsState()

    SettingsPage(
        title = stringResource(R.string.settings_usage),
        onBack = onBack,
        description = stringResource(R.string.settings_usage_summary),
    ) {
        UsageQuotaAutoRefreshSection(
            state = quotaAutoRefresh,
            onCheckedChange = viewModel::setQuotaAutoRefresh,
            onRetry = viewModel::retryQuotaAutoRefresh,
        )
        UsageQuotasSection(quotas, autoRefreshOff = quotaAutoRefresh.enabled == false, onRefresh = viewModel::refreshQuotas)
        UsageRangeControl(selected = range, onSelect = viewModel::setRange)

        when (val current = state) {
            is UsageUiState.Loading -> SettingsSection(title = null) {
                SettingsRow(label = stringResource(R.string.settings_usage_loading))
            }

            is UsageUiState.Error -> SettingsSection(title = null) {
                SettingsRow(
                    label = stringResource(R.string.settings_usage_error),
                    description = if (current.isForbidden) {
                        stringResource(R.string.settings_owner_only)
                    } else {
                        current.message
                    },
                    // The web has no retry of its own; the dashboard keeps its button, in the web's style.
                    trailing = if (current.isForbidden) null else {
                        { SettingsSmallButton(stringResource(R.string.settings_retry), onClick = viewModel::retry) }
                    },
                )
            }

            is UsageUiState.Data -> UsageSummaryContent(summary = current.summary)
        }
    }
}

/**
 * The range control: one outlined group of three, not full width
 * (`inline-flex overflow-hidden rounded-lg border`), hairlines between the
 * options, each `px-3 py-2 text-sm font-medium`; the chosen one takes the
 * subtle background and the link color.
 *
 * TalkBack: the group is one [selectableGroup] named after the range label, its
 * options radio buttons (P6w) — so a reader hears "chosen, n of 3" instead of a
 * row of unrelated buttons. The keyboard walks it the way the web's
 * `useRovingRadioGroup` does: arrows move the selection one option on (wrapping
 * at the ends), Home and End jump to the ends, and the focus follows the
 * selection so the next key lands where the eye already is.
 */
@Composable
internal fun UsageRangeControl(selected: UsageRange, onSelect: (UsageRange) -> Unit) {
    val tokens = MaterialTheme.hapiTokens
    val options = UsageRange.entries
    val label = stringResource(R.string.settings_usage_range_label)
    val shape = RoundedCornerShape(8.dp)
    val focusRequesters = rememberSettingsRovingFocus(options.size)
    Row(
        modifier = Modifier
            .clip(shape)
            .background(tokens.bg)
            .semantics { contentDescription = label }
            .border(1.dp, tokens.border, shape)
            .padding(1.dp)
            .selectableGroup(),
    ) {
        options.forEachIndexed { index, option ->
            if (index > 0) Box(Modifier.width(1.dp).fillMaxHeight().background(tokens.border))
            val isSelected = option == selected
            Box(
                modifier = Modifier
                    .background(if (isSelected) tokens.subtleBg else Color.Transparent)
                    .settingsRovingOption(
                        index = index,
                        count = options.size,
                        focusRequesters = focusRequesters,
                        onPick = { target -> onSelect(options.getOrElse(target) { option }) },
                    )
                    .selectable(selected = isSelected, role = Role.RadioButton, onClick = { onSelect(option) })
                    .testTag("usage-range-${option.wireValue}")
                    .padding(horizontal = 12.dp, vertical = 8.dp),
                contentAlignment = Alignment.Center,
            ) {
                Text(
                    text = stringResource(rangeLabelRes(option)),
                    style = MaterialTheme.typography.bodyMedium.copy(fontWeight = FontWeight.Medium),
                    color = if (isSelected) tokens.link else tokens.fg,
                    maxLines = 1,
                )
            }
        }
    }
}

private fun rangeLabelRes(range: UsageRange): Int = when (range) {
    UsageRange.SEVEN_DAYS -> R.string.settings_usage_range_7d
    UsageRange.THIRTY_DAYS -> R.string.settings_usage_range_30d
    UsageRange.ALL -> R.string.settings_usage_range_all
}

/** The loaded dashboard body — also the preview entry point. Its blocks sit 20px apart (`space-y-5`). */
@Composable
internal fun UsageSummaryContent(
    summary: UsageSummaryResponse,
) {
    Column(verticalArrangement = Arrangement.spacedBy(20.dp)) {
        UsageStatTiles(summary = summary)

        SettingsSection(title = stringResource(R.string.settings_usage_daily_title)) {
            if (summary.daily.isEmpty()) {
                SettingsEmptyRow(stringResource(R.string.settings_usage_empty))
            } else {
                val maxDaily = max(summary.daily.maxOf { it.totalTokens }, 1L)
                Column(
                    modifier = Modifier.padding(horizontal = 12.dp, vertical = 16.dp),
                    verticalArrangement = Arrangement.spacedBy(12.dp),
                ) {
                    summary.daily.forEach { row -> DailyUsageRow(row, maxDaily) }
                }
            }
        }

        SettingsSection(title = stringResource(R.string.settings_usage_by_agent)) {
            UsageBarList(rows = summary.byAgent)
        }
        SettingsSection(title = stringResource(R.string.settings_usage_by_model)) {
            UsageBarList(rows = summary.byModel)
        }

        Text(
            text = stringResource(R.string.settings_usage_sessions, summary.totals.sessions),
            style = MaterialTheme.typography.bodySmall,
            color = MaterialTheme.hapi.hint,
        )
    }
}

/** The eight headline tiles, two per row with 8px between them (web tile grid twin). */
@Composable
internal fun UsageStatTiles(summary: UsageSummaryResponse) {
    val totals = summary.totals
    val tiles: List<Pair<Int, String>> = listOf(
        R.string.settings_usage_total to UsageMath.formatTokens(totals.totalTokens),
        R.string.settings_usage_uncached to UsageMath.formatTokens(totals.uncachedTokens),
        R.string.settings_usage_input to UsageMath.formatTokens(totals.inputTokens),
        R.string.settings_usage_output to UsageMath.formatTokens(totals.outputTokens),
        R.string.settings_usage_cache_read to UsageMath.formatTokens(totals.cacheReadTokens),
        R.string.settings_usage_cache_creation to UsageMath.formatTokens(totals.cacheCreationTokens),
        R.string.settings_usage_cache_hit_rate to UsageMath.cacheHitRate(totals),
        R.string.settings_usage_requests to UsageMath.formatTokens(totals.requests),
    )
    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
        tiles.chunked(2).forEach { rowTiles ->
            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                rowTiles.forEach { (labelRes, value) ->
                    StatTile(
                        label = stringResource(labelRes),
                        value = value,
                        modifier = Modifier.weight(1f),
                    )
                }
            }
        }
    }
}

/** Web tile: `rounded-lg border bg px-3 py-3 shadow-sm`, the label `text-xs`, the value `mt-1 text-xl font-semibold`. */
@Composable
private fun StatTile(label: String, value: String, modifier: Modifier = Modifier) {
    SettingsCard(modifier = modifier, radius = 8.dp) {
        Column(Modifier.padding(12.dp)) {
            Text(
                text = label,
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.hapi.hint,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
            Text(
                text = value,
                style = MaterialTheme.typography.titleLarge.copy(
                    fontSize = 20.sp,
                    lineHeight = 28.sp,
                    fontWeight = FontWeight.SemiBold,
                ),
                color = MaterialTheme.hapiTokens.fg,
                modifier = Modifier.padding(top = 4.dp),
            )
        }
    }
}

/**
 * One day of the daily list: `5.5rem` for the date, the bar, the figure at
 * the end (`grid-cols-[5.5rem_1fr_auto] items-center gap-2 text-xs`). The bar
 * is [maxDaily] wide at the busiest day and never under 2%.
 */
@Composable
private fun DailyUsageRow(row: UsageSummaryBucket, maxDaily: Long) {
    Row(
        modifier = Modifier.fillMaxWidth(),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Text(text = row.key, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.hapi.hint, modifier = Modifier.width(88.dp))
        SettingsMeter(fraction = shareOf(row.totalTokens, maxDaily), height = 8.dp, modifier = Modifier.weight(1f))
        Text(
            text = UsageMath.formatTokens(row.totalTokens),
            style = MaterialTheme.typography.bodySmall.copy(fontWeight = FontWeight.Medium),
            color = MaterialTheme.hapiTokens.fg,
        )
    }
}

/**
 * Ranked share list (byAgent/byModel, web `UsageBarList`): rows with
 * hairlines between them, 12px of padding — the name and its tokens at 14px,
 * a 6px bar 8px below scaled to the top row, a caption 4px below that with
 * the requests and the in/out split. Top 8 rows, like the web.
 */
@Composable
internal fun UsageBarList(rows: List<UsageSummaryBucket>) {
    if (rows.isEmpty()) {
        SettingsEmptyRow(stringResource(R.string.settings_usage_empty))
        return
    }
    val maxTokens = rows.first().totalTokens
    val requests = NumberFormat.getIntegerInstance()
    rows.take(MAX_BUCKET_ROWS).forEachIndexed { index, row ->
        if (index > 0) SettingsDivider()
        Column(Modifier.fillMaxWidth().padding(12.dp)) {
            Row(
                modifier = Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                Text(
                    text = row.key,
                    style = MaterialTheme.typography.bodyMedium.copy(fontWeight = FontWeight.Medium),
                    color = MaterialTheme.hapiTokens.fg,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.weight(1f),
                )
                Text(
                    text = UsageMath.formatTokens(row.totalTokens),
                    style = MaterialTheme.typography.bodyMedium,
                    color = MaterialTheme.hapi.hint,
                )
            }
            SettingsMeter(fraction = shareOf(row.totalTokens, maxTokens), height = 6.dp, modifier = Modifier.padding(top = 8.dp))
            Text(
                text = stringResource(
                    R.string.settings_usage_bucket_details,
                    requests.format(row.requests),
                    UsageMath.formatTokens(row.inputTokens),
                    UsageMath.formatTokens(row.outputTokens),
                ),
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.hapi.hint,
                modifier = Modifier.padding(top = 4.dp),
            )
        }
    }
}

/** Web `max(2, total / max * 100)` as a fraction; nothing when there is no maximum. */
private fun shareOf(total: Long, max: Long): Float =
    if (max <= 0L) 0f else (max(total.toDouble() / max, MIN_SHARE)).toFloat()

/** `max(2, …)`: a sliver for the smallest rows, so they register. */
private const val MIN_SHARE = 0.02

private const val MAX_BUCKET_ROWS = 8
