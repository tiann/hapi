package app.hapi.companion.feature.sessions

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.defaultMinSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import app.hapi.companion.R
import app.hapi.companion.ui.components.HapiAlertDialog
import app.hapi.companion.ui.components.HapiButtonVariant
import app.hapi.companion.ui.components.HapiDialogConfirmButton
import app.hapi.companion.ui.components.HapiDialogDismissButton
import app.hapi.companion.ui.components.HapiIcons
import app.hapi.companion.ui.components.Text
import app.hapi.companion.ui.theme.HapiPalette
import app.hapi.companion.ui.theme.hapi
import app.hapi.companion.ui.theme.hapiTokens
import app.hapi.data.api.ApiError
import app.hapi.data.store.BotListState
import app.hapi.protocol.wire.BotDisplayStatus
import app.hapi.protocol.wire.BotStatusKey
import app.hapi.protocol.wire.BotStatusTone
import app.hapi.protocol.wire.BotSummary
import app.hapi.protocol.wire.botDisplayStatus
import app.hapi.protocol.wire.listableBots
import kotlin.coroutines.cancellation.CancellationException
import kotlinx.coroutines.launch

/**
 * The session list's "Bots" section (`web/src/components/Bots/BotsSection.tsx`).
 */
@Composable
fun BotsSection(
    state: BotListState,
    onOpenSession: (String) -> Unit,
    onArchiveBot: suspend (String) -> Unit,
    onRetry: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val tokens = MaterialTheme.hapiTokens
    val scope = rememberCoroutineScope()
    var archiveBusy by remember { mutableStateOf(false) }
    var archiveError by remember { mutableStateOf<String?>(null) }
    var archiveConfirmTarget by remember { mutableStateOf<BotSummary?>(null) }
    var dialogError by remember { mutableStateOf<String?>(null) }

    when (state) {
        BotListState.Loading, BotListState.Unsupported -> return
        is BotListState.Failed -> {
            Row(
                modifier = modifier
                    .fillMaxWidth()
                    .padding(horizontal = 8.dp, vertical = 6.dp)
                    .testTag("bots-section-error"),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Text(
                    text = stringResource(R.string.bots_section_load_failed),
                    fontSize = 12.sp,
                    color = if (tokens.isDark) HapiPalette.red400 else HapiPalette.red600,
                    modifier = Modifier.weight(1f),
                )
                Text(
                    text = stringResource(R.string.bots_ledger_retry),
                    fontSize = 12.sp,
                    fontWeight = FontWeight.Medium,
                    color = tokens.link,
                    modifier = Modifier
                        .clip(RoundedCornerShape(6.dp))
                        .clickable(onClick = onRetry)
                        .padding(horizontal = 8.dp, vertical = 4.dp)
                        .testTag("bots-section-retry"),
                )
            }
            return
        }
        is BotListState.Loaded -> {
            val listed = remember(state.bots) { listableBots(state.bots) }
            if (listed.isEmpty()) return

            Column(modifier = modifier.fillMaxWidth().padding(top = 4.dp).testTag("bots-section")) {
                Row(
                    modifier = Modifier.padding(horizontal = 8.dp, vertical = 4.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    Icon(
                        imageVector = HapiIcons.Bulb,
                        contentDescription = null,
                        tint = MaterialTheme.hapi.hint,
                        modifier = Modifier.size(14.dp),
                    )
                    Text(
                        text = stringResource(R.string.bots_section_title),
                        fontSize = 12.sp,
                        fontWeight = FontWeight.Medium,
                        color = MaterialTheme.hapi.hint,
                    )
                }
                listed.forEach { bot ->
                    BotRow(
                        bot = bot,
                        archiveBusy = archiveBusy,
                        onOpenSession = onOpenSession,
                        onArchiveImmediate = { botId ->
                            if (archiveBusy) return@BotRow
                            archiveBusy = true
                            archiveError = null
                            scope.launch {
                                try {
                                    onArchiveBot(botId)
                                } catch (c: CancellationException) {
                                    throw c
                                } catch (e: Exception) {
                                    archiveError = formatBotError(e) ?: null
                                } finally {
                                    archiveBusy = false
                                }
                            }
                        },
                        onArchiveRequest = { target ->
                            dialogError = null
                            archiveConfirmTarget = target
                        },
                    )
                }
                if (archiveError != null) {
                    Text(
                        text = archiveError ?: stringResource(R.string.bots_ledger_archive_failed),
                        fontSize = 12.sp,
                        color = if (tokens.isDark) HapiPalette.red400 else HapiPalette.red600,
                        modifier = Modifier.padding(horizontal = 8.dp, vertical = 4.dp),
                    )
                }
            }
        }
    }

    archiveConfirmTarget?.let { target ->
        val fallbackFail = stringResource(R.string.bots_ledger_archive_failed)
        HapiAlertDialog(
            onDismissRequest = { if (!archiveBusy) archiveConfirmTarget = null },
            title = { Text(stringResource(R.string.bots_row_archive_title, target.name)) },
            text = {
                Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    Text(stringResource(R.string.bots_ledger_archive_desc))
                    dialogError?.let { msg ->
                        Text(
                            text = msg,
                            fontSize = 12.sp,
                            color = if (tokens.isDark) HapiPalette.red400 else HapiPalette.red600,
                        )
                    }
                }
            },
            confirmButton = {
                HapiDialogConfirmButton(
                    label = stringResource(R.string.bots_ledger_archive_confirm),
                    variant = HapiButtonVariant.Destructive,
                    enabled = !archiveBusy,
                    onClick = {
                        if (archiveBusy) return@HapiDialogConfirmButton
                        archiveBusy = true
                        dialogError = null
                        scope.launch {
                            try {
                                onArchiveBot(target.id)
                                archiveConfirmTarget = null
                            } catch (c: CancellationException) {
                                throw c
                            } catch (e: Exception) {
                                dialogError = formatBotError(e) ?: fallbackFail
                            } finally {
                                archiveBusy = false
                            }
                        }
                    },
                )
            },
            dismissButton = {
                HapiDialogDismissButton(
                    label = stringResource(R.string.home_cancel),
                    enabled = !archiveBusy,
                    onClick = { archiveConfirmTarget = null },
                )
            },
        )
    }
}

@Composable
private fun BotRow(
    bot: BotSummary,
    archiveBusy: Boolean,
    onOpenSession: (String) -> Unit,
    onArchiveImmediate: (String) -> Unit,
    onArchiveRequest: (BotSummary) -> Unit,
) {
    val display = botDisplayStatus(bot) ?: return
    val tokens = MaterialTheme.hapiTokens
    val statusColor = when (display.tone) {
        BotStatusTone.NORMAL -> MaterialTheme.hapi.hint
        BotStatusTone.WARNING -> tokens.badgeWarningText
        BotStatusTone.DANGER -> if (tokens.isDark) HapiPalette.red400 else HapiPalette.red600
    }
    val statusText = stringResource(botStatusLabelRes(display))
    val needs = bot.counts.needsYou
    val homeSessionId = bot.homeChatSessionId

    var armedFailedArchive by remember(bot.id) { mutableStateOf(false) }

    Row(
        modifier = Modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(8.dp))
            .then(
                if (homeSessionId != null) {
                    Modifier.clickable { onOpenSession(homeSessionId) }
                } else {
                    Modifier.alpha(0.7f)
                },
            )
            .padding(start = 8.dp, end = 4.dp, top = 6.dp, bottom = 6.dp)
            .testTag("bot-row-${bot.id}"),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Column(modifier = Modifier.weight(1f)) {
            Text(
                text = bot.name,
                fontSize = 14.sp,
                color = tokens.fg,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
            // Web keeps the failure reason on the row's `title`; a phone has no hover, so it is a line of its own.
            if (bot.state == "failed") {
                bot.lastError?.takeIf { it.isNotBlank() }?.let { reason ->
                    Text(
                        text = reason,
                        fontSize = 11.sp,
                        color = MaterialTheme.hapi.hint,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                        modifier = Modifier.testTag("bot-row-error-${bot.id}"),
                    )
                }
            }
        }
        Text(
            text = statusText,
            fontSize = 11.sp,
            color = statusColor,
            maxLines = 1,
        )
        if (needs > 0) {
            val badgeText = if (needs > 99) "99+" else needs.toString()
            val badgeDesc = stringResource(R.string.bots_needs_you_badge, needs)
            Box(
                modifier = Modifier
                    .defaultMinSize(minWidth = 18.dp, minHeight = 16.dp)
                    .clip(CircleShape)
                    .background(HapiPalette.red600)
                    .padding(horizontal = 5.dp)
                    .semantics { contentDescription = badgeDesc }
                    .testTag("bot-needs-you-badge"),
                contentAlignment = Alignment.Center,
            ) {
                Text(
                    text = badgeText,
                    fontSize = 11.sp,
                    fontWeight = FontWeight.SemiBold,
                    color = Color.White,
                )
            }
        }
        if (homeSessionId == null && bot.state == "failed") {
            val label = stringResource(
                if (armedFailedArchive) R.string.bots_row_confirm_archive else R.string.bots_row_archive,
            )
            Box(
                modifier = Modifier
                    .clip(RoundedCornerShape(6.dp))
                    .then(if (armedFailedArchive) Modifier.background(HapiPalette.red600) else Modifier)
                    .clickable(enabled = !archiveBusy) {
                        if (armedFailedArchive) {
                            armedFailedArchive = false
                            onArchiveImmediate(bot.id)
                        } else {
                            armedFailedArchive = true
                        }
                    }
                    .padding(horizontal = 8.dp, vertical = 2.dp)
                    .testTag("bot-row-archive-${bot.id}"),
            ) {
                Text(
                    text = label,
                    fontSize = 11.sp,
                    color = if (armedFailedArchive) Color.White else MaterialTheme.hapi.hint,
                )
            }
        } else if (homeSessionId != null && bot.state != "creating") {
            IconButton(
                onClick = { onArchiveRequest(bot) },
                enabled = !archiveBusy,
                modifier = Modifier.size(28.dp).testTag("bot-row-archive-action-${bot.id}"),
            ) {
                Icon(
                    imageVector = HapiIcons.Archive,
                    contentDescription = stringResource(R.string.bots_ledger_archive),
                    tint = MaterialTheme.hapi.hint,
                    modifier = Modifier.size(16.dp),
                )
            }
        }
    }
}

private fun botStatusLabelRes(status: BotDisplayStatus): Int = when (status.key) {
    BotStatusKey.CREATING -> R.string.bots_status_creating
    BotStatusKey.RUNNING -> R.string.bots_status_running
    BotStatusKey.PAUSED -> R.string.bots_status_paused
    BotStatusKey.FAILED -> R.string.bots_status_failed
    BotStatusKey.MACHINE_OFFLINE -> R.string.bots_status_machine_offline
}

private fun formatBotError(error: Throwable): String? =
    error.message?.takeIf { it.isNotBlank() }
