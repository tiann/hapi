package app.hapi.companion.feature.chat

import androidx.annotation.StringRes
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import app.hapi.companion.R
import app.hapi.protocol.wire.ModelError

internal data class ModelErrorUi(
    val error: ModelError,
    val canBridge: Boolean,
    val bridging: Boolean,
    val busy: Boolean,
)

internal val ModelError.titleRes: Int
    @StringRes get() = when {
        retriedAndFailed == true -> R.string.chat_model_error_retry_failed
        recovered -> R.string.chat_model_error_recovered
        else -> R.string.chat_model_error
    }

/** Web `ModelErrorBanner.tsx`: the session's unacknowledged model error with Bridge and Dismiss. */
@Composable
internal fun ModelErrorBanner(ui: ModelErrorUi, onResolve: (eventId: String, bridge: Boolean) -> Unit) {
    val error = ui.error
    val colors = MaterialTheme.colorScheme
    Surface(
        modifier = Modifier.fillMaxWidth(),
        color = if (error.recovered) colors.surfaceContainerHigh else colors.errorContainer,
    ) {
        Column(Modifier.padding(start = 16.dp, end = 4.dp, top = 8.dp)) {
            Text(
                stringResource(error.titleRes, error.kind),
                style = MaterialTheme.typography.titleSmall,
                modifier = Modifier.semantics { liveRegion = LiveRegionMode.Polite },
            )
            if (error.priorAssistantClaimsDone && error.titleRes == R.string.chat_model_error) {
                Text(stringResource(R.string.chat_model_error_claimed_done), style = MaterialTheme.typography.bodySmall)
            }
            if (error.rawSnippet.isNotBlank()) {
                Text(
                    error.rawSnippet,
                    style = MaterialTheme.typography.bodySmall,
                    maxLines = 4,
                    overflow = TextOverflow.Ellipsis,
                )
            }
            Row {
                if (ui.canBridge || ui.bridging) {
                    TextButton(onClick = { onResolve(error.eventId, true) }, enabled = ui.canBridge && !ui.busy) {
                        Text(stringResource(if (ui.bridging) R.string.chat_model_error_bridging else R.string.chat_model_error_bridge))
                    }
                }
                TextButton(onClick = { onResolve(error.eventId, false) }, enabled = !ui.busy) {
                    Text(stringResource(R.string.notif_action_dismiss))
                }
            }
        }
    }
}
