package app.hapi.companion.ui.components

import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import app.hapi.companion.ui.theme.hapiTokens

/**
 * Chrome's bare select (the web's `SelectControl` with nothing added): the chosen row in the given style — 16/24 in
 * the foreground colour, as the history dialog's directory filter has it; 14/20 or 12/16 on the directory browser page,
 * the second in the hint colour — and a 16px chevron 12px from the end. [options] and [first] (a row ahead of the
 * options, for "all directories") are the web's `<option>`s: what choosing one hands back, and what it says.
 */
@Composable
internal fun HapiBareSelect(
    selected: String,
    options: List<Pair<String, String>>,
    onSelect: (String) -> Unit,
    modifier: Modifier = Modifier,
    first: Pair<String, String>? = null,
    enabled: Boolean = true,
    height: Dp = 24.dp,
    style: TextStyle = MaterialTheme.typography.bodyLarge,
    color: Color = Color.Unspecified,
    tag: String = "hapi-bare-select",
) {
    var expanded by remember { mutableStateOf(false) }
    val tokens = MaterialTheme.hapiTokens
    val shown = options.firstOrNull { it.first == selected }?.second ?: first?.second ?: selected
    Box(modifier.fillMaxWidth()) {
        Row(
            Modifier
                .fillMaxWidth()
                .height(height)
                .clickable(enabled = enabled, role = Role.DropdownList) { expanded = true }
                .testTag(tag),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Text(
                text = shown,
                style = style,
                color = if (color == Color.Unspecified) tokens.fg else color,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.weight(1f),
            )
        }
        Icon(
            imageVector = HapiIcons.ChevronDown,
            contentDescription = null,
            tint = if (color == Color.Unspecified) tokens.fg else color,
            modifier = Modifier.align(Alignment.CenterEnd).padding(end = 12.dp).size(16.dp).alpha(if (enabled) 1f else 0.5f),
        )
        // P7c: the options come up as a centred dialog, like every other picker.
        if (expanded && enabled) {
            HapiChoiceDialog(onDismissRequest = { expanded = false }, tag = "$tag-menu") {
                (listOfNotNull(first) + options).forEach { (value, label) ->
                    HapiMenuItem(
                        text = { Text(label, maxLines = 1, overflow = TextOverflow.Ellipsis) },
                        onClick = {
                            expanded = false
                            onSelect(value)
                        },
                        checked = value == selected,
                    )
                }
            }
        }
    }
}
