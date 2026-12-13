package app.hapi.companion.feature.newsession

import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.ui.platform.LocalContext
import app.hapi.protocol.wire.LocalSessionItem
import app.hapi.protocol.wire.PiLocalSessionSummary

/**
 * Pi's history-import dialog. The web's `PiSessionImportDialog` is the shared `LocalSessionImportDialog` in Pi's
 * words, so it is here too: the amber warning, the count with Clear all and Select all, the directory and the search
 * once there is a list, the rows with the Imported pill — a red "Needs attention" after it where the local branch
 * diverged or failed — and the message count after the date. What a bulk import that kept the dialog open came to
 * is said in it, in red under the rows (the web says it in a toast over the dialog).
 *
 * Until 2026-12-05 this was a Material bottom sheet of its own.
 */
@Composable
fun PiSessionImportDialog(
    state: PiImportUiState,
    onDismiss: () -> Unit,
    onToggleSession: (String) -> Unit,
    onSelectAll: () -> Unit,
    onClearSelection: () -> Unit,
    onDirectoryFilterChange: (String) -> Unit,
    onSearchQueryChange: (String) -> Unit,
    onConfirm: () -> Unit,
) {
    val context = LocalContext.current
    val words = remember(context) { context.piImportStrings() }
    LocalSessionImportDialog(
        dialog = LocalImportUiState(
            open = true,
            loading = state.loading,
            sessions = state.sessions.map(PiLocalSessionSummary::asLocalSessionItem),
            selectedSessionId = state.selectedSessionId,
            dialogSelection = state.dialogSelection,
            directory = state.directoryFilter,
            query = state.searchQuery,
            importing = state.importing,
            importingAtCreate = state.importingAtCreate,
            notice = state.failedNotice,
        ),
        words = words,
        onDismiss = onDismiss,
        onToggle = onToggleSession,
        onSelectAll = onSelectAll,
        onClearSelection = onClearSelection,
        onDirectoryChange = onDirectoryFilterChange,
        onQueryChange = onSearchQueryChange,
        onConfirm = onConfirm,
    )
}

/** The same local history as the shared list reads one (`LocalSessionItem`); Pi's thinking level and leaf entry are not among them. */
private fun PiLocalSessionSummary.asLocalSessionItem(): LocalSessionItem = LocalSessionItem(
    id = id,
    title = title,
    lastUserMessage = lastUserMessage,
    cwd = cwd,
    file = file,
    modifiedAt = modifiedAt,
    model = model,
    messageCount = messageCount,
    hapiSessionId = hapiSessionId,
    importState = importState,
)
