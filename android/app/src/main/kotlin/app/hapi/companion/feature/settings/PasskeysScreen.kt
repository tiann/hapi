package app.hapi.companion.feature.settings

import android.os.Build
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.MaterialTheme
import app.hapi.companion.ui.components.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import app.hapi.companion.R
import app.hapi.companion.feature.passkey.CredentialManagerPasskeyPlatform
import app.hapi.companion.feature.passkey.findActivity
import app.hapi.companion.feature.passkey.passkeyIssueText
import app.hapi.companion.ui.components.HapiAlertDialog
import app.hapi.companion.ui.components.HapiDialogConfirmButton
import app.hapi.companion.ui.components.HapiDialogDismissButton
import app.hapi.companion.ui.components.HapiButton
import app.hapi.companion.ui.components.HapiButtonSize
import app.hapi.companion.ui.components.HapiButtonVariant
import app.hapi.companion.ui.theme.HapiPalette
import app.hapi.companion.ui.theme.hapi
import app.hapi.companion.ui.theme.hapiTokens
import app.hapi.protocol.wire.NativePasskeys
import app.hapi.protocol.wire.PasskeySummary
import java.time.Instant
import java.time.ZoneId
import java.util.Locale

/**
 * Settings → Passkeys (hub-scoped): this namespace's passkeys — when each
 * was added and last used, a line for one a token rotation has invalidated —
 * each with a "Remove" button, then "Add passkey". The rows, the button and
 * the wording are the web's (`components/settings/PasskeySettings.tsx`).
 * Add registers an `auth.hapi.run` passkey for both Web and App through
 * Credential Manager; delete asks for confirmation first.
 */
@Composable
fun PasskeysScreen(
    viewModel: PasskeysViewModel,
    onBack: () -> Unit,
) {
    LaunchedEffect(viewModel) { viewModel.start() }
    val state by viewModel.state.collectAsState()
    val busy by viewModel.busy.collectAsState()
    val notice by viewModel.notice.collectAsState()
    val context = LocalContext.current

    var showAddDialog by rememberSaveable { mutableStateOf(false) }
    var pendingDeleteId by rememberSaveable { mutableStateOf<String?>(null) }

    SettingsPage(
        title = stringResource(R.string.settings_passkeys),
        onBack = onBack,
        description = stringResource(R.string.settings_passkeys_description),
    ) {
        notice?.let { current ->
            PasskeysNotice(notice = current, onDismiss = viewModel::dismissNotice)
        }

        PasskeysCard(
            state = state,
            busy = busy,
            onAdd = { showAddDialog = true },
            onRemove = { pendingDeleteId = it },
            onRetry = viewModel::refresh,
        )
    }

    if (showAddDialog) {
        AddPasskeyDialog(
            onConfirm = { name ->
                showAddDialog = false
                // The system sheet needs the hosting Activity.
                context.findActivity()?.let { activity ->
                    viewModel.addPasskey(name, CredentialManagerPasskeyPlatform(activity))
                }
            },
            onDismiss = { showAddDialog = false },
        )
    }

    val deleteTarget = pendingDeleteId?.let { id ->
        (state as? PasskeysUiState.Data)?.passkeys?.firstOrNull { it.id == id }
    }
    if (deleteTarget != null) {
        HapiAlertDialog(
            onDismissRequest = { pendingDeleteId = null },
            title = { Text(stringResource(R.string.settings_passkeys_delete_title)) },
            text = {
                Text(
                    stringResource(
                        R.string.settings_passkeys_delete_message,
                        passkeyDisplayName(deleteTarget),
                    ),
                )
            },
            confirmButton = {
                HapiDialogConfirmButton(
                    stringResource(R.string.settings_passkeys_delete_confirm),
                    onClick = {
                        pendingDeleteId = null
                        viewModel.deletePasskey(deleteTarget.id)
                    },
                    variant = HapiButtonVariant.Destructive,
                )
            },
            dismissButton = {
                HapiDialogDismissButton(stringResource(R.string.settings_cancel), onClick = { pendingDeleteId = null })
            },
        )
    }
}

/**
 * The page's one card — the web's section without its description, which is
 * the page's own line here: the passkeys, then "Add passkey", 12px apart.
 * [nowMs] is the clock the "last used" figures are read against.
 */
@Composable
internal fun PasskeysCard(
    state: PasskeysUiState,
    busy: PasskeysBusy?,
    onAdd: () -> Unit,
    onRemove: (String) -> Unit,
    onRetry: () -> Unit,
    modifier: Modifier = Modifier,
    nowMs: Long = System.currentTimeMillis(),
) {
    SettingsCard(modifier.fillMaxWidth()) {
        Column(Modifier.padding(12.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
            when (val current = state) {
                is PasskeysUiState.Loading -> CircularProgressIndicator(
                    modifier = Modifier.size(16.dp),
                    strokeWidth = 2.dp,
                )

                is PasskeysUiState.Error -> PasskeysLoadError(message = current.message, onRetry = onRetry)

                is PasskeysUiState.Data -> if (current.passkeys.isNotEmpty()) {
                    Column {
                        current.passkeys.forEachIndexed { index, passkey ->
                            if (index > 0) SettingsDivider()
                            PasskeyRow(
                                passkey = passkey,
                                deleting = busy == PasskeysBusy.Deleting(passkey.id),
                                onDelete = { onRemove(passkey.id) },
                                nowMs = nowMs,
                            )
                        }
                    }
                }
            }
            // web: `disabled={add.isPending}` — a removal in flight does not wait it.
            HapiButton(
                label = stringResource(R.string.settings_passkeys_add),
                onClick = onAdd,
                enabled = busy != PasskeysBusy.Adding,
                leading = if (busy == PasskeysBusy.Adding) {
                    {
                        CircularProgressIndicator(
                            modifier = Modifier.size(16.dp),
                            strokeWidth = 2.dp,
                            color = MaterialTheme.hapiTokens.buttonText,
                        )
                    }
                } else {
                    null
                },
            )
        }
    }
}

/**
 * One passkey (web `PasskeyRow`): 8px above and below — its name at 14/20
 * medium, under it the RP ID, the day it was added and when it was last used
 * on one 12px line in the hint color — and "Remove", a small outlined button,
 * at the end of the row. One a token rotation has invalidated says so in red.
 */
@Composable
internal fun PasskeyRow(
    passkey: PasskeySummary,
    deleting: Boolean,
    onDelete: () -> Unit,
    nowMs: Long = System.currentTimeMillis(),
) {
    val zone = remember { ZoneId.systemDefault() }
    Row(
        modifier = Modifier.fillMaxWidth().padding(vertical = 8.dp).testTag("passkey-row"),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        Column(modifier = Modifier.weight(1f)) {
            Text(
                text = passkeyDisplayName(passkey),
                style = MaterialTheme.typography.bodyMedium.copy(fontWeight = FontWeight.Medium),
                color = MaterialTheme.hapiTokens.fg,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
            Text(
                text = passkeyDetails(passkey, nowMs, zone),
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.hapi.hint,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
            if (!passkey.valid) {
                Text(
                    text = stringResource(R.string.settings_passkeys_revoked),
                    style = MaterialTheme.typography.bodySmall,
                    color = HapiPalette.red500,
                    modifier = Modifier.testTag("passkey-revoked"),
                )
            }
        }
        // web: `disabled={props.deleting}` — only the removal in flight waits.
        HapiButton(
            label = stringResource(R.string.settings_passkeys_remove),
            onClick = onDelete,
            enabled = !deleting,
            variant = HapiButtonVariant.Outline,
            size = HapiButtonSize.Small,
        )
    }
}

/** The line under a passkey's name: `rpId · Added 2026/11/29 · last used 3d ago`. */
@Composable
private fun passkeyDetails(passkey: PasskeySummary, nowMs: Long, zone: ZoneId): String = buildList {
    add(passkey.rpId)
    add(stringResource(R.string.settings_passkeys_created, listDate(passkey.createdAt, zone)))
    passkey.lastUsedAt?.let { add(stringResource(R.string.settings_passkeys_last_used, relativeTime(it, nowMs))) }
}.joinToString(" · ")

/** The web's `formatRelativeTime`: "just now", "5m ago" and so on up to a week ago, the date beyond. */
@Composable
private fun relativeTime(timestampMs: Long, nowMs: Long): String {
    val delta = nowMs - timestampMs
    return when {
        delta < 60_000 -> stringResource(R.string.chat_share_turn_just_now)
        delta < 3_600_000 -> stringResource(R.string.chat_share_turn_minutes_ago, (delta / 60_000).toInt())
        delta < 86_400_000 -> stringResource(R.string.chat_share_turn_hours_ago, (delta / 3_600_000).toInt())
        delta < 7 * 86_400_000 -> stringResource(R.string.chat_share_turn_days_ago, (delta / 86_400_000).toInt())
        else -> listDate(timestampMs, ZoneId.systemDefault())
    }
}

/** The web's `formatSessionListDate`: `2026/11/29`. */
private fun listDate(timestampMs: Long, zone: ZoneId): String {
    val date = Instant.ofEpochMilli(timestampMs).atZone(zone)
    return String.format(Locale.US, "%04d/%02d/%02d", date.year, date.monthValue, date.dayOfMonth)
}

/** The list could not be read: the web's red line, with the hub's words under it and a way to try again. */
@Composable
private fun PasskeysLoadError(message: String?, onRetry: () -> Unit) {
    Row(
        modifier = Modifier.fillMaxWidth(),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        Column(Modifier.weight(1f)) {
            Text(
                text = stringResource(R.string.settings_load_error),
                style = MaterialTheme.typography.bodyMedium,
                color = HapiPalette.red500,
            )
            if (!message.isNullOrBlank()) {
                Text(text = message, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.hapi.hint)
            }
        }
        HapiButton(
            label = stringResource(R.string.settings_retry),
            onClick = onRetry,
            variant = HapiButtonVariant.Outline,
            size = HapiButtonSize.Small,
        )
    }
}

@Composable
private fun AddPasskeyDialog(
    onConfirm: (String) -> Unit,
    onDismiss: () -> Unit,
) {
    var name by rememberSaveable { mutableStateOf(defaultPasskeyName()) }
    val label = stringResource(R.string.settings_passkeys_name_label)
    HapiAlertDialog(
        onDismissRequest = onDismiss,
        title = { Text(stringResource(R.string.settings_passkeys_add)) },
        text = {
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                Text(
                    text = stringResource(R.string.settings_passkeys_add_message),
                    style = MaterialTheme.typography.bodyMedium,
                )
                SettingsTextField(
                    value = name,
                    onValueChange = { name = it },
                    enabled = true,
                    placeholder = label,
                    label = label,
                    tag = "passkey-name-field",
                    onDone = { onConfirm(name) },
                    onEscape = onDismiss,
                    modifier = Modifier.fillMaxWidth(),
                    maxLength = NativePasskeys.MAX_NAME_LENGTH,
                    autoFocus = true,
                )
            }
        },
        confirmButton = {
            HapiDialogConfirmButton(stringResource(R.string.settings_passkeys_add_confirm), onClick = { onConfirm(name) })
        },
        dismissButton = {
            HapiDialogDismissButton(stringResource(R.string.settings_cancel), onClick = onDismiss)
        },
    )
}

/**
 * What the last add or removal did, until it is dismissed. The web shows a
 * failure as a line of red text and says nothing after a success; here both
 * are a card with a way to dismiss them.
 */
@Composable
private fun PasskeysNotice(notice: PasskeysNotice, onDismiss: () -> Unit) {
    val failed = notice is PasskeysNotice.Failed
    SettingsCard(Modifier.fillMaxWidth()) {
        Row(
            modifier = Modifier.padding(start = 12.dp, end = 8.dp, top = 6.dp, bottom = 6.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            Text(
                text = when (notice) {
                    PasskeysNotice.Added -> stringResource(R.string.settings_passkeys_added)
                    PasskeysNotice.Deleted -> stringResource(R.string.settings_passkeys_deleted)
                    is PasskeysNotice.Failed -> passkeyIssueText(notice.issue)
                },
                style = MaterialTheme.typography.bodyMedium,
                color = if (failed) HapiPalette.red500 else MaterialTheme.hapiTokens.fg,
                modifier = Modifier.weight(1f),
            )
            HapiButton(
                label = stringResource(R.string.pairing_notice_dismiss),
                onClick = onDismiss,
                variant = HapiButtonVariant.Outline,
                size = HapiButtonSize.Small,
            )
        }
    }
}

/** A passkey with no name is "Passkey", as on the web. */
@Composable
private fun passkeyDisplayName(passkey: PasskeySummary): String =
    passkey.name?.takeIf { it.isNotBlank() } ?: stringResource(R.string.settings_passkeys_unnamed)

/** Default passkey name: the device model (e.g. "Pixel 9"), clamped to the hub limit. */
internal fun defaultPasskeyName(model: String? = Build.MODEL): String =
    model?.trim()?.take(NativePasskeys.MAX_NAME_LENGTH).orEmpty()
