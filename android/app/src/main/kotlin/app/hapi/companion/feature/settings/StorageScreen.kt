package app.hapi.companion.feature.settings

import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.MaterialTheme
import app.hapi.companion.ui.components.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Rect
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.toArgb
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import app.hapi.companion.R
import app.hapi.companion.ui.theme.HapiTypography
import app.hapi.companion.ui.theme.hapi
import app.hapi.companion.ui.theme.hapiTokens
import app.hapi.protocol.wire.SqliteStorageUsageResponse
import kotlin.math.max
import kotlinx.coroutines.flow.StateFlow

/**
 * Owner-only sqlite storage dashboard (web `routes/settings/storage.tsx` +
 * `components/settings/StorageUsagePie` twin): a card with a donut of
 * db/wal/shm, its legend, the total and the path; then the refresh button at
 * the end of the row.
 */
@Composable
fun StorageScreen(
    viewModel: StorageViewModel,
    onBack: () -> Unit,
    scopeIdentity: Any = viewModel,
) {
    // Presentation-only retention. A holder/identity change destroys it; it is never saved
    // across accounts, restored from saved state, or shared with another settings page.
    key(viewModel, scopeIdentity) {
        val state = rememberStoragePresentation(viewModel.state)
        LaunchedEffect(viewModel) { viewModel.start() }
        StorageDashboard(state = state, onRefresh = viewModel::refresh, onBack = onBack)
    }
}

internal data class StoragePresentation(
    val usage: SqliteStorageUsageResponse? = null,
    val refreshing: Boolean = false,
    val error: StorageUiState.Error? = null,
) {
    fun next(update: StorageUiState): StoragePresentation = when (update) {
        is StorageUiState.Data -> StoragePresentation(
            usage = update.usage,
            refreshing = update.isRefreshing,
            error = update.refreshError?.let { StorageUiState.Error(message = it, isForbidden = false) },
        )
        StorageUiState.Loading -> copy(refreshing = true, error = error.takeIf { usage != null })
        is StorageUiState.Error -> StoragePresentation(usage.takeUnless { update.isForbidden }, error = update)
    }
}

@Composable
internal fun rememberStoragePresentation(source: StateFlow<StorageUiState>): StoragePresentation {
    var presentation by remember(source) { mutableStateOf(StoragePresentation().next(source.value)) }
    LaunchedEffect(source) {
        source.collect { presentation = presentation.next(it) }
    }
    return presentation
}

@Composable
internal fun StorageDashboard(state: StoragePresentation, onRefresh: () -> Unit, onBack: () -> Unit) {
    SettingsPage(
        title = stringResource(R.string.settings_storage),
        onBack = onBack,
        description = stringResource(R.string.settings_storage_description),
    ) {
        val error = state.error
        val isLoading = state.refreshing && state.usage == null
        if (isLoading || error != null) {
            SettingsSection(title = null) {
                if (isLoading) {
                    SettingsRow(label = stringResource(R.string.settings_storage_loading))
                }
                if (error != null) {
                    SettingsRow(
                        label = stringResource(R.string.settings_storage_error),
                        description = if (error.isForbidden) stringResource(R.string.settings_owner_only) else error.message,
                    )
                }
            }
        }
        state.usage?.let { StorageUsageCard(usage = it, modifier = Modifier.fillMaxWidth()) }
        // Keep Refresh in the same place for initial loading, error and data (web storage.tsx).
        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.End) {
            SettingsFilledButton(
                label = stringResource(
                    if (state.refreshing) R.string.settings_storage_refreshing else R.string.settings_storage_refresh,
                ),
                enabled = !state.refreshing,
                onClick = onRefresh,
            )
        }
    }
}

/** Shared owner-gate/error body for the passkeys dashboard (the usage and storage pages have the web's rows). */
@Composable
internal fun DashboardError(
    isForbidden: Boolean,
    message: String?,
    onRetry: () -> Unit,
) {
    SettingsCard(modifier = Modifier.fillMaxWidth()) {
        Column(
            modifier = Modifier.padding(16.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            Text(
                text = stringResource(
                    if (isForbidden) R.string.settings_owner_only else R.string.settings_load_error
                ),
                style = MaterialTheme.typography.bodyMedium,
                color = MaterialTheme.colorScheme.onSurface,
            )
            if (!isForbidden && !message.isNullOrBlank()) {
                Text(
                    text = message,
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
            if (!isForbidden) {
                SettingsFilledButton(stringResource(R.string.settings_retry), onClick = onRetry)
            }
        }
    }
}

/**
 * Web `StorageUsagePie`: a card with the title, a 220px donut (58 inside,
 * 88 out — 96 for the slice chosen in the legend), the legend under it on a
 * phone, the total, then the path.
 */
@Composable
internal fun StorageUsageCard(usage: SqliteStorageUsageResponse, modifier: Modifier = Modifier) {
    val slices = remember(usage) { StorageMath.slices(usage) }
    // The first slice is the one the donut's middle describes until another is picked.
    var picked by remember(slices) { mutableStateOf(slices.firstOrNull()?.key) }
    val active = slices.firstOrNull { it.key == picked } ?: slices.firstOrNull()
    val totalLabel = UsageMath.formatBytes(usage.totalBytes)

    SettingsCard(modifier) {
        Column(Modifier.padding(horizontal = 12.dp, vertical = 16.dp)) {
            Text(
                text = stringResource(R.string.settings_storage_chart_title),
                style = MaterialTheme.typography.bodyMedium.copy(fontWeight = FontWeight.Medium),
                color = MaterialTheme.hapiTokens.fg,
                modifier = Modifier.padding(bottom = 12.dp),
            )
            if (active == null) {
                // web: the sentence, the total 12px below it, then the path.
                Text(
                    text = stringResource(R.string.settings_storage_chart_empty),
                    style = MaterialTheme.typography.bodyMedium,
                    color = MaterialTheme.hapi.hint,
                )
                StorageTotal(stringResource(R.string.settings_storage_total), totalLabel, Modifier.padding(top = 12.dp))
                StoragePath(usage.path, Modifier.padding(top = 12.dp))
            } else {
                Column(verticalArrangement = Arrangement.spacedBy(16.dp)) {
                    val chartTitle = stringResource(R.string.settings_storage_chart_title)
                    // The chart's one description (web `<title>` + `<desc>` on the
                    // `role="img"` svg): what it is, then every slice by name and
                    // share. The donut and the readout in its middle are one node
                    // under it, so a reader hears the picture once instead of the
                    // same three figures again from the middle (P6w).
                    val chartDescription = storagePieDescription(chartTitle, slices)
                    Box(Modifier.fillMaxWidth(), contentAlignment = Alignment.Center) {
                        StoragePie(slices, active, chartDescription, Modifier.size(220.dp))
                    }
                    // `w-full max-w-xs`: 320px at most, under the middle of the donut.
                    Box(Modifier.fillMaxWidth(), contentAlignment = Alignment.TopCenter) {
                        Column(Modifier.width(320.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                            // One collection of one-of-N choices, as the web's
                            // `role="listbox"` is: a row reads "n of m" and its state
                            // is the page's own word for it (P6w).
                            Column(Modifier.selectableGroup(), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                                slices.forEach { slice ->
                                    StorageLegendRow(slice = slice, active = slice.key == active.key, onSelect = { picked = slice.key })
                                }
                            }
                            // `mt-1 border-t … pt-2`: a hairline 4px below the legend, the figures 8px below it.
                            HorizontalDivider(thickness = 1.dp, color = MaterialTheme.hapiTokens.divider)
                            StorageTotal(
                                stringResource(R.string.settings_storage_total),
                                totalLabel,
                                Modifier.padding(top = 8.dp),
                            )
                        }
                    }
                }
                StoragePath(usage.path, Modifier.padding(top = 12.dp))
            }
        }
    }
}

/**
 * The donut as one sentence: what the chart is, then every slice by the page's
 * name for it and its share (web `StorageUsagePie`'s `<title>` + `<desc>`,
 * "SQLite files. Database 74%, Write-ahead log 20%, Shared memory 6%").
 *
 * The shares are the ones the legend shows ([StorageMath.formatPercent]), so a
 * reader who hears the picture first and then walks the legend hears the same
 * numbers, in the same words. Composable because every part of it is a string
 * of this app's — nothing here is formatted by hand.
 */
@Composable
private fun storagePieDescription(title: String, slices: List<StorageMath.Slice>): String {
    val separator = stringResource(R.string.settings_storage_pie_separator)
    val parts = slices.map { slice ->
        stringResource(
            R.string.settings_storage_pie_slice,
            stringResource(sliceLabelRes(slice.key)),
            StorageMath.formatPercent(slice.percent),
        )
    }
    return stringResource(R.string.settings_storage_pie_description, title, parts.joinToString(separator))
}

/** `tabular-nums`: figures of equal width, so the columns line up. */
private val TabularNumbers = TextStyle(fontFeatureSettings = "tnum")

/** One legend row (`role="option"`): 36px tall, 8px of padding, the dot, the name, the size, the share in 48px. */
@Composable
private fun StorageLegendRow(slice: StorageMath.Slice, active: Boolean, onSelect: () -> Unit) {
    val tokens = MaterialTheme.hapiTokens
    val color = if (active) tokens.fg else MaterialTheme.hapi.hint
    val text = MaterialTheme.typography.bodyMedium
    // The row's state, in the page's words (the web's `aria-selected`): a reader
    // hears whether this is the slice the donut's middle describes.
    val stateDescription = stringResource(
        if (active) R.string.settings_storage_legend_selected else R.string.settings_storage_legend_not_selected,
    )
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(8.dp))
            .background(if (active) tokens.secondaryBg else Color.Transparent)
            .selectable(selected = active, onClick = onSelect)
            .semantics { this.stateDescription = stateDescription }
            .padding(8.dp)
            .testTag("storage-legend-${slice.key.name.lowercase()}"),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Box(Modifier.size(10.dp).clip(CircleShape).background(sliceColor(slice.key)))
        Text(
            text = stringResource(sliceLabelRes(slice.key)),
            style = text.copy(fontWeight = FontWeight.Medium),
            color = color,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
            modifier = Modifier.weight(1f),
        )
        Text(text = UsageMath.formatBytes(slice.bytes), style = text.merge(TabularNumbers), color = color)
        Text(
            text = StorageMath.formatPercent(slice.percent),
            style = text.merge(TabularNumbers),
            color = color,
            textAlign = TextAlign.End,
            modifier = Modifier.width(48.dp).testTag("storage-share-${slice.key.name.lowercase()}"),
        )
    }
}

/** `TotalFooter`: the label and the figure, both 14px medium, 8px inside a row. */
@Composable
private fun StorageTotal(label: String, value: String, modifier: Modifier = Modifier) {
    val text = MaterialTheme.typography.bodyMedium.copy(fontWeight = FontWeight.Medium)
    Row(
        modifier = modifier.fillMaxWidth().padding(horizontal = 8.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Text(text = label, style = text, color = MaterialTheme.hapiTokens.fg, modifier = Modifier.weight(1f))
        Text(text = value, style = text.merge(TabularNumbers), color = MaterialTheme.hapiTokens.fg)
    }
}

/** `PathFooter`: over a hairline, 12px down — the label, then the path in monospace. */
@Composable
private fun StoragePath(path: String, modifier: Modifier = Modifier) {
    Column(modifier) {
        HorizontalDivider(thickness = 1.dp, color = MaterialTheme.hapiTokens.divider)
        Column(Modifier.padding(top = 12.dp)) {
        Text(
            text = stringResource(R.string.settings_storage_path),
            style = MaterialTheme.typography.bodySmall.copy(fontWeight = FontWeight.Medium),
            color = MaterialTheme.hapi.hint,
        )
        Text(
            text = path,
            style = MaterialTheme.typography.bodySmall.copy(fontFamily = HapiTypography.monoFamily),
            color = MaterialTheme.hapi.hint,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
            modifier = Modifier.padding(top = 2.dp),
        )
        }
    }
}

/**
 * Slice colors are the web's (`SLICE_FILL`): the link color, the link at 55%
 * over the hint color, and the hint color.
 */
@Composable
private fun sliceColor(key: StorageMath.SliceKey): Color {
    val link = MaterialTheme.hapiTokens.link
    return when (key) {
        StorageMath.SliceKey.DATABASE -> link
        StorageMath.SliceKey.WAL -> mixInSrgb(MaterialTheme.hapiTokens.hint, link, fractionOfSecond = 0.55f)
        StorageMath.SliceKey.SHM -> MaterialTheme.hapiTokens.hint
    }
}

/**
 * CSS `color-mix(in srgb, …)`: each sRGB channel of [first] and [second],
 * [fractionOfSecond] of the way from one to the other. (Compose's own `lerp`
 * does not mix where the browser does: the write-ahead log's gray came out
 * two levels off.)
 */
private fun mixInSrgb(first: Color, second: Color, fractionOfSecond: Float): Color {
    fun channel(shift: Int): Float {
        val a = (first.toArgb() shr shift) and 0xFF
        val b = (second.toArgb() shr shift) and 0xFF
        return (a + (b - a) * fractionOfSecond) / 255f
    }
    return Color(red = channel(16), green = channel(8), blue = channel(0))
}

private fun sliceLabelRes(key: StorageMath.SliceKey): Int = when (key) {
    StorageMath.SliceKey.DATABASE -> R.string.settings_storage_database
    StorageMath.SliceKey.WAL -> R.string.settings_storage_wal
    StorageMath.SliceKey.SHM -> R.string.settings_storage_shm
}

/**
 * The donut, 220px: a filled ring segment per slice — 58 to 88 from the
 * middle, to 96 for the slice the legend has chosen, which alone is at full
 * strength (the others are 82%). Angles come from [StorageMath.slices].
 */
@Composable
private fun StoragePie(
    slices: List<StorageMath.Slice>,
    active: StorageMath.Slice,
    /**
     * What the chart says to a reader (web `aria-labelledby` + `aria-desc`
     * on the `role="img"` svg): the title and every slice by name and share.
     * The picture is **one** node — the arcs carry nothing, and the readout in
     * the middle is hidden — so it is read exactly once (P6w).
     */
    description: String,
    modifier: Modifier = Modifier,
) {
    val colors = mapOf(
        StorageMath.SliceKey.DATABASE to sliceColor(StorageMath.SliceKey.DATABASE),
        StorageMath.SliceKey.WAL to sliceColor(StorageMath.SliceKey.WAL),
        StorageMath.SliceKey.SHM to sliceColor(StorageMath.SliceKey.SHM),
    )
    val centerLabel = stringResource(sliceLabelRes(active.key))
    Box(modifier.testTag("storage-pie").semantics(mergeDescendants = true) { contentDescription = description }) {
        Canvas(Modifier.fillMaxSize()) {
            val center = Offset(size.width / 2f, size.height / 2f)
            val inner = 58.dp.toPx()
            slices.forEach { slice ->
                val isActive = slice.key == active.key
                val outer = (if (isActive) 96.dp else 88.dp).toPx()
                val sweep = max(slice.endAngle - slice.startAngle, 0f)
                val color = colors.getValue(slice.key)
                val alpha = if (isActive) 1f else 0.82f
                if (sweep >= FULL_CIRCLE - 0.001f) {
                    // One slice is the whole ring.
                    drawCircle(
                        color = color,
                        radius = (outer + inner) / 2f,
                        center = center,
                        style = Stroke(width = outer - inner),
                    )
                } else {
                    // web `describeDonutArc`: out along the rim, in to the inner rim, back around it.
                    val ring = Path().apply {
                        arcTo(Rect(center - Offset(outer, outer), center + Offset(outer, outer)), slice.startAngle, sweep, true)
                        arcTo(Rect(center - Offset(inner, inner), center + Offset(inner, inner)), slice.startAngle + sweep, -sweep, false)
                        close()
                    }
                    drawPath(ring, color, alpha = alpha)
                }
            }
        }
        // `CenterReadout`: what the chosen slice is, how big, what share. Spoken
        // once, by the chart's own description above it — never twice (P6w).
        Column(
            modifier = Modifier
                .fillMaxSize()
                .clearAndSetSemantics {}
                .padding(horizontal = 24.dp),
            horizontalAlignment = Alignment.CenterHorizontally,
            verticalArrangement = Arrangement.Center,
        ) {
            Text(
                text = centerLabel,
                style = MaterialTheme.typography.bodySmall.copy(fontWeight = FontWeight.Medium),
                color = MaterialTheme.hapi.hint,
            )
            Text(
                text = UsageMath.formatBytes(active.bytes),
                style = MaterialTheme.typography.bodyLarge.copy(fontWeight = FontWeight.SemiBold),
                color = MaterialTheme.hapiTokens.fg,
                modifier = Modifier.padding(top = 2.dp),
            )
            Text(
                text = StorageMath.formatPercent(active.percent),
                style = MaterialTheme.typography.bodySmall.merge(TabularNumbers),
                color = MaterialTheme.hapi.hint,
            )
        }
    }
}

private const val FULL_CIRCLE = 360f
