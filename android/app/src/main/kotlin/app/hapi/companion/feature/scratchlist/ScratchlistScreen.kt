package app.hapi.companion.feature.scratchlist

import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material.icons.filled.Add
import androidx.compose.material.icons.filled.Check
import androidx.compose.material.icons.filled.Close
import androidx.compose.material.icons.filled.Delete
import androidx.compose.material.icons.filled.KeyboardArrowDown
import androidx.compose.material.icons.filled.KeyboardArrowUp
import androidx.compose.material3.Button
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.FloatingActionButton
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Surface
import app.hapi.companion.feature.chat.showNotice
import app.hapi.companion.ui.components.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.TopAppBar
import androidx.compose.material3.OutlinedTextField
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.font.FontStyle
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.tooling.preview.Preview
import androidx.compose.ui.unit.dp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import app.hapi.companion.R
import app.hapi.companion.feature.sessions.relativeTimeLabel
import app.hapi.companion.ui.components.HapiNoteGlyph
import app.hapi.companion.ui.components.HapiPaperclipGlyph
import app.hapi.companion.ui.components.ZoomableImage
import app.hapi.companion.ui.components.ZoomableImageContent
import app.hapi.companion.ui.components.LocalHapiToasts
import app.hapi.companion.ui.components.ZoomableImageViewerDialog
import app.hapi.companion.ui.theme.HapiTheme
import app.hapi.companion.ui.theme.hapi
import app.hapi.data.store.ScratchlistEntryOps
import app.hapi.data.store.ScratchlistMoveDirection
import app.hapi.protocol.wire.ScratchlistAttachment
import app.hapi.protocol.wire.ScratchlistEntry
import coil.ImageLoader
import coil.compose.AsyncImage
import kotlinx.coroutines.delay
import app.hapi.companion.ui.components.HapiAlertDialog
import app.hapi.companion.ui.components.HapiButtonVariant
import app.hapi.companion.ui.components.HapiDialogConfirmButton
import app.hapi.companion.ui.components.HapiDialogDismissButton

import app.hapi.companion.ui.components.HapiAlertDialog


/**
 * Hub-scoped media plumbing for scratchlist attachments: the authed Coil
 * loader plus the attachment URL builder (both from `HubGraph`). Null loader
 * (previews, tests) degrades thumbnails to filename chips.
 */
data class ScratchlistMedia(
    val imageLoader: ImageLoader?,
    val attachmentUrl: (attachmentId: String) -> String?,
)

private fun isImageMime(mimeType: String): Boolean = mimeType.startsWith("image/")

/** Web `COPIED_FEEDBACK_MS`: how long the copied checkmark stays up. */
private const val COPIED_FEEDBACK_MS: Long = 1_500

/** A fresh token for each successful copy, even when the same entry is copied twice. */
private class CopyFeedback(val entryId: String)

/**
 * Per-session scratchlist workbench (B-M4d): notes/drafts parked until the
 * operator promotes them. Entry cards (text preview, age, attachment thumbs)
 * open an edit sheet; the FAB drafts a new note; "To composer" copies an
 * entry (text + rehydrated attachments) into the chat composer and "Send to
 * queue" delivers it as a durable-queue message (both wired by Navigation to
 * the chat ViewModel below this route; a promote in flight disables the
 * card's actions — web `busyEntryId`).
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun ScratchlistScreen(
    viewModel: ScratchlistViewModel,
    media: ScratchlistMedia,
    onBack: () -> Unit,
    modifier: Modifier = Modifier,
    /** null ⇒ the affordance is hidden (no chat composer below this route). */
    onSendToComposer: ((ScratchlistEntry) -> Unit)? = null,
    /**
     * "Send to queue" (web `handlePromoteToQueue`): stages attachments +
     * queue-sends the entry; true = hub accepted (the entry is then deleted).
     * null ⇒ hidden.
     */
    onSendToQueue: (suspend (ScratchlistEntry) -> Boolean)? = null,
) {
    val state by viewModel.uiState.collectAsState()
    val editorState by viewModel.editor.collectAsState()
    val busyPromoteEntryId by viewModel.busyPromoteEntryId.collectAsState()
    // Said into the app's toasts, wherever the user has gone by then.
    val toasts = LocalHapiToasts.current
    var viewerAttachment by remember { mutableStateOf<ScratchlistAttachment?>(null) }

    // Web `useCopiedFeedback`: single per-list copied entry, latest wins,
    // auto-cleared after 1500 ms.
    var copyFeedback by remember { mutableStateOf<CopyFeedback?>(null) }
    val feedback = copyFeedback
    LaunchedEffect(feedback) {
        if (feedback != null) {
            delay(COPIED_FEEDBACK_MS)
            if (copyFeedback === feedback) copyFeedback = null
        }
    }

    // Shortening an unsaved draft must not bypass confirmation for a long saved note.
    var confirmDeleteEntryId by remember { mutableStateOf<String?>(null) }
    val requestDelete: (String, String?) -> Unit = { entryId, draftText ->
        val savedText = state.entries.firstOrNull { it.entryId == entryId }?.text
        if (ScratchlistEntryOps.shouldConfirmDelete(savedText) || ScratchlistEntryOps.shouldConfirmDelete(draftText)) {
            confirmDeleteEntryId = entryId
        } else {
            viewModel.deleteEntry(entryId)
        }
    }

    DisposableEffect(viewModel) {
        viewModel.start()
        onDispose { viewModel.stop() }
    }

    val context = LocalContext.current
    LaunchedEffect(viewModel, context) {
        viewModel.events.collect { event ->
            when (event) {
                is ScratchlistEvent.Notice ->
                    toasts.showNotice(scratchlistNoticeText(context, event.notice))
            }
        }
    }

    Scaffold(
        modifier = modifier.fillMaxSize(),
        topBar = {
            TopAppBar(
                navigationIcon = {
                    IconButton(onClick = onBack) {
                        Icon(Icons.AutoMirrored.Filled.ArrowBack, contentDescription = stringResource(R.string.scratchlist_back))
                    }
                },
                title = {
                    Column {
                        Text(stringResource(R.string.scratchlist_title), style = MaterialTheme.typography.titleMedium)
                        Text(
                            text = when {
                                !state.isLoading && state.entries.isEmpty() ->
                                    stringResource(R.string.scratchlist_count_none)
                                state.entries.size == 1 -> stringResource(R.string.scratchlist_count_one)
                                else -> stringResource(R.string.scratchlist_count_many, state.entries.size)
                            },
                            style = MaterialTheme.typography.labelSmall,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                        )
                    }
                },
            )
        },
        floatingActionButton = {
            FloatingActionButton(onClick = { viewModel.openEditor(null) }) {
                Icon(Icons.Filled.Add, contentDescription = stringResource(R.string.scratchlist_new_note))
            }
        },
    ) { padding ->
        Column(
            modifier = Modifier
                .fillMaxSize()
                .padding(padding),
        ) {
            if (state.uploadsInFlight.isNotEmpty()) {
                LinearProgressIndicator(modifier = Modifier.fillMaxWidth())
            }
            when {
                state.isLoading -> CenteredHint { CircularProgressIndicator() }
                state.loadFailed -> LoadFailed(onRetry = viewModel::retry)
                state.entries.isEmpty() -> EmptyScratchlist()
                else -> LazyColumn(
                    modifier = Modifier.fillMaxSize(),
                    contentPadding = PaddingValues(horizontal = 12.dp, vertical = 10.dp),
                    verticalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    itemsIndexed(state.entries, key = { _, entry -> entry.entryId }) { index, entry ->
                        ScratchlistEntryCard(
                            entry = entry,
                            media = media,
                            canMoveUp = index > 0,
                            canMoveDown = index < state.entries.lastIndex,
                            copied = feedback?.entryId == entry.entryId,
                            busy = busyPromoteEntryId == entry.entryId,
                            onOpen = { viewModel.openEditor(entry) },
                            onSendToComposer = onSendToComposer?.let { send -> { send(entry) } },
                            onSendToQueue = onSendToQueue?.let { send ->
                                { viewModel.promoteToQueue(entry) { send(it) } }
                            },
                            onOpenAttachment = { viewerAttachment = it },
                            onMoveUp = { viewModel.moveEntry(entry.entryId, ScratchlistMoveDirection.UP) },
                            onMoveDown = { viewModel.moveEntry(entry.entryId, ScratchlistMoveDirection.DOWN) },
                            onCopy = {
                                // Web `safeCopyToClipboard(entry.text)`: text only,
                                // never attachments; silent no-op on failure.
                                val copied = runCatching {
                                    context.getSystemService(ClipboardManager::class.java)
                                        .setPrimaryClip(ClipData.newPlainText("HAPI", entry.text))
                                }.isSuccess
                                if (copied) copyFeedback = CopyFeedback(entry.entryId)
                            },
                            onDelete = { requestDelete(entry.entryId, null) },
                        )
                    }
                }
            }
        }
    }

    editorState?.let { editor ->
        ScratchlistEditorSheet(
            editor = editor,
            media = media,
            onDismiss = viewModel::dismissEditor,
            onTextChange = viewModel::setEditorText,
            onSave = viewModel::saveEditor,
            onDelete = editor.entryId?.let { id -> { requestDelete(id, editor.text) } },
            onAddAttachment = viewModel::addAttachment,
            onRemoveAttachment = viewModel::removeAttachment,
            onOpenAttachment = { viewerAttachment = it },
        )
    }

    viewerAttachment?.let { attachment ->
        AttachmentViewerDialog(
            attachment = attachment,
            media = media,
            onDismiss = { viewerAttachment = null },
        )
    }

    confirmDeleteEntryId?.let { entryId ->
        HapiAlertDialog(
            onDismissRequest = { confirmDeleteEntryId = null },
            title = { Text(stringResource(R.string.scratchlist_delete)) },
            text = { Text(stringResource(R.string.scratchlist_confirm_delete)) },
            confirmButton = {
                HapiDialogConfirmButton(
                    stringResource(R.string.scratchlist_delete),
                    onClick = {
                        confirmDeleteEntryId = null
                        viewModel.deleteEntry(entryId)
                    },
                    modifier = Modifier.testTag("scratchlist-confirm-delete"),
                    variant = HapiButtonVariant.Destructive,
                )
            },
            dismissButton = {
                HapiDialogDismissButton(
                    stringResource(R.string.scratchlist_cancel),
                    onClick = { confirmDeleteEntryId = null },
                    modifier = Modifier.testTag("scratchlist-cancel-delete"),
                )
            },
        )
    }
}

// ------------------------------------------------------------------- card --

@Composable
private fun ScratchlistEntryCard(
    entry: ScratchlistEntry,
    media: ScratchlistMedia,
    canMoveUp: Boolean,
    canMoveDown: Boolean,
    copied: Boolean,
    /** A "Send to queue" is in flight — every card action disables (web `isBusy`). */
    busy: Boolean,
    onOpen: () -> Unit,
    onSendToComposer: (() -> Unit)?,
    onSendToQueue: (() -> Unit)?,
    onOpenAttachment: (ScratchlistAttachment) -> Unit,
    onMoveUp: () -> Unit,
    onMoveDown: () -> Unit,
    onCopy: () -> Unit,
    onDelete: () -> Unit,
) {
    Surface(
        color = MaterialTheme.colorScheme.surfaceContainerLow,
        shape = RoundedCornerShape(14.dp),
        tonalElevation = 1.dp,
        onClick = onOpen,
        modifier = Modifier.fillMaxWidth(),
    ) {
        Column(modifier = Modifier.padding(horizontal = 14.dp, vertical = 10.dp)) {
            if (entry.attachments.isNotEmpty()) {
                AttachmentStrip(
                    attachments = entry.attachments,
                    media = media,
                    thumbSize = 64.dp,
                    onOpenAttachment = onOpenAttachment,
                )
                Spacer(modifier = Modifier.height(6.dp))
            }
            if (entry.text.isNotBlank()) {
                Text(
                    text = entry.text,
                    style = MaterialTheme.typography.bodyMedium,
                    maxLines = 4,
                    overflow = TextOverflow.Ellipsis,
                )
            } else {
                Text(
                    text = stringResource(R.string.scratchlist_attachment_only),
                    style = MaterialTheme.typography.bodyMedium,
                    fontStyle = FontStyle.Italic,
                    color = MaterialTheme.hapi.hint,
                )
            }
            // Web row actions: ↑/↓ (adjacent swap, disabled at the edges),
            // copy (icon swaps to a check while copied), delete. All of them
            // disable while a promote-to-queue for this entry is in flight.
            Row(modifier = Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.End) {
                IconButton(onClick = onMoveUp, enabled = canMoveUp && !busy) {
                    Icon(
                        Icons.Filled.KeyboardArrowUp,
                        contentDescription = stringResource(R.string.scratchlist_action_move_up),
                    )
                }
                IconButton(onClick = onMoveDown, enabled = canMoveDown && !busy) {
                    Icon(
                        Icons.Filled.KeyboardArrowDown,
                        contentDescription = stringResource(R.string.scratchlist_action_move_down),
                    )
                }
                IconButton(onClick = onCopy, enabled = !busy) {
                    if (copied) {
                        Icon(
                            Icons.Filled.Check,
                            contentDescription = stringResource(R.string.scratchlist_action_copied),
                        )
                    } else {
                        Icon(
                            painterResource(R.drawable.ic_content_copy),
                            contentDescription = stringResource(R.string.scratchlist_action_copy),
                        )
                    }
                }
                IconButton(onClick = onDelete, enabled = !busy) {
                    Icon(
                        Icons.Filled.Delete,
                        contentDescription = stringResource(R.string.scratchlist_delete),
                    )
                }
            }
            Row(verticalAlignment = Alignment.CenterVertically) {
                Text(
                    text = relativeTimeLabel(System.currentTimeMillis(), entry.updatedAt),
                    style = MaterialTheme.typography.labelSmall,
                    color = MaterialTheme.hapi.hint,
                )
                Spacer(modifier = Modifier.weight(1f))
                if (onSendToQueue != null) {
                    TextButton(
                        onClick = onSendToQueue,
                        enabled = !busy,
                        modifier = Modifier.testTag("scratchlist-send-to-queue"),
                    ) {
                        if (busy) {
                            CircularProgressIndicator(
                                modifier = Modifier.size(14.dp),
                                strokeWidth = 2.dp,
                            )
                            Spacer(modifier = Modifier.width(6.dp))
                        }
                        Text(
                            stringResource(R.string.scratchlist_action_promote_to_queue),
                            style = MaterialTheme.typography.labelMedium,
                        )
                    }
                }
                if (onSendToComposer != null) {
                    TextButton(onClick = onSendToComposer, enabled = !busy) {
                        Text(stringResource(R.string.scratchlist_to_composer), style = MaterialTheme.typography.labelMedium)
                    }
                }
            }
        }
    }
}

// ------------------------------------------------------------ attachments --

/**
 * Horizontal thumbnails: images render through the authed Coil loader, other
 * mime types (pdf/text) and loader-less previews degrade to filename chips.
 */
@Composable
private fun AttachmentStrip(
    attachments: List<ScratchlistAttachment>,
    media: ScratchlistMedia,
    thumbSize: androidx.compose.ui.unit.Dp,
    onOpenAttachment: (ScratchlistAttachment) -> Unit,
    onRemoveAttachment: ((ScratchlistAttachment) -> Unit)? = null,
) {
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .horizontalScroll(rememberScrollState()),
        horizontalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        attachments.forEach { attachment ->
            AttachmentThumb(
                attachment = attachment,
                media = media,
                thumbSize = thumbSize,
                onOpen = { onOpenAttachment(attachment) },
                onRemove = onRemoveAttachment?.let { remove -> { remove(attachment) } },
            )
        }
    }
}

/** One thumbnail (image via Coil, otherwise a filename chip) with an optional ✕ badge. */
@Composable
private fun AttachmentThumb(
    attachment: ScratchlistAttachment,
    media: ScratchlistMedia,
    thumbSize: androidx.compose.ui.unit.Dp,
    onOpen: () -> Unit,
    onRemove: (() -> Unit)? = null,
) {
    val url = media.attachmentUrl(attachment.id)
    Box {
        if (media.imageLoader != null && url != null && isImageMime(attachment.mimeType)) {
            AsyncImage(
                model = url,
                imageLoader = media.imageLoader,
                contentDescription = attachment.filename,
                contentScale = ContentScale.Crop,
                modifier = Modifier
                    .size(thumbSize)
                    .clip(RoundedCornerShape(10.dp))
                    .clickable { onOpen() },
            )
        } else {
            Surface(
                color = MaterialTheme.colorScheme.surfaceContainerHigh,
                shape = RoundedCornerShape(10.dp),
                modifier = Modifier.size(thumbSize),
                onClick = onOpen,
            ) {
                Box(contentAlignment = Alignment.Center, modifier = Modifier.padding(4.dp)) {
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        Icon(
                            imageVector = HapiPaperclipGlyph,
                            contentDescription = null,
                            tint = MaterialTheme.colorScheme.onSurfaceVariant,
                            modifier = Modifier.size(14.dp),
                        )
                        Spacer(modifier = Modifier.width(3.dp))
                        Text(
                            text = attachment.filename,
                            style = MaterialTheme.typography.labelSmall,
                            maxLines = 3,
                            overflow = TextOverflow.Ellipsis,
                        )
                    }
                }
            }
        }
        if (onRemove != null) {
            Surface(
                color = MaterialTheme.colorScheme.inverseSurface,
                contentColor = MaterialTheme.colorScheme.inverseOnSurface,
                shape = CircleShape,
                onClick = onRemove,
                modifier = Modifier
                    .align(Alignment.TopEnd)
                    .padding(2.dp)
                    .size(20.dp),
            ) {
                Box(contentAlignment = Alignment.Center) {
                    Icon(
                        imageVector = Icons.Default.Close,
                        contentDescription = null,
                        modifier = Modifier.size(12.dp),
                    )
                }
            }
        }
    }
}

// ----------------------------------------------------------------- editor --

/**
 * Edit sheet: text field + attachment strip (any-type file picker, remove,
 * spinner while a file imports/uploads) + Delete for existing entries + Save.
 *
 * P7c: a centred dialog (was a bottom sheet). It is a form, not a menu — the
 * one sheet whose content is an editor — and a dialog is where the rest of the
 * app's forms live; the sheet's chrome (16dp top radius, a scrim that stopped
 * at the status bar) is retired with it.
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun ScratchlistEditorSheet(
    editor: ScratchlistEditorState,
    media: ScratchlistMedia,
    onDismiss: () -> Unit,
    onTextChange: (String) -> Unit,
    onSave: () -> Unit,
    onDelete: (() -> Unit)?,
    onAddAttachment: (android.net.Uri) -> Unit,
    onRemoveAttachment: (ScratchlistAttachment) -> Unit,
    onOpenAttachment: (ScratchlistAttachment) -> Unit,
) {
    // Web `scratchlistAttachmentAdapter` accept: '*' — the picker filters no
    // type (pdf/text/svg reachable, not just photos). Guardrails stay on the
    // hub side (mime whitelist / sizes / count), mirrored client-side by
    // ScratchlistAttachmentGuard; web has no extra client pre-checks either.
    val pickAttachment = rememberLauncherForActivityResult(
        ActivityResultContracts.OpenDocument(),
    ) { uri -> uri?.let(onAddAttachment) }

    HapiAlertDialog(
        onDismissRequest = onDismiss,
        showCloseButton = false,
        content = {
        Column(modifier = Modifier.padding(horizontal = 16.dp)) {
            Text(
                text = stringResource(
                    if (editor.entryId == null) R.string.scratchlist_new_note else R.string.scratchlist_edit_note,
                ),
                style = MaterialTheme.typography.titleMedium,
            )
            Spacer(modifier = Modifier.height(10.dp))
            OutlinedTextField(
                value = editor.text,
                onValueChange = onTextChange,
                placeholder = { Text(stringResource(R.string.scratchlist_placeholder)) },
                minLines = 3,
                maxLines = 8,
                modifier = Modifier.fillMaxWidth().testTag("scratchlist-editor-text"),
            )
            Spacer(modifier = Modifier.height(10.dp))
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .horizontalScroll(rememberScrollState()),
                horizontalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                editor.attachments.forEach { attachment ->
                    AttachmentThumb(
                        attachment = attachment,
                        media = media,
                        thumbSize = 72.dp,
                        onOpen = { onOpenAttachment(attachment) },
                        onRemove = { onRemoveAttachment(attachment) },
                    )
                }
                if (editor.isUploading) {
                    Surface(
                        color = MaterialTheme.colorScheme.surfaceContainerHigh,
                        shape = RoundedCornerShape(10.dp),
                        modifier = Modifier.size(72.dp),
                    ) {
                        Box(contentAlignment = Alignment.Center) {
                            CircularProgressIndicator(modifier = Modifier.size(20.dp), strokeWidth = 2.dp)
                        }
                    }
                } else {
                    Surface(
                        color = MaterialTheme.colorScheme.surfaceContainerHigh,
                        shape = RoundedCornerShape(10.dp),
                        onClick = { pickAttachment.launch(arrayOf("*/*")) },
                        modifier = Modifier.size(72.dp),
                    ) {
                        Box(contentAlignment = Alignment.Center) {
                            Icon(Icons.Filled.Add, contentDescription = stringResource(R.string.scratchlist_add_attachment))
                        }
                    }
                }
            }
            Spacer(modifier = Modifier.height(12.dp))
            Row(verticalAlignment = Alignment.CenterVertically) {
                if (onDelete != null) {
                    TextButton(onClick = onDelete) {
                        Text(stringResource(R.string.scratchlist_delete), color = MaterialTheme.colorScheme.error)
                    }
                }
                Spacer(modifier = Modifier.weight(1f))
                TextButton(onClick = onDismiss) { Text(stringResource(R.string.scratchlist_cancel)) }
                Spacer(modifier = Modifier.width(6.dp))
                Button(onClick = onSave, enabled = !editor.isUploading) {
                    Text(stringResource(R.string.scratchlist_save))
                }
            }
            Spacer(modifier = Modifier.height(24.dp))
        }
        },
    )
}

// ----------------------------------------------------------------- viewer --

/** Full-screen attachment viewer (the shared zoomable image viewer). */
@Composable
private fun AttachmentViewerDialog(
    attachment: ScratchlistAttachment,
    media: ScratchlistMedia,
    onDismiss: () -> Unit,
) {
    val url = media.attachmentUrl(attachment.id)
    if (media.imageLoader == null || url == null || !isImageMime(attachment.mimeType)) {
        onDismiss()
        return
    }
    ZoomableImageViewerDialog(
        images = listOf(ZoomableImage(ZoomableImageContent.Loaded(url, media.imageLoader), attachment.filename)),
        onDismiss = onDismiss,
    )
}

// ----------------------------------------------------------------- states --

@Composable
private fun CenteredHint(content: @Composable () -> Unit) {
    Column(
        modifier = Modifier.fillMaxSize(),
        verticalArrangement = Arrangement.Center,
        horizontalAlignment = Alignment.CenterHorizontally,
    ) {
        content()
    }
}

@Composable
private fun LoadFailed(onRetry: () -> Unit) {
    Column(
        modifier = Modifier
            .fillMaxSize()
            .padding(32.dp),
        verticalArrangement = Arrangement.Center,
        horizontalAlignment = Alignment.CenterHorizontally,
    ) {
        Text(text = stringResource(R.string.scratchlist_load_failed), style = MaterialTheme.typography.titleMedium)
        Spacer(modifier = Modifier.height(8.dp))
        Text(
            text = stringResource(R.string.scratchlist_check_connection),
            style = MaterialTheme.typography.bodyMedium,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
        )
        Spacer(modifier = Modifier.height(12.dp))
        TextButton(onClick = onRetry) { Text(stringResource(R.string.scratchlist_retry)) }
    }
}

@Composable
private fun EmptyScratchlist() {
    Column(
        modifier = Modifier
            .fillMaxSize()
            .padding(32.dp),
        verticalArrangement = Arrangement.Center,
        horizontalAlignment = Alignment.CenterHorizontally,
    ) {
        Icon(
            imageVector = HapiNoteGlyph,
            contentDescription = null,
            tint = MaterialTheme.hapi.hint,
            modifier = Modifier.size(34.dp),
        )
        Spacer(modifier = Modifier.height(8.dp))
        Text(text = stringResource(R.string.scratchlist_empty_title), style = MaterialTheme.typography.titleMedium)
        Spacer(modifier = Modifier.height(8.dp))
        Text(
            text = stringResource(R.string.scratchlist_empty_hint),
            style = MaterialTheme.typography.bodyMedium,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
        )
    }
}

// -------------------------------------------------------------- previews --

private val previewEntry = ScratchlistEntry(
    entryId = "e1",
    text = "Try the alternative pagination cursor approach — ask the agent to benchmark both before committing.",
    createdAt = 1_755_000_000_000,
    updatedAt = 1_755_003_600_000,
    attachments = listOf(
        ScratchlistAttachment(
            id = "a1",
            filename = "sketch.png",
            mimeType = "image/png",
            size = 120_000,
            path = "hapi-hub:scratchlist/a1",
        ),
    ),
)

@Preview(showBackground = true)
@Composable
private fun ScratchlistEntryCardPreview() {
    HapiTheme {
        Surface {
            Column(
                modifier = Modifier.padding(12.dp),
                verticalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                ScratchlistEntryCard(
                    entry = previewEntry,
                    media = ScratchlistMedia(imageLoader = null) { null },
                    canMoveUp = true,
                    canMoveDown = false,
                    copied = false,
                    busy = false,
                    onOpen = {},
                    onSendToComposer = {},
                    onSendToQueue = {},
                    onOpenAttachment = {},
                    onMoveUp = {},
                    onMoveDown = {},
                    onCopy = {},
                    onDelete = {},
                )
                ScratchlistEntryCard(
                    entry = previewEntry.copy(entryId = "e2", text = "", attachments = emptyList()),
                    media = ScratchlistMedia(imageLoader = null) { null },
                    canMoveUp = false,
                    canMoveDown = true,
                    copied = true,
                    busy = false,
                    onOpen = {},
                    onSendToComposer = null,
                    onSendToQueue = null,
                    onOpenAttachment = {},
                    onMoveUp = {},
                    onMoveDown = {},
                    onCopy = {},
                    onDelete = {},
                )
            }
        }
    }
}

@Preview(showBackground = true)
@Composable
private fun EmptyScratchlistPreview() {
    HapiTheme {
        Surface { EmptyScratchlist() }
    }
}

// ------------------------------------------------------------- notices --

/** Localize a [ScratchlistNotice] (B-M5a). */
internal fun scratchlistNoticeText(context: Context, notice: ScratchlistNotice): String = when (notice) {
    ScratchlistNotice.AtCapDeleteFirst -> context.getString(R.string.scratchlist_notice_full_delete_first)
    ScratchlistNotice.AtCap -> context.getString(R.string.scratchlist_notice_full)
    ScratchlistNotice.NeedsContent -> context.getString(R.string.scratchlist_notice_needs_content)
    ScratchlistNotice.SaveFailed -> context.getString(R.string.scratchlist_notice_save_failed)
    ScratchlistNotice.DeleteFailed -> context.getString(R.string.scratchlist_notice_delete_failed)
    ScratchlistNotice.AttachFailed -> context.getString(R.string.scratchlist_notice_attach_failed)
    ScratchlistNotice.RemoveAttachmentFailed ->
        context.getString(R.string.scratchlist_notice_remove_attachment_failed)
    ScratchlistNotice.UploadTooLarge -> context.getString(R.string.scratchlist_notice_too_large)
    ScratchlistNotice.UploadFailed -> context.getString(R.string.scratchlist_notice_upload_failed)
    ScratchlistNotice.PromoteToQueueFailed -> context.getString(R.string.scratchlist_notice_promote_failed)
    is ScratchlistNotice.ImportRejected -> when (val reason = notice.reason) {
        ScratchlistImportRejection.Unreadable -> context.getString(R.string.scratchlist_reject_unreadable)
        ScratchlistImportRejection.ImageTooLarge -> context.getString(R.string.scratchlist_reject_image_too_large)
        is ScratchlistImportRejection.TooManyAttachments ->
            context.getString(R.string.scratchlist_reject_max_attachments, reason.max)
        ScratchlistImportRejection.FileTypeNotAllowed -> context.getString(R.string.scratchlist_reject_type)
        is ScratchlistImportRejection.FileTooLarge ->
            context.getString(R.string.scratchlist_reject_file_too_large, reason.maxMb)
        ScratchlistImportRejection.BudgetExhausted -> context.getString(R.string.scratchlist_reject_budget)
    }
}
