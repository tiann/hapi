package app.hapi.companion.feature.chat.voice

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import kotlinx.coroutines.delay
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import app.hapi.companion.R
import app.hapi.companion.ui.components.HapiButton
import app.hapi.companion.ui.components.HapiButtonSize
import app.hapi.companion.ui.components.HapiButtonVariant
import app.hapi.companion.ui.components.Text
import app.hapi.companion.ui.theme.HapiPalette
import app.hapi.companion.ui.theme.hapiTokens
import app.hapi.protocol.wire.VoiceCatalogs

@Composable
fun VoiceStatusBar(
    state: VoiceAssistantState,
    onToggleMute: () -> Unit,
    onStop: () -> Unit,
    onDismissError: () -> Unit,
    modifier: Modifier = Modifier,
) {
    if (state is VoiceAssistantState.Idle) return
    LaunchedEffect(state) {
        if (state is VoiceAssistantState.Error) {
            delay(3_000L)
            onDismissError()
        }
    }
    val tokens = MaterialTheme.hapiTokens

    Surface(
        modifier = modifier.fillMaxWidth().testTag("voice-status-bar"),
        color = if (state is VoiceAssistantState.Error) tokens.badgeErrorBg else tokens.subtleBg,
    ) {
        Row(
            modifier = Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 8.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            val dotColor = when (state) {
                is VoiceAssistantState.Connected -> if (state.muted) tokens.badgeWarningText else tokens.badgeSuccessText
                is VoiceAssistantState.Connecting -> tokens.badgeWarningText
                is VoiceAssistantState.Error -> if (tokens.isDark) HapiPalette.red400 else HapiPalette.red600
                VoiceAssistantState.Idle -> tokens.border
            }
            Box(Modifier.size(8.dp).clip(CircleShape).background(dotColor))

            val label = when (state) {
                is VoiceAssistantState.Connecting -> stringResource(
                    R.string.chat_voice_status_connecting,
                    VoiceCatalogs.backendLabel(state.backend),
                )
                is VoiceAssistantState.Connected -> stringResource(
                    if (state.muted) R.string.chat_voice_status_muted else R.string.chat_voice_status_connected,
                    VoiceCatalogs.backendLabel(state.backend),
                )
                is VoiceAssistantState.Error -> when (state.kind) {
                    VoiceAssistantState.ErrorKind.NO_BACKEND -> stringResource(R.string.chat_voice_status_no_backend)
                    VoiceAssistantState.ErrorKind.ELEVENLABS_UNSUPPORTED -> stringResource(R.string.chat_voice_status_elevenlabs_unsupported)
                    VoiceAssistantState.ErrorKind.FAILED -> state.detail?.takeIf { it.isNotBlank() }
                        ?: stringResource(R.string.chat_voice_status_failed)
                }
                VoiceAssistantState.Idle -> ""
            }
            Text(
                text = label,
                style = MaterialTheme.typography.bodySmall,
                fontWeight = FontWeight.Medium,
                color = if (state is VoiceAssistantState.Error) {
                    if (tokens.isDark) HapiPalette.red400 else HapiPalette.red600
                } else {
                    tokens.fg
                },
                maxLines = 2,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.weight(1f),
            )

            when (state) {
                is VoiceAssistantState.Connected -> {
                    HapiButton(
                        label = stringResource(if (state.muted) R.string.chat_voice_status_unmute else R.string.chat_voice_status_mute),
                        onClick = onToggleMute,
                        size = HapiButtonSize.Small,
                        variant = HapiButtonVariant.Outline,
                    )
                    HapiButton(
                        label = stringResource(R.string.chat_voice_status_end),
                        onClick = onStop,
                        size = HapiButtonSize.Small,
                        variant = HapiButtonVariant.Destructive,
                    )
                }
                is VoiceAssistantState.Connecting -> {
                    HapiButton(
                        label = stringResource(R.string.chat_voice_status_end),
                        onClick = onStop,
                        size = HapiButtonSize.Small,
                        variant = HapiButtonVariant.Outline,
                    )
                }
                is VoiceAssistantState.Error -> {
                    HapiButton(
                        label = stringResource(R.string.home_cancel),
                        onClick = onDismissError,
                        size = HapiButtonSize.Small,
                        variant = HapiButtonVariant.Outline,
                    )
                }
                VoiceAssistantState.Idle -> Unit
            }
        }
    }
}
