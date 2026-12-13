package app.hapi.companion.ui.components

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.MaterialTheme
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import app.hapi.companion.ui.theme.HapiPalette
import app.hapi.companion.ui.theme.hapiTokens

/** Which of the web `Button`'s looks: `default`, `secondary`, `outline`, `destructive` (`components/ui/button.tsx`). */
enum class HapiButtonVariant { Filled, Secondary, Outline, Destructive }

/** Its sizes: `default` (36px, 16px at the sides) and `sm` (32px, 12px). */
enum class HapiButtonSize { Medium, Small }

/**
 * The web client's `Button`: 6px corners around 14/20 medium text, at half
 * strength while disabled. Filled with the button color, or with the
 * secondary one; outlined with a hairline; or red with white text for what
 * destroys. [leading] is drawn 8px before the label.
 *
 * Half strength is the web's `disabled:opacity-50`: the whole button, its
 * ground included. That is one layer round everything, always there — only
 * its alpha changes with [enabled]. It was `Modifier.alpha` put on and taken
 * off inside the chain, under the ground: a disabled button kept its ground
 * at full strength, and one that had just been enabled on screen lost its
 * drawing altogether (2026-12-05: the history dialog's Import, on a device).
 */
@Composable
fun HapiButton(
    label: String,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
    enabled: Boolean = true,
    variant: HapiButtonVariant = HapiButtonVariant.Filled,
    size: HapiButtonSize = HapiButtonSize.Medium,
    leading: (@Composable () -> Unit)? = null,
) {
    val tokens = MaterialTheme.hapiTokens
    val shape = RoundedCornerShape(6.dp)
    Row(
        modifier = modifier
            .height(if (size == HapiButtonSize.Medium) 36.dp else 32.dp)
            .graphicsLayer(alpha = if (enabled) 1f else 0.5f, shape = shape, clip = true)
            .let {
                when (variant) {
                    HapiButtonVariant.Filled -> it.background(tokens.button)
                    HapiButtonVariant.Secondary -> it.background(tokens.secondaryBg)
                    HapiButtonVariant.Destructive -> it.background(HapiPalette.red600)
                    HapiButtonVariant.Outline -> it
                }
            }
            .let { if (variant == HapiButtonVariant.Outline) it.border(1.dp, tokens.border, shape) else it }
            .clickable(enabled = enabled, role = Role.Button, onClick = onClick)
            .padding(horizontal = if (size == HapiButtonSize.Medium) 16.dp else 12.dp)
            .testTag("hapi-button"),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(8.dp, Alignment.CenterHorizontally),
    ) {
        leading?.invoke()
        Text(
            text = label,
            style = MaterialTheme.typography.bodyMedium.copy(fontWeight = FontWeight.Medium),
            color = when (variant) {
                HapiButtonVariant.Filled -> tokens.buttonText
                HapiButtonVariant.Destructive -> Color.White
                HapiButtonVariant.Secondary, HapiButtonVariant.Outline -> tokens.fg
            },
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
        )
    }
}
