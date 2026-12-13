package app.hapi.companion.feature.settings

import android.text.format.DateFormat
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.selection.toggleable
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.hideFromAccessibility
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import app.hapi.companion.R
import app.hapi.companion.ui.components.HapiSwitch
import app.hapi.companion.ui.components.Text
import app.hapi.companion.ui.theme.HapiPalette
import app.hapi.companion.ui.theme.hapi
import app.hapi.companion.ui.theme.hapiTokens
import app.hapi.data.api.ApiError
import app.hapi.protocol.catalog.AgentFlavor
import app.hapi.protocol.catalog.Flavors
import app.hapi.protocol.wire.AgentQuotaAccount
import app.hapi.protocol.wire.AgentQuotaBucket
import app.hapi.protocol.wire.UsageMachineQuotas
import java.text.SimpleDateFormat
import java.util.Date
import kotlin.math.roundToInt

/** One row of the quota card (web `usage.tsx` `visibleQuotaItems`): an account, or a machine that cannot report. */
internal sealed interface QuotaItem {
    data class Account(val account: AgentQuotaAccount, val machineLabel: String?) : QuotaItem
    data class MachineError(val machineLabel: String, val error: String) : QuotaItem
}

/**
 * The rows the card lists, in order: a machine that cannot report quotas as
 * one row, otherwise its accounts — skipping the ones that are simply not
 * installed ([unsupportedMessage] is the web's `unsupportedRunner`). The
 * machine's name is shown with each account only while there is more than one.
 */
internal fun quotaItems(machines: List<UsageMachineQuotas>, unsupportedMessage: String): List<QuotaItem> {
    val showMachineLabel = machines.size > 1
    val items = mutableListOf<QuotaItem>()
    for (machine in machines) {
        val label = machine.machineName.ifBlank { machine.machineId }
        val error = machine.error
        if (!machine.supported) {
            items += QuotaItem.MachineError(label, unsupportedMessage)
            continue
        }
        if (error != null && machine.accounts.isEmpty()) {
            items += QuotaItem.MachineError(
                label,
                if (error.contains("RPC method not available")) unsupportedMessage else error,
            )
            continue
        }
        for (account in machine.accounts) {
            if (!account.available && account.status == "unavailable") continue
            items += QuotaItem.Account(account, machineLabel = if (showMachineLabel) label else null)
        }
    }
    return items
}

/** The web's `AGENT_LABELS`, then the flavor's own name, then the id as it came. */
internal fun agentTitle(agent: String): String = when (agent) {
    "claude" -> "Claude Code"
    "agy" -> "Antigravity (agy)"
    else -> if (AgentFlavor.isKnown(agent)) Flavors.label(agent) else agent
}

/** Web `quotaBarColorClass`: 5% or less left is red, 20% or less amber, the rest the link color. */
internal fun quotaBarColor(remainingPercent: Double, link: Color): Color = when {
    remainingPercent <= 5 -> HapiPalette.red500
    remainingPercent <= 20 -> HapiPalette.amber500
    else -> link
}

/** The hub setting above the quotas (web `settings.usage.autoRefresh`). */
@Composable
internal fun UsageQuotaAutoRefreshSection(
    state: QuotaAutoRefreshUiState,
    onCheckedChange: (Boolean) -> Unit,
    onRetry: () -> Unit,
) {
    val checked = state.enabled
    val busy = state.loading || state.saving
    val loadFailed = state.loadFailure != null
    val failure = state.loadFailure ?: state.saveFailure
    // Older hubs omit the field. Until a value arrives there is no switch state to show.
    if (checked == null && !busy && failure == null) return

    val canChange = state.canChange && !loadFailed
    val toggle = if (checked == null) Modifier else Modifier.toggleable(
        value = checked,
        enabled = canChange,
        role = Role.Switch,
        onValueChange = onCheckedChange,
    )
    val description = failure?.let { it.message?.takeIf(String::isNotBlank) ?: it.toString() }
        ?: stringResource(R.string.quota_auto_refresh_desc)
    SettingsSection(title = stringResource(R.string.quota_auto_refresh_title)) {
        SettingsRow(
            label = stringResource(R.string.quota_auto_refresh_label),
            description = description,
            // The row is the switch: one target that merges its descendants, so
            // TalkBack reads the name, the note (or the failure) and the state
            // together and a tap anywhere on the row flips it. The note is a
            // live region — a save or a failure is said as it happens.
            modifier = toggle.semantics(mergeDescendants = true) { liveRegion = LiveRegionMode.Polite },
            trailing = {
                Row(
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    if (busy) CircularProgressIndicator(
                        modifier = Modifier.size(16.dp),
                        color = MaterialTheme.hapiTokens.link,
                        strokeWidth = 2.dp,
                    )
                    if (loadFailed && !busy) SettingsSmallButton(
                        label = stringResource(R.string.settings_retry),
                        onClick = onRetry,
                    )
                    if (checked != null) HapiSwitch(
                        checked = checked,
                        onCheckedChange = null,
                        // The row owns the name and the action: keep the last confirmed
                        // thumb position while disabled, and say nothing twice.
                        modifier = Modifier.semantics { hideFromAccessibility() }.alpha(if (canChange) 1f else 0.5f),
                    )
                }
            },
        )
    }
}

/**
 * The quotas block of the usage page (web `usage.tsx`): its title with the
 * refresh button at the end of the row, over a card — a line saying what went
 * wrong or that it is loading, or one row per account of every online machine.
 * While a refresh is in flight the quotas already loaded stay up, as on the web.
 */
@Composable
internal fun UsageQuotasSection(state: QuotaUiState, autoRefreshOff: Boolean = false, onRefresh: () -> Unit) {
    val status = (state.failure as? ApiError)?.status
    val refreshing = state.loading
    SettingsSection(
        title = stringResource(R.string.quota_title),
        description = if (autoRefreshOff) stringResource(R.string.quota_auto_refresh_off_hint) else null,
        // The web keeps its refresh button unless the hub answered 403.
        titleTrailing = if (status == 403) {
            null
        } else {
            {
                SettingsSmallButton(
                    label = stringResource(if (refreshing) R.string.quota_refreshing else R.string.quota_refresh),
                    onClick = onRefresh,
                    enabled = !refreshing,
                )
            }
        },
    ) {
        val items = quotaItems(state.snapshot?.machines.orEmpty(), stringResource(R.string.quota_runner))
        val failure = state.failure
        if (failure != null) {
            SettingsRow(
                label = stringResource(R.string.quota_error),
                description = quotaFailureMessage(failure, hasSnapshot = state.snapshot != null),
            )
        }
        when {
            refreshing && state.snapshot == null -> SettingsRow(label = stringResource(R.string.quota_loading))
            items.isEmpty() -> if (state.failure == null) SettingsEmptyRow(stringResource(R.string.quota_empty))
            else -> items.forEachIndexed { index, item ->
                if (index > 0) SettingsDivider()
                when (item) {
                    is QuotaItem.MachineError -> SettingsRow(label = item.machineLabel, description = item.error)
                    is QuotaItem.Account -> QuotaAccountCard(item.account, item.machineLabel)
                }
            }
        }
    }
}

/**
 * What the error row says under its label. The hub's own rejections read as
 * sentences (403: not the owner; 404: a hub too old to have quotas); after a
 * failed refresh that kept the old quotas, that is what it says.
 */
@Composable
private fun quotaFailureMessage(failure: Exception, hasSnapshot: Boolean): String {
    val status = (failure as? ApiError)?.status
    val message = failure.message
    return when (status) {
        403 -> stringResource(R.string.settings_owner_only)
        404 -> stringResource(R.string.quota_older_hub)
        else -> if (hasSnapshot) stringResource(R.string.quota_stale) else message ?: stringResource(R.string.quota_error)
    }
}

/** Web `AccountQuotaCard`: `px-3 py-3 space-y-2.5`. */
@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun QuotaAccountCard(account: AgentQuotaAccount, machineLabel: String?) {
    val tokens = MaterialTheme.hapiTokens
    Column(
        modifier = Modifier.padding(horizontal = 12.dp, vertical = 12.dp),
        verticalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        // The name and its chips wrap; the account sits at the end of their first line.
        val accountLabel = account.accountLabel
        BoxWithConstraints(Modifier.fillMaxWidth()) {
            // Long as it may be, the account keeps room for the name and its chips.
            val accountMaxWidth = maxWidth * 0.45f
            Row(
                modifier = Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                FlowRow(
                    modifier = Modifier.weight(1f),
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                    verticalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    Text(
                        text = agentTitle(account.agent),
                        style = MaterialTheme.typography.bodyMedium.copy(fontWeight = FontWeight.SemiBold),
                        color = tokens.fg,
                    )
                    machineLabel?.let {
                        QuotaChip(
                            it, tokens.hint, FontWeight.Normal,
                            Modifier.clip(RoundedCornerShape(4.dp)).background(tokens.subtleBg),
                            paddingHorizontal = 6.dp,
                        )
                    }
                    account.planLabel?.let {
                        QuotaChip(
                            it, tokens.fg, FontWeight.Medium,
                            // The hairline is part of the pill's 22px.
                            Modifier.clip(CircleShape).background(tokens.subtleBg).border(1.dp, tokens.border, CircleShape).padding(1.dp),
                        )
                    }
                    account.creditsLabel?.let {
                        QuotaChip(it, tokens.link, FontWeight.Normal, Modifier.clip(CircleShape).background(tokens.subtleBg))
                    }
                }
                if (!accountLabel.isNullOrBlank()) {
                    Text(
                        text = accountLabel,
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.hapi.hint,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                        textAlign = TextAlign.End,
                        modifier = Modifier.widthIn(max = accountMaxWidth),
                    )
                }
            }
        }

        if (account.buckets.isNotEmpty()) {
            Column(Modifier.padding(top = 2.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
                account.buckets.forEach { QuotaBucketRow(it) }
            }
        }

        // The runner's note, else what its status means (web `fallbackStatusNote`).
        val note = account.note?.takeIf { it.isNotBlank() } ?: when (account.status) {
            "unauthenticated" -> stringResource(R.string.quota_unauthenticated)
            "custom_provider" -> stringResource(R.string.quota_custom_provider)
            "error" -> stringResource(R.string.quota_error)
            else -> null
        }
        note?.let { Text(it, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.hapi.hint) }
    }
}

/**
 * One pill of an account's header: `text-[11px]`, 2px above and below and
 * [paddingHorizontal] (8px, `px-2`; the machine's name has 6px, `px-1.5`) at
 * the sides.
 */
@Composable
private fun QuotaChip(
    text: String,
    color: Color,
    weight: FontWeight,
    modifier: Modifier = Modifier,
    paddingHorizontal: Dp = 8.dp,
) {
    Text(
        text = text,
        style = MaterialTheme.typography.bodySmall.copy(fontSize = 11.sp, lineHeight = 16.5.sp, fontWeight = weight),
        color = color,
        maxLines = 1,
        modifier = modifier.padding(horizontal = paddingHorizontal, vertical = 2.dp),
    )
}

/** Web `QuotaBucketRow`: `space-y-1` — the label and the percentages, the bar, when it resets. */
@Composable
private fun QuotaBucketRow(bucket: AgentQuotaBucket) {
    val tokens = MaterialTheme.hapiTokens
    Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Text(
                text = bucket.label,
                style = MaterialTheme.typography.bodySmall.copy(fontWeight = FontWeight.Medium),
                color = tokens.fg,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.weight(1f),
            )
            Text(
                text = stringResource(
                    R.string.quota_remaining,
                    bucket.remainingPercent.roundToInt(),
                    bucket.usedPercent.roundToInt(),
                ),
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.hapi.hint,
            )
        }
        SettingsMeter(
            fraction = (bucket.remainingPercent / 100.0).coerceIn(0.0, 1.0).toFloat(),
            height = 6.dp,
            color = quotaBarColor(bucket.remainingPercent, tokens.link),
        )
        bucket.resetsAt?.takeIf { it != 0L }?.let { timestamp ->
            val context = LocalContext.current
            val locale = LocalConfiguration.current.locales[0]
            // The web's `month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit'`;
            // whether the day is split at noon is the device's setting here, the locale's there.
            val skeleton = if (DateFormat.is24HourFormat(context)) "MMMdHm" else "MMMdhhm"
            val pattern = DateFormat.getBestDateTimePattern(locale, skeleton)
            val date = SimpleDateFormat(pattern, locale).format(Date(timestamp))
            Text(
                text = stringResource(R.string.quota_resets, date),
                style = MaterialTheme.typography.bodySmall.copy(fontSize = 11.sp, lineHeight = 16.5.sp),
                color = MaterialTheme.hapi.hint,
            )
        }
    }
}
