package app.hapi.companion.ui.components

import androidx.compose.animation.core.animateDpAsState
import androidx.compose.animation.core.tween
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.minimumInteractiveComponentSize
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.shadow
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.toggleableState
import androidx.compose.ui.state.ToggleableState
import androidx.compose.ui.unit.IntOffset
import androidx.compose.ui.unit.dp
import app.hapi.companion.ui.theme.hapiTokens

/**
 * The web's toggle (`SettingsSwitch`): a 44×24 track that is the border token
 * when off and the accent when on, with a 20px thumb of the canvas color,
 * a soft shadow and a 20px travel. Material's minimum touch target still
 * applies around it.
 *
 * TalkBack: the thumb is a `switch` whose state it reads. On its own line it
 * names itself from [contentDescription] (the web's `aria-label` on the
 * checkbox); inside a row that carries the name — `SettingsSwitchRow` — the
 * caller hides it with `hideFromAccessibility()` so the row is the one target
 * and the name is said once, with the state.
 */
@Composable
fun HapiSwitch(
    checked: Boolean,
    onCheckedChange: ((Boolean) -> Unit)?,
    modifier: Modifier = Modifier,
    enabled: Boolean = true,
    contentDescription: String? = null,
) {
    val tokens = MaterialTheme.hapiTokens
    val on = checked && enabled
    val track = if (on) tokens.link else tokens.border
    val thumb by animateDpAsState(
        targetValue = if (on) 22.dp else 2.dp,
        animationSpec = tween(durationMillis = 150),
        label = "hapi-switch-thumb",
    )
    Box(
        modifier = modifier
            .minimumInteractiveComponentSize()
            .size(44.dp, 24.dp)
            .clip(RoundedCornerShape(12.dp))
            .background(track)
            .clickable(
                enabled = enabled && onCheckedChange != null,
                role = Role.Switch,
                onClick = { onCheckedChange?.invoke(!checked) },
            )
            .semantics {
                toggleableState = if (checked) ToggleableState.On else ToggleableState.Off
                if (contentDescription != null) this.contentDescription = contentDescription
            },
    ) {
        Box(
            Modifier
                .offset { IntOffset(thumb.roundToPx(), 0) }
                .size(20.dp)
                .shadow(1.dp, CircleShape)
                .clip(CircleShape)
                .background(tokens.bg),
        )
    }
}
