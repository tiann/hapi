package app.hapi.companion.feature.settings

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.material3.MaterialTheme
import app.hapi.companion.ui.components.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import app.hapi.companion.R
import app.hapi.companion.ui.components.HapiAlertDialog
import app.hapi.companion.ui.components.HapiButton
import app.hapi.companion.ui.components.HapiButtonVariant
import app.hapi.companion.ui.components.HapiDialogDismissButton
import app.hapi.companion.ui.theme.HapiPalette
import app.hapi.companion.ui.theme.hapi
import app.hapi.companion.ui.theme.hapiTokens
import app.hapi.protocol.wire.SessionRestartResponse
import app.hapi.protocol.wire.SessionRestartRunResult

/**
 * "Restart this session": the question, then what the hub said came of it —
 * the native twin of `web/src/components/RestartSessionDialog.tsx`.
 *
 * A restart is not a request that failed when the session was left alone — the
 * hub answers `skipped` with the gate that left it (`busy`, `permission_needed`,
 * `not_dsh`, …) — so the answer is said with the same words the run's rows use
 * ([restartRowLine]), not as an error. A refusal the hub threw (403/404/409/429)
 * is said under the question that asked, in the operator's language by its code
 * and then its status ([restartRefusalWords]): the question stays open, so
 * nothing of it goes to a toast, and a `429 restart_too_soon` is a sentence
 * about waiting rather than a failure of the app.
 */
@Composable
internal fun RestartSessionDialog(
    state: SingleRestartState,
    /** The session's name for the question; the id's tail when the page has none (web `sessionName`). */
    sessionName: String,
    onConfirm: () -> Unit,
    onDismiss: () -> Unit,
) {
    if (!state.showing) return
    val starting = state.stage == SingleRestartStage.STARTING
    val outcome = state.outcome
    val row = outcome?.let { answer ->
        SessionRestartRunResult(
            sessionId = state.sessionId,
            machineId = "",
            flavor = "",
            status = answer.outcome,
            code = answer.code,
            reason = answer.reason,
        )
    }
    HapiAlertDialog(
        onDismissRequest = { if (!starting) onDismiss() },
        title = { Text(stringResource(R.string.restart_one_title)) },
        text = { Text(stringResource(R.string.restart_one_description, sessionName)) },
        content = {
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                if (state.busy) {
                    // A run of every session is going: the hub would refuse this one, and the run itself is ending this
                    // session's process. Said where the question is, not as a failure of the click.
                    Text(
                        text = stringResource(R.string.restart_one_busy),
                        style = MaterialTheme.typography.bodyMedium,
                        color = MaterialTheme.hapi.hint,
                        modifier = Modifier.testTag("restart-one-busy"),
                    )
                }
                val refusal = state.error
                if (refusal != null) {
                    Text(
                        text = stringResource(restartRefusalWords(refusal)),
                        style = MaterialTheme.typography.bodyMedium,
                        color = restartErrorColor(),
                        modifier = Modifier
                            .testTag("restart-one-error")
                            .semantics { liveRegion = LiveRegionMode.Polite },
                    )
                }
                if (row != null) {
                    val tone = restartRowTone(row)
                    val line = restartRowLine(row) ?: restartStatusLabel(row.status)?.let { RestartRowLine.Words(it) }
                    if (line != null) {
                        Text(
                            text = when (line) {
                                is RestartRowLine.Words -> stringResource(line.id)
                                is RestartRowLine.HubWords -> line.text
                            },
                            style = MaterialTheme.typography.bodyMedium,
                            color = when (tone) {
                                RestartRowTone.FAILED -> restartErrorColor()
                                RestartRowTone.RESTARTED -> restartOkColor()
                                else -> MaterialTheme.hapi.hint
                            },
                            modifier = Modifier
                                .testTag("restart-one-outcome")
                                .semantics { liveRegion = LiveRegionMode.Polite },
                        )
                    }
                }
            }
        },
        confirmButton = {
            HapiButton(
                label = stringResource(
                    if (starting) R.string.restart_one_confirming else R.string.restart_one_confirm,
                ),
                onClick = onConfirm,
                // The hub would refuse it while a run is going, and a settled answer needs no second ask.
                enabled = !starting && !state.busy && outcome == null,
                variant = HapiButtonVariant.Destructive,
                modifier = Modifier.testTag("restart-one-confirm"),
            )
        },
        dismissButton = {
            HapiDialogDismissButton(
                label = stringResource(R.string.dialog_close),
                enabled = !starting,
                onClick = onDismiss,
                modifier = Modifier.testTag("restart-one-close"),
            )
        },
    )
}

@Composable
private fun restartErrorColor(): Color =
    if (MaterialTheme.hapiTokens.isDark) HapiPalette.red400 else HapiPalette.red600

@Composable
private fun restartOkColor(): Color =
    if (MaterialTheme.hapiTokens.isDark) HapiPalette.emerald400 else HapiPalette.emerald700

/**
 * Why the menu's "Restart session" is not offered right now, or null when it
 * is — the web's `restartDisabledReason` (`SessionHeader.tsx:738-747`), plus
 * the run gate this app asks of the hub when the menu opens: asking while a run
 * is going would race that run's own end→resume of this very session.
 */
@Composable
internal fun restartMenuDisabledReason(state: SingleRestartState): String? = when {
    state.stage == SingleRestartStage.STARTING -> stringResource(R.string.restart_one_confirming)
    state.busy -> stringResource(R.string.restart_one_busy)
    else -> null
}
