package app.hapi.companion.feature.share

import android.net.Uri
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material.icons.filled.Refresh
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.ListItem
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Scaffold
import app.hapi.companion.ui.components.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.TopAppBar
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import app.hapi.companion.R
import app.hapi.companion.feature.sessions.SessionListViewModel
import app.hapi.companion.ui.components.AgentFlavorIcon
import app.hapi.companion.ui.components.HapiMenuItem

import app.hapi.companion.ui.components.HapiChoiceDialog
import app.hapi.companion.ui.components.HapiDropdownMenu
import app.hapi.companion.ui.components.HapiAlertDialog
import app.hapi.companion.ui.components.HapiButtonVariant
import app.hapi.companion.ui.components.HapiDialogConfirmButton
import app.hapi.companion.ui.components.HapiDialogDismissButton
import java.io.File



/** A destination picker; list management actions deliberately stay on Home. */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun ShareScreen(
    batch: PendingShare,
    hubUrl: String,
    pairedHubs: List<String>,
    sessions: SessionListViewModel,
    target: ShareTargetController,
    onSwitchHub: (String) -> Unit,
    onRetryFile: (String) -> Unit,
    onRemoveFile: (String) -> Unit,
    onCancel: () -> Unit,
    onNewSession: ((batchId: String) -> Unit)? = null,
) {
    val list by sessions.uiState.collectAsState()
    val selection by target.state.collectAsState()
    var hubMenu by remember { mutableStateOf(false) }
    // Share payloads live under the inbox root (the graph builds the inbox
    // there); resolving the model per row keeps the copied file on hand.
    val context = LocalContext.current
    val shareRoot = remember(context) { File(context.applicationContext.noBackupFilesDir, ShareInbox.ROOT_DIR) }
    // The picker's preview (web `filterSharePickerSessions` over `prepareSidebarSessions`):
    // an empty box shows the newest `DEFAULT_SESSION_PREVIEW_LIMIT` active
    // sessions, and the ones past that are found by searching — which is what
    // the tail under the list says. Stopped sessions stay: restoring one is the
    // picker's own job here (web leaves them to the search).
    val pickerRows = remember(list.rows, list.searchQuery) {
        if (list.searchQuery.isNotBlank()) {
            list.rows
        } else {
            val shownActive = list.rows.asSequence()
                .filter { it.summary.active }
                .take(SharePickerSessions.DEFAULT_PREVIEW_LIMIT)
                .mapTo(HashSet()) { it.id }
            list.rows.filter { !it.summary.active || it.id in shownActive }
        }
    }
    // Web `countHiddenActiveSharePickerSessions`: the active sessions the
    // preview holds back, counted none while a search is narrowing the list.
    val hiddenActiveCount = remember(list.rows, list.searchQuery) {
        SharePickerSessions.countHiddenActiveSessions(
            sessions = list.rows.map { it.summary },
            query = list.searchQuery,
        )
    }
    BackHandler(onBack = onCancel)
    DisposableEffect(sessions) {
        sessions.start()
        onDispose { sessions.stop() }
    }
    Scaffold(
        topBar = {
            TopAppBar(
                // The page's own title is its heading (web `share/index.tsx`'s `h1`),
                // so a reader lands on it before the picker below.
                title = { Text(stringResource(R.string.share_title), modifier = Modifier.semantics { heading() }) },
                navigationIcon = { IconButton(onClick = onCancel) {
                    Icon(Icons.AutoMirrored.Filled.ArrowBack, stringResource(R.string.share_cancel))
                } },
                actions = {
                    Column {
                        TextButton(onClick = { hubMenu = true }, enabled = !selection.busy,
                            modifier = Modifier.testTag("share-hub")) {
                            Text(Uri.parse(hubUrl).authority ?: hubUrl, maxLines = 1, overflow = TextOverflow.Ellipsis,
                                modifier = Modifier.widthIn(max = 160.dp))
                        }
                        // P7c: the hub switch is a centred dialog, the same
                        // one the home header opens — the share picker is the
                        // other place a hub is chosen, and both should look alike.
                        if (hubMenu) {
                            HapiChoiceDialog(onDismissRequest = { hubMenu = false }, tag = "share-hub-menu") {
                                pairedHubs.forEach { hub ->
                                    HapiMenuItem(
                                        text = { Text(Uri.parse(hub).authority ?: hub) },
                                        checked = hub == hubUrl,
                                        onClick = { hubMenu = false; onSwitchHub(hub) },
                                    )
                                }
                            }
                        }
                    }
                },
            )
        },
        bottomBar = {
            if (onNewSession != null) {
                ShareNewSessionAction(
                    batch = batch,
                    busy = selection.busy || selection.confirmSessionId != null || selection.resolvedSessionId != null,
                    onNewSession = onNewSession,
                )
            }
        },
    ) { padding ->
        LazyColumn(Modifier.fillMaxSize().padding(padding).testTag("share-picker")) {
            item {
                Text(
                    stringResource(R.string.share_subtitle),
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                    modifier = Modifier.padding(horizontal = 16.dp, vertical = 8.dp),
                )
            }
            if (batch.text.isNotBlank()) item {
                Text(batch.text.take(600), maxLines = 4, overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.padding(16.dp))
            }
            items(batch.files, key = { it.id }) { file ->
                // Image attachments show the 64dp twin of the web share
                // preview's thumbnail; the inbox's copied payload is the source
                // once the copy landed (the status key re-resolves on arrival).
                val thumbnail = remember(file, shareRoot, batch.id) {
                    ShareThumbnails.model(shareRoot, batch.id, file)
                }
                ShareAttachmentRow(
                    file = file,
                    thumbnail = thumbnail,
                    busy = selection.busy,
                    onRetry = { onRetryFile(file.id) },
                    onRemove = { onRemoveFile(file.id) },
                )
            }
            item {
                if (batch.files.any { it.status == SharedFileStatus.Copying } || selection.busy) {
                    LinearProgressIndicator(Modifier.fillMaxWidth())
                }
                HorizontalDivider()
                Row(Modifier.fillMaxWidth().padding(start = 16.dp), horizontalArrangement = Arrangement.SpaceBetween) {
                    Text(stringResource(R.string.share_choose_session), modifier = Modifier.padding(vertical = 14.dp))
                    IconButton(onClick = sessions::refresh) { Icon(Icons.Default.Refresh, stringResource(R.string.share_refresh)) }
                }
                OutlinedTextField(
                    value = list.searchQuery, onValueChange = sessions::setSearchQuery,
                    placeholder = { Text(stringResource(R.string.share_search_hint)) }, singleLine = true,
                    modifier = Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 4.dp).testTag("share-search"),
                )
                if (list.isOffline) Text(stringResource(R.string.share_offline),
                    color = MaterialTheme.colorScheme.error, modifier = Modifier.padding(16.dp))
                if (selection.failedSessionId != null) {
                    Text(selection.error ?: stringResource(R.string.share_target_failed),
                        color = MaterialTheme.colorScheme.error, modifier = Modifier.padding(16.dp))
                    TextButton(onClick = { target.select(selection.failedSessionId!!) }) {
                        Text(stringResource(R.string.share_retry))
                    }
                }
                if (list.isRefreshing && !list.hasLoaded) CircularProgressIndicator(Modifier.padding(16.dp))
                else if (list.rows.isEmpty()) Text(stringResource(R.string.share_no_sessions), modifier = Modifier.padding(16.dp))
            }
            items(pickerRows, key = { "session:${it.id}" }) { row ->
                ListItem(
                    headlineContent = { Text(row.title, maxLines = 2, overflow = TextOverflow.Ellipsis) },
                    supportingContent = { Column {
                        listOfNotNull(row.projectLabel, row.machine?.label).joinToString(" · ").takeIf { it.isNotBlank() }?.let {
                            Text(it, maxLines = 2, overflow = TextOverflow.Ellipsis)
                        }
                        if (!row.summary.active) Text(stringResource(R.string.share_restore_label))
                    } },
                    leadingContent = { AgentFlavorIcon(row.flavor) },
                    modifier = Modifier.clickable(enabled = batch.canImport && !selection.busy) { target.select(row.id) }
                        .testTag("share-session-${row.id}"),
                )
            }
            // Web `share/index.tsx`: under the list, how many active sessions sit
            // past the picker's preview ("N more active sessions — search to find
            // them"). Only an empty query has such a tail: a search already shows
            // every match.
            if (hiddenActiveCount > 0) item("hidden-active-sessions") {
                Text(
                    stringResource(R.string.share_search_for_more, hiddenActiveCount),
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(horizontal = 16.dp, vertical = 8.dp)
                        .testTag("share-hidden-sessions"),
                )
            }
        }
    }
    selection.confirmSessionId?.let { sessionId ->
        HapiAlertDialog(
            onDismissRequest = target::dismissConfirmation,
            title = { Text(stringResource(R.string.share_restore_title)) },
            text = { Text(stringResource(R.string.share_restore_message)) },
            // A plain confirm on the web: both buttons secondary.
            confirmButton = {
                HapiDialogConfirmButton(stringResource(R.string.share_restore_confirm), onClick = { target.select(sessionId, confirmReopen = true) }, variant = HapiButtonVariant.Secondary)
            },
            dismissButton = { HapiDialogDismissButton(stringResource(R.string.share_cancel), onClick = target::dismissConfirmation) },
        )
    }
}

/**
 * One shared attachment row: filename, copy status/size, retry/remove, and —
 * for images — the 64dp rounded thumbnail (web `SharePreview`'s `h-16 w-16
 * rounded object-cover`). Non-image files keep the plain row, and an image
 * whose bytes cannot be read falls back to [ShareThumbnailFallback].
 */
@Composable
internal fun ShareAttachmentRow(
    file: SharedFile,
    thumbnail: Any?,
    busy: Boolean,
    onRetry: () -> Unit,
    onRemove: () -> Unit,
) {
    ListItem(
        headlineContent = { Text(file.filename, maxLines = 2, overflow = TextOverflow.Ellipsis) },
        supportingContent = { Text(when (file.status) {
            SharedFileStatus.Copying -> stringResource(R.string.share_copying)
            SharedFileStatus.Ready -> "${file.size / 1024} KiB"
            SharedFileStatus.TooLarge -> stringResource(R.string.share_too_large)
            SharedFileStatus.Unreadable -> stringResource(R.string.share_unreadable)
            SharedFileStatus.Interrupted -> stringResource(R.string.share_interrupted)
        }) },
        leadingContent = if (ShareThumbnails.isImage(file)) ({ ShareFileThumbnail(thumbnail) }) else null,
        trailingContent = {
            Row {
                if (file.status !in setOf(SharedFileStatus.Ready, SharedFileStatus.Copying)) {
                    TextButton(onClick = onRetry, enabled = !busy) {
                        Text(stringResource(R.string.share_retry))
                    }
                }
                TextButton(onClick = onRemove, enabled = !busy) {
                    Text(stringResource(R.string.share_remove))
                }
            }
        },
    )
}

/** Route creation does not bind the batch; only a successful spawn can do that. */
@Composable
internal fun ShareNewSessionAction(batch: PendingShare, busy: Boolean, onNewSession: (String) -> Unit) {
    OutlinedButton(
        onClick = { onNewSession(batch.id) },
        enabled = batch.canImport && batch.target == null && !busy,
        modifier = Modifier.fillMaxWidth().navigationBarsPadding()
            .padding(horizontal = 16.dp, vertical = 8.dp)
            .testTag("share-new-session"),
    ) {
        Text("+ ${stringResource(R.string.share_new_session)}")
    }
}
