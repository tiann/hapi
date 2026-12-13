package app.hapi.companion.feature.chat.blocks

import androidx.compose.foundation.background
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material3.MaterialTheme
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.unit.dp
import app.hapi.companion.ui.components.Text
import app.hapi.companion.ui.theme.LocalHapiTypeStyles
import app.hapi.companion.ui.theme.hapi

/** A terminal-look text panel for tool stdout that is not shown as a code block. */
@Composable
internal fun TerminalText(text: String, modifier: Modifier = Modifier, isError: Boolean = false) {
    val colors = MaterialTheme.hapi
    Box(
        modifier = modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(10.dp))
            .background(colors.codeBackground)
            .horizontalScroll(rememberScrollState()),
    ) {
        SelectionContainer {
            Text(
                text = text,
                style = LocalHapiTypeStyles.current.code,
                softWrap = false,
                color = if (isError) MaterialTheme.colorScheme.error else colors.inlineCodeForeground,
                modifier = Modifier.padding(12.dp),
            )
        }
    }
}
