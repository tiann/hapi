package app.hapi.companion.feature.newsession

import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.MaterialTheme
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import app.hapi.companion.R
import app.hapi.companion.ui.components.Text
import app.hapi.companion.ui.theme.HapiPalette
import app.hapi.companion.ui.theme.HapiTypography
import app.hapi.companion.ui.theme.hapiTokens

/**
 * A strip that offers to continue a local session's history (web
 * `LocalSessionImportActions`; `CodexImportActions` is the same box with its
 * own words): a row of the form whose parts are 8px apart — the title at 12/16
 * medium in the hint colour with a line at 11px under it that ends in an
 * ellipsis (the chosen session's title, else the description), and at the end
 * a word that clears what is chosen and a small outlined button that opens the
 * list. What failed is said under, in red.
 */
@Composable
internal fun ImportStrip(
    title: String,
    line: String,
    chooseLabel: String,
    clearLabel: String?,
    enabled: Boolean,
    onChoose: () -> Unit,
    onClear: () -> Unit,
    modifier: Modifier = Modifier,
    error: String? = null,
    /**
     * Whether Choose history can be pressed while a scan runs. The web's generic strip shows the scanning word
     * on a button that is pressed no more (`LocalSessionImportActions`: `disabled={props.isDisabled ||
     * props.isLoading}`); the codex and pi ones leave it pressed. Null keeps the strip's own rule.
     */
    chooseEnabled: Boolean? = null,
    extra: (@Composable () -> Unit)? = null,
) {
    val tokens = MaterialTheme.hapiTokens
    FormRow(gap = 8.dp, modifier = modifier) {
        Row(
            Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            // `min-w-0`: it is the description that gives way.
            Column(Modifier.weight(1f)) {
                Text(title, style = MaterialTheme.typography.bodySmall.copy(fontWeight = FontWeight.Medium), color = tokens.hint)
                // `truncate text-[11px]`: one line of 16.5px.
                Text(
                    text = line,
                    style = HapiTypography.wholeLines(TextStyle(fontSize = 11.sp, lineHeight = 16.5.sp, letterSpacing = 0.sp)),
                    color = tokens.hint,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
                if (clearLabel != null) {
                    Text(
                        text = clearLabel,
                        style = MaterialTheme.typography.bodySmall,
                        color = tokens.link,
                        modifier = Modifier
                            .alpha(if (enabled) 1f else 0.5f)
                            .clickable(enabled = enabled, onClick = onClear)
                            .padding(vertical = 2.dp),
                    )
                }
                SubtleButton(label = chooseLabel, onClick = onChoose, enabled = chooseEnabled ?: enabled, modifier = Modifier.testTag("new-session-choose-history"))
            }
        }
        error?.let { Text(it, style = MaterialTheme.typography.bodySmall, color = HapiPalette.red600) }
        extra?.invoke()
    }
}

/**
 * Codex-history inline section of the create form — port of web
 * `NewSession/CodexImportActions.tsx`: title, selected session's title or
 * the description, Clear (only while something is selected), Choose-history
 * (shows the loading label while a list load runs), and the load error.
 */
@Composable
fun CodexImportSection(
    state: CodexImportSectionUi,
    isDisabled: Boolean,
    onChooseHistory: () -> Unit,
    onClear: () -> Unit,
) {
    ImportStrip(
        title = stringResource(R.string.codex_sync_inline_title),
        line = state.selectedTitle ?: stringResource(R.string.codex_sync_inline_description),
        chooseLabel = stringResource(if (state.loading) R.string.codex_sync_loading else R.string.codex_sync_inline_choose),
        clearLabel = if (state.selectedTitle != null) stringResource(R.string.codex_sync_inline_clear) else null,
        enabled = !isDisabled,
        onChoose = onChooseHistory,
        onClear = onClear,
        modifier = Modifier.fillMaxWidth(),
        error = state.error,
    ) {
        // Duplicate detection failed after an otherwise successful bulk import
        // (web toasts `duplicates.detect.failed.*` — inline here, divergence).
        state.duplicateDetectError?.let { detail ->
            Column(verticalArrangement = Arrangement.spacedBy(2.dp)) {
                Text(
                    stringResource(R.string.codex_sync_duplicates_detect_failed_title),
                    style = MaterialTheme.typography.bodySmall.copy(fontWeight = FontWeight.Medium),
                    color = HapiPalette.red600,
                )
                Text(detail, style = MaterialTheme.typography.bodySmall, color = HapiPalette.red600)
            }
        }
    }
}
