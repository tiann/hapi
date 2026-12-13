package app.hapi.companion.feature.chat

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.MaterialTheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import app.hapi.companion.R
import app.hapi.companion.ui.components.Text
import app.hapi.companion.ui.theme.HapiPalette
import app.hapi.companion.ui.theme.HapiTypography
import app.hapi.companion.ui.theme.hapi
import app.hapi.companion.ui.theme.hapiTokens
import app.hapi.protocol.wire.LastModelError
import app.hapi.protocol.wire.canShowModelErrorBridge

/**
 * The hub's record of the last model error the agent hit (web
 * `components/ModelErrorBanner.tsx`), under the header's other notices as
 * there: a card that says what kind of error, whether it is transient, and
 * what became of the turn — it failed mid-execution, or the agent had
 * claimed it done, which makes the work likely incomplete. Recovered (HAPI
 * bridged over it) is green, everything else amber.
 *
 * Its words, as on the web:
 *
 * - **Dismiss** asks the hub to acknowledge the record, for this device and
 *   every other; the banner goes when the hub says so ([onDismiss]).
 * - **Bridge & retry** — a Cursor session that is active, for an error that
 *   can be bridged ([canShowModelErrorBridge]) — asks the CLI to bridge over
 *   the transient failure and re-send the last message; **Bridging…** while
 *   the request is out or its outcome is awaited ([onBridge]).
 * - **View raw error** unfolds the error's own text.
 */
@Composable
internal fun ModelErrorBanner(
    banner: ChatViewModel.ModelErrorBannerUi,
    onDismiss: () -> Unit,
    onBridge: (() -> Unit)?,
    modifier: Modifier = Modifier,
) {
    val error = banner.error ?: return
    val state = error.uiState ?: return
    val recovered = state == LastModelError.State.RECOVERED
    val dark = MaterialTheme.hapiTokens.isDark
    val titleColor = if (recovered) (if (dark) HapiPalette.emerald400 else HapiPalette.emerald700)
    else (if (dark) HapiPalette.amber400 else HapiPalette.amber600)
    val shellBorder = (if (recovered) HapiPalette.emerald500 else HapiPalette.amber500).copy(alpha = 0.4f)
    val shellBg = (if (recovered) HapiPalette.emerald500 else HapiPalette.amber500).copy(alpha = 0.10f)
    val bridgeTone = if (dark) HapiPalette.amber300 else HapiPalette.amber700
    val tokens = MaterialTheme.hapiTokens
    val shape = RoundedCornerShape(6.dp)
    var showRaw by rememberSaveable(error.eventId) { mutableStateOf(false) }

    val title = stringResource(
        when (state) {
            LastModelError.State.RECOVERED -> R.string.model_error_banner_recovered_title
            LastModelError.State.BRIDGE_FAILED -> R.string.model_error_banner_bridge_failed_title
            LastModelError.State.UNRECOVERED -> R.string.model_error_banner_title
        },
        error.kind,
    )
    val body = when {
        recovered -> stringResource(R.string.model_error_banner_recovered_body)
        state == LastModelError.State.BRIDGE_FAILED -> stringResource(R.string.model_error_banner_bridge_failed_body)
        error.priorAssistantClaimsDone -> stringResource(R.string.model_error_banner_claimed_done)
        else -> stringResource(R.string.model_error_banner_mid_execution)
    }
    val showBridge = onBridge != null && error.canShowModelErrorBridge()

    // Web: `px-3 pt-3` around a card of `max-w-content`.
    Column(modifier.fillMaxWidth().padding(start = 12.dp, end = 12.dp, top = 12.dp)) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .clip(shape)
                .background(shellBg)
                .border(1.dp, shellBorder, shape)
                .padding(12.dp)
                .testTag("chat-model-error-banner")
                // Web: `role="alert" aria-live="assertive"`.
                .semantics { liveRegion = LiveRegionMode.Assertive },
            verticalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                // Web: the sign, `mt-0.5`, in the title's colour.
                Text(
                    text = if (recovered) "\u2713" else "\u26A0",
                    style = MaterialTheme.typography.bodySmall,
                    color = titleColor,
                    modifier = Modifier.padding(top = 2.dp),
                )
                Column(Modifier.weight(1f)) {
                    Row {
                        Text(
                            text = title,
                            style = MaterialTheme.typography.bodyMedium.copy(fontWeight = FontWeight.SemiBold),
                            color = titleColor,
                            modifier = Modifier.alignByBaseline(),
                        )
                        // Web: `({transient | non-transient})`, `text-xs font-normal opacity-70`, not once
                        // recovered — a space after the title, as there.
                        if (!recovered) {
                            Spacer(Modifier.width(4.dp).alignByBaseline())
                            Text(
                                text = "(" + stringResource(
                                    if (error.transient) R.string.model_error_banner_subtitle_transient
                                    else R.string.model_error_banner_subtitle_non_transient,
                                ) + ")",
                                style = MaterialTheme.typography.labelMedium,
                                color = titleColor.copy(alpha = 0.7f),
                                modifier = Modifier.alignByBaseline(),
                            )
                        }
                    }
                    Text(
                        text = body,
                        style = MaterialTheme.typography.labelMedium,
                        color = MaterialTheme.hapi.hint,
                        modifier = Modifier.padding(top = 2.dp),
                    )
                    if (showRaw) {
                        // Web: `max-h-24 overflow-auto rounded bg-black/10 p-2 text-xs font-mono`.
                        Text(
                            text = error.rawSnippet,
                            style = MaterialTheme.typography.labelMedium.copy(fontFamily = HapiTypography.monoFamily),
                            color = tokens.fg,
                            modifier = Modifier
                                .padding(top = 8.dp)
                                .heightIn(max = 96.dp)
                                .verticalScroll(rememberScrollState())
                                .background(Color.Black.copy(alpha = if (dark) 0.05f else 0.10f), RoundedCornerShape(4.dp))
                                .padding(8.dp)
                                .testTag("chat-model-error-raw"),
                        )
                    }
                }
            }
            // Web: `flex items-center gap-2 pl-6` — 32px words for a finger where the web has 20px ones.
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
                modifier = Modifier.padding(start = 24.dp).testTag("chat-model-error-actions"),
            ) {
                if (showBridge && onBridge != null) {
                    BannerWord(
                        label = stringResource(if (banner.bridging) R.string.model_error_banner_bridging else R.string.model_error_banner_bridge_retry),
                        onClick = onBridge,
                        enabled = !banner.bridging,
                        contentColor = bridgeTone,
                        border = HapiPalette.amber500.copy(alpha = 0.5f),
                        modifier = Modifier.testTag("chat-model-error-bridge"),
                    )
                }
                if (banner.bridgeFailed) {
                    Text(
                        text = stringResource(R.string.model_error_banner_bridge_failed),
                        style = MaterialTheme.typography.labelMedium,
                        color = bridgeTone,
                        modifier = Modifier.testTag("chat-model-error-bridge-failed"),
                    )
                }
                BannerWord(
                    label = stringResource(R.string.model_catalog_notice_dismiss),
                    onClick = onDismiss,
                    contentColor = tokens.fg,
                    border = tokens.border,
                    modifier = Modifier.testTag("chat-model-error-dismiss"),
                )
                BannerWord(
                    label = stringResource(R.string.model_error_banner_view_raw),
                    onClick = { showRaw = !showRaw },
                    contentColor = MaterialTheme.hapi.hint,
                    border = null,
                    modifier = Modifier.testTag("chat-model-error-view-raw"),
                )
            }
        }
    }
}

/**
 * One of the banner's words (web `rounded px-2 py-0.5 text-xs font-medium`),
 * with or without a hairline; at half strength while disabled
 * (`disabled:opacity-50`).
 */
@Composable
private fun BannerWord(
    label: String,
    onClick: () -> Unit,
    contentColor: Color,
    border: Color?,
    modifier: Modifier = Modifier,
    enabled: Boolean = true,
) {
    val shape = RoundedCornerShape(4.dp)
    Text(
        text = label,
        style = MaterialTheme.typography.labelMedium.copy(fontWeight = FontWeight.Medium),
        color = contentColor,
        maxLines = 2,
        modifier = modifier
            .graphicsLayer(alpha = if (enabled) 1f else 0.5f, shape = shape, clip = true)
            .let { if (border != null) it.border(1.dp, border, shape) else it }
            .clip(shape)
            .clickable(enabled = enabled, role = Role.Button, onClick = onClick)
            .heightIn(min = 32.dp)
            .padding(horizontal = 8.dp, vertical = 4.dp),
    )
}
