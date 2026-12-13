package app.hapi.companion.feature.settings

import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.RowScope
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.MaterialTheme
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import app.hapi.companion.R
import app.hapi.companion.ui.components.Text
import app.hapi.companion.ui.theme.hapi
import app.hapi.companion.ui.theme.hapiTokens
import app.hapi.data.update.UpdateFailure

/**
 * "Check for update" — the About page's second card, and the whole of the
 * update flow as a page sees it: what is running, what the feed answers, the
 * download's progress, and the Install button that hands the verified APK to
 * Android.
 *
 * Every face is a function of [UpdatePanel] alone, so all seven (and the two
 * ways an install can be blocked) are drawn by a Compose test rather than by
 * driving a phone through GitHub.
 */
@Composable
internal fun SettingsUpdateSection(panel: UpdatePanel) {
    val state = panel.state
    SettingsSection(title = stringResource(R.string.settings_about_update_title)) {
        SettingsRow(
            label = stringResource(R.string.settings_about_update_current),
            value = panel.currentVersion,
            modifier = Modifier.testTag("settings-update-current"),
        )
        SettingsDivider()
        when (state.phase) {
            UpdatePhase.IDLE -> UpdateButtons {
                SettingsFilledButton(
                    label = stringResource(R.string.settings_about_update_check),
                    onClick = panel.onCheck,
                    modifier = Modifier.testTag("settings-update-check"),
                )
            }

            UpdatePhase.CHECKING -> UpdateLine(
                text = stringResource(R.string.settings_about_update_checking),
                tag = "settings-update-checking",
                dim = true,
            )

            UpdatePhase.UP_TO_DATE -> {
                UpdateLine(text = stringResource(R.string.settings_about_update_latest), tag = "settings-update-status")
                UpdateButtons {
                    SettingsSmallButton(
                        label = stringResource(R.string.settings_about_update_check_again),
                        onClick = panel.onCheck,
                        modifier = Modifier.testTag("settings-update-check"),
                    )
                }
            }

            UpdatePhase.AVAILABLE -> {
                val update = state.update
                if (update == null) {
                    // Not a face the view model produces; the retry is the honest answer.
                    UpdateLine(text = stringResource(R.string.settings_about_update_error_malformed), tag = "settings-update-error", error = true)
                } else {
                    SettingsRow(
                        label = stringResource(R.string.settings_about_update_available, update.versionName),
                        value = update.apk.sizeBytes.takeIf { it > 0 }?.let(UsageMath::formatBytes),
                        modifier = Modifier.testTag("settings-update-available"),
                    )
                    val notes = updateNotesPreview(update.notes)
                    if (notes.isNotEmpty()) {
                        Text(
                            text = notes,
                            style = MaterialTheme.typography.bodySmall,
                            color = MaterialTheme.hapi.hint,
                            maxLines = NOTES_MAX_LINES,
                            overflow = TextOverflow.Ellipsis,
                            modifier = Modifier
                                .padding(start = 12.dp, end = 12.dp, bottom = 12.dp)
                                .testTag("settings-update-notes"),
                        )
                    }
                    UpdateButtons {
                        SettingsFilledButton(
                            label = stringResource(R.string.settings_about_update_download),
                            onClick = panel.onDownload,
                            modifier = Modifier.testTag("settings-update-download"),
                        )
                    }
                }
            }

            UpdatePhase.DOWNLOADING -> {
                val progress = state.progress
                UpdateLine(
                    text = if (progress.known) {
                        stringResource(R.string.settings_about_update_downloading, progress.percent)
                    } else {
                        stringResource(R.string.settings_about_update_downloading_size, UsageMath.formatBytes(progress.bytesRead))
                    },
                    tag = "settings-update-progress",
                )
                Column(Modifier.fillMaxWidth().padding(start = 12.dp, end = 12.dp, bottom = 12.dp)) {
                    SettingsMeter(
                        fraction = progress.fraction,
                        height = 6.dp,
                        modifier = Modifier.testTag("settings-update-meter"),
                    )
                }
            }

            UpdatePhase.READY -> {
                val ready = state.update
                if (ready == null) {
                    // Not a face the view model produces; the retry is the honest answer.
                    UpdateLine(text = stringResource(R.string.settings_about_update_error_malformed), tag = "settings-update-error", error = true)
                } else {
                    UpdateLine(
                        text = stringResource(R.string.settings_about_update_ready, ready.versionName),
                        tag = "settings-update-ready",
                    )
                    InstallTroubleLine(state.installTrouble, panel)
                    UpdateButtons {
                        SettingsFilledButton(
                            label = stringResource(R.string.settings_about_update_install),
                            onClick = panel.onInstall,
                            modifier = Modifier.testTag("settings-update-install"),
                        )
                    }
                }
            }

            UpdatePhase.FAILED -> {
                UpdateLine(
                    text = state.failure?.let { updateFailureText(it) }
                        ?: stringResource(R.string.settings_about_update_error_malformed),
                    tag = "settings-update-error",
                    error = true,
                )
                UpdateButtons {
                    SettingsFilledButton(
                        label = stringResource(R.string.settings_about_update_retry),
                        onClick = panel.onRetry,
                        modifier = Modifier.testTag("settings-update-retry"),
                    )
                }
            }
        }
    }
}

/**
 * What stopped the installer from opening, if anything: the unknown-sources
 * sentence doubles as the way to the system switch, the missing-installer one
 * is just a sentence.
 */
@Composable
private fun InstallTroubleLine(trouble: InstallTrouble?, panel: UpdatePanel) {
    when (trouble) {
        InstallTrouble.UNKNOWN_SOURCES -> InstallNotice(
            text = stringResource(R.string.settings_about_update_unknown_sources),
            onOpenSettings = panel.onOpenInstallSettings,
        )

        InstallTrouble.NO_INSTALLER -> UpdateLine(
            text = stringResource(R.string.settings_about_update_no_installer),
            tag = "settings-update-notice",
            error = true,
        )

        null -> Unit
    }
}

/** One sentence under the card's first row: the panel's status, or its error. */
@Composable
private fun UpdateLine(text: String, tag: String, error: Boolean = false, dim: Boolean = false) {
    Text(
        text = text,
        style = MaterialTheme.typography.bodyMedium,
        color = when {
            error -> MaterialTheme.colorScheme.error
            dim -> MaterialTheme.hapi.hint
            else -> MaterialTheme.hapiTokens.fg
        },
        modifier = Modifier
            .fillMaxWidth()
            .padding(start = 12.dp, end = 12.dp, top = 12.dp, bottom = 12.dp)
            .testTag(tag),
    )
}

/** The row of buttons a face ends with (`px-3 pb-3`, 8px apart). */
@Composable
private fun UpdateButtons(content: @Composable RowScope.() -> Unit) {
    Row(
        modifier = Modifier.fillMaxWidth().padding(start = 12.dp, end = 12.dp, bottom = 12.dp),
        horizontalArrangement = Arrangement.spacedBy(8.dp),
        content = content,
    )
}

/**
 * The "unknown sources" line, tappable: the switch lives in the system's
 * app-info page, and the sentence says so — a tap goes there so the user does
 * not have to find it.
 */
@Composable
private fun InstallNotice(text: String, onOpenSettings: () -> Unit) {
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .clickable(role = Role.Button, onClick = onOpenSettings)
            .padding(start = 12.dp, end = 12.dp, bottom = 12.dp)
            .testTag("settings-update-notice"),
    ) {
        Text(
            text = text,
            style = MaterialTheme.typography.bodySmall,
            color = MaterialTheme.colorScheme.error,
        )
    }
}

/** One sentence per reason a step could not answer — the failure's own words. */
@Composable
internal fun updateFailureText(failure: UpdateFailure): String = when (failure) {
    UpdateFailure.Offline -> stringResource(R.string.settings_about_update_error_offline)
    UpdateFailure.RateLimited -> stringResource(R.string.settings_about_update_error_rate_limited)
    UpdateFailure.NoRelease -> stringResource(R.string.settings_about_update_error_no_release)
    UpdateFailure.NoApkAsset -> stringResource(R.string.settings_about_update_error_no_asset)
    UpdateFailure.MalformedRelease -> stringResource(R.string.settings_about_update_error_malformed)
    UpdateFailure.ChecksumMissing -> stringResource(R.string.settings_about_update_error_checksum_missing)
    UpdateFailure.Storage -> stringResource(R.string.settings_about_update_error_storage)
    is UpdateFailure.Http -> stringResource(R.string.settings_about_update_error_http, failure.status)
    is UpdateFailure.ChecksumMismatch -> stringResource(R.string.settings_about_update_error_checksum_mismatch)
}

/** How many lines of release notes the card shows before it clips (`…`). */
private const val NOTES_MAX_LINES = 24
