package app.hapi.companion.feature.chat.trace

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.material3.MaterialTheme
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import app.hapi.companion.R
import app.hapi.companion.ui.components.HapiAlertDialog
import app.hapi.companion.ui.components.HapiDialogDismissButton
import app.hapi.companion.ui.components.Text
import app.hapi.companion.ui.theme.HapiPalette
import app.hapi.companion.ui.theme.hapi
import app.hapi.companion.ui.theme.hapiTokens

@Composable
fun SessionOpenTraceDialog(
    trace: SessionOpenTrace?,
    onDismiss: () -> Unit,
) {
    val tokens = MaterialTheme.hapiTokens
    HapiAlertDialog(
        onDismissRequest = onDismiss,
        title = { Text(stringResource(R.string.chat_open_trace_title)) },
        text = {
            Column(
                modifier = Modifier.fillMaxWidth().testTag("session-open-trace-dialog"),
                verticalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                if (trace == null) {
                    Text(
                        text = stringResource(R.string.chat_open_trace_none),
                        style = MaterialTheme.typography.bodyMedium,
                        color = MaterialTheme.hapi.hint,
                    )
                } else {
                    val firstLabel = trace.firstRowMs?.let(::formatOpenTraceMs) ?: "—"
                    val summary = if (!trace.done) {
                        stringResource(R.string.chat_open_trace_loading)
                    } else {
                        stringResource(
                            R.string.chat_open_trace_summary,
                            firstLabel,
                            formatOpenTraceMs(trace.settledMs ?: 0L),
                            trace.legs.size,
                            trace.rowCount,
                        )
                    }
                    val prefix = if (trace.fromCache) "${stringResource(R.string.chat_open_trace_cached)} · " else ""
                    Text(
                        text = "$prefix$summary",
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.hapi.hint,
                    )
                    trace.firstContentDrawMs?.let { elapsed ->
                        Text(
                            text = stringResource(R.string.chat_open_trace_first_draw, formatOpenTraceMs(elapsed)),
                            style = MaterialTheme.typography.bodySmall,
                            color = MaterialTheme.hapi.hint,
                        )
                    }
                    if (trace.legs.isNotEmpty()) {
                        Row(modifier = Modifier.fillMaxWidth()) {
                            Text(
                                text = stringResource(R.string.chat_open_trace_col_request),
                                style = MaterialTheme.typography.bodySmall,
                                color = MaterialTheme.hapi.hint,
                                modifier = Modifier.weight(1.4f),
                            )
                            Text(
                                text = stringResource(R.string.chat_open_trace_col_start),
                                style = MaterialTheme.typography.bodySmall,
                                color = MaterialTheme.hapi.hint,
                                textAlign = TextAlign.End,
                                modifier = Modifier.weight(1f),
                            )
                            Text(
                                text = stringResource(R.string.chat_open_trace_col_total),
                                style = MaterialTheme.typography.bodySmall,
                                color = MaterialTheme.hapi.hint,
                                textAlign = TextAlign.End,
                                modifier = Modifier.weight(1f),
                            )
                            Text(
                                text = stringResource(R.string.chat_open_trace_col_rows),
                                style = MaterialTheme.typography.bodySmall,
                                color = MaterialTheme.hapi.hint,
                                textAlign = TextAlign.End,
                                modifier = Modifier.weight(0.7f),
                            )
                        }
                        trace.legs.forEach { leg ->
                            val kindLabel = stringResource(
                                when (leg.kind) {
                                    OpenTraceLegKind.LATEST -> R.string.chat_open_trace_kind_latest
                                    OpenTraceLegKind.CATCH_UP -> R.string.chat_open_trace_kind_catchup
                                    OpenTraceLegKind.MANIFEST -> R.string.chat_open_trace_kind_manifest
                                    OpenTraceLegKind.DETAIL -> R.string.chat_open_trace_kind_detail
                                },
                            )
                            val suffix = if (leg.failed) " (${stringResource(R.string.chat_open_trace_failed)})" else ""
                            Row(modifier = Modifier.fillMaxWidth()) {
                                Text(
                                    text = "$kindLabel$suffix",
                                    style = MaterialTheme.typography.bodySmall,
                                    fontWeight = FontWeight.Medium,
                                    color = if (leg.failed) {
                                        if (tokens.isDark) HapiPalette.red400 else HapiPalette.red600
                                    } else {
                                        tokens.fg
                                    },
                                    modifier = Modifier.weight(1.4f),
                                )
                                Text(
                                    text = "+${leg.startMs}ms",
                                    style = MaterialTheme.typography.bodySmall,
                                    color = tokens.fg,
                                    textAlign = TextAlign.End,
                                    modifier = Modifier.weight(1f),
                                )
                                Text(
                                    text = formatOpenTraceMs(leg.totalMs),
                                    style = MaterialTheme.typography.bodySmall,
                                    color = tokens.fg,
                                    textAlign = TextAlign.End,
                                    modifier = Modifier.weight(1f),
                                )
                                Text(
                                    text = leg.rows?.toString() ?: "",
                                    style = MaterialTheme.typography.bodySmall,
                                    color = tokens.fg,
                                    textAlign = TextAlign.End,
                                    modifier = Modifier.weight(0.7f),
                                )
                            }
                        }
                    }
                    Text(
                        text = stringResource(R.string.chat_open_trace_note),
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.hapi.hint,
                    )
                }
            }
        },
        confirmButton = {
            HapiDialogDismissButton(
                label = stringResource(R.string.home_cancel),
                onClick = onDismiss,
            )
        },
    )
}
