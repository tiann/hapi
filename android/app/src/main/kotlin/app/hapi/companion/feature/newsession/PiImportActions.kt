package app.hapi.companion.feature.newsession

import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import app.hapi.companion.R

/**
 * Pi-history inline section of the create form — port of web
 * `NewSession/PiImportActions.tsx`: title, selected session's title or the
 * description, Clear (only while something is selected), Choose-history
 * (shows the scanning label while a scan runs), and the scan error.
 */
@Composable
fun PiImportActions(
    state: PiImportSectionUi,
    isDisabled: Boolean,
    onChooseHistory: () -> Unit,
    onClear: () -> Unit,
) {
    ImportStrip(
        title = stringResource(R.string.pi_import_inline_title),
        line = state.selectedTitle ?: stringResource(R.string.pi_import_inline_description),
        chooseLabel = stringResource(if (state.loading) R.string.pi_import_loading else R.string.pi_import_inline_choose),
        clearLabel = if (state.selectedTitle != null) stringResource(R.string.pi_import_inline_clear) else null,
        enabled = !isDisabled,
        onChoose = onChooseHistory,
        onClear = onClear,
        modifier = Modifier.fillMaxWidth(),
        error = state.error,
    )
}
