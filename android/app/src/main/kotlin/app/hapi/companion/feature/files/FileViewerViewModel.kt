package app.hapi.companion.feature.files

import app.hapi.protocol.git.DiffFile
import app.hapi.protocol.git.UnifiedDiffParser
import app.hapi.protocol.wire.FileReadResponse
import java.util.Base64
import kotlin.coroutines.cancellation.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Job
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.firstOrNull
import kotlinx.coroutines.flow.flowOf
import kotlinx.coroutines.flow.emptyFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch

// ------------------------------------------------------------- UI models --

enum class ViewerMode { DIFF, FILE }

/**
 * Fallback strings the viewer ViewModel needs (B-M5a Strings seam): defaults
 * are the pre-i18n English (JVM tests construct without arguments); production
 * passes resource-resolved values from the Navigation holder.
 */
class FileViewerStrings(
    val loadDiffFailed: String = "Failed to load diff",
    val readFileFailed: String = "Failed to read file",
    val downloadFailedDefault: String = "Failed to download file.",
)

sealed interface DiffUiState {
    data object Loading : DiffUiState

    /** Diff succeeded but printed nothing (no changes on this side). */
    data object Empty : DiffUiState
    data class Failed(val message: String) : DiffUiState
    data class Ready(val files: List<DiffFile>) : DiffUiState
}

sealed interface FileContentUiState {
    data object Loading : FileContentUiState
    data class Failed(val message: String) : FileContentUiState
    data object Empty : FileContentUiState

    /** Undecodable or heuristically binary (web `isBinaryContent`). */
    data object Binary : FileContentUiState

    data class Text(
        val text: String,
        /** Lowercased extension, fed to the `CodeBlock` highlighter. */
        val language: String?,
        val isMarkdown: Boolean,
    ) : FileContentUiState

    /** Raw image bytes for the Coil pipeline (identity equality is fine here). */
    class Image(val bytes: ByteArray, val mimeType: String) : FileContentUiState
}

data class FileViewerUiState(
    val path: String,
    val fileName: String,
    val mode: ViewerMode,
    /** Which diff side is showing (the staged/unstaged toggle). */
    val staged: Boolean,
    val diff: DiffUiState = DiffUiState.Loading,
    val content: FileContentUiState = FileContentUiState.Loading,
    /** Markdown files: render preview instead of source (web default: preview). */
    val markdownPreview: Boolean = true,
    val sizeBytes: Long? = null,
    val modifiedAt: Long? = null,
    /** Requested line from a chat citation; shown as a hint chip (no per-line highlight — see screen note). */
    val focusLine: Int? = null,
)

/** Viewer download pipeline (web `file.tsx` download button). */
data class ViewerDownloadUiState(
    val fetching: Boolean = false,
    /** Completed fetch waiting for the SAF picker; consumed by the UI. */
    val ready: FileDownload? = null,
    /** Populated when the fetch failed. */
    val error: String? = null,
    /** True once the startup check against persisted pending downloads has settled. */
    val recoveryChecked: Boolean = false,
)

/**
 * One file, two modes (web `file.tsx`): **diff** — `git-diff-file` stdout
 * through `UnifiedDiffParser` into `DiffView`, with a staged/unstaged toggle —
 * and **full** — `file` read, base64-decoded into highlighted text, markdown
 * preview, or an image. Both loads run in parallel; like the web page, the
 * viewer auto-falls to full mode when the diff is empty/failed or the file is
 * an image, until the user picks a mode explicitly.
 */
class FileViewerViewModel(
    private val sessionId: String,
    private val path: String,
    initialStaged: Boolean?,
    initialMode: ViewerMode?,
    focusLine: Int?,
    private val gateway: FilesGateway,
    private val scope: CoroutineScope,
    private val strings: FileViewerStrings = FileViewerStrings(),
    /** Persisted preview/source choice (web localStorage `hapi.filePreview.markdownMode.v1`); applied until the user toggles. */
    private val markdownPreviewSource: Flow<Boolean> = emptyFlow(),
    /** Persistence hook invoked on user-driven preview/source toggles. */
    private val onMarkdownPreviewChanged: suspend (Boolean) -> Unit = {},
    /**
     * Pending-download recovery across process recreation: a surviving
     * persisted request re-runs the fetch once on start so a download
     * interrupted while the SAF picker was open can complete or report failure.
     */
    private val pendingDownloadSource: Flow<PendingDownloadRequest?> = flowOf(null),
    private val onPendingDownloadChanged: suspend (PendingDownloadRequest?) -> Unit = {},
) {
    private val stateFlow = MutableStateFlow(
        FileViewerUiState(
            path = path,
            fileName = path.substringAfterLast('/').ifEmpty { path },
            mode = initialMode ?: ViewerMode.DIFF,
            staged = initialStaged ?: false,
            focusLine = focusLine,
        ),
    )
    val state: StateFlow<FileViewerUiState> = stateFlow.asStateFlow()

    private val downloadState = MutableStateFlow(ViewerDownloadUiState())
    val download: StateFlow<ViewerDownloadUiState> = downloadState.asStateFlow()

    /** Explicit mode choice (initial `mode` arg or a chip tap) disables auto-fallback. */
    private var modeChosen = initialMode != null
    /** Serializes startup recovery checks against main-thread download actions. */
    private val downloadLock = Any()
    private var recoveryReadCompleted = false
    private var pendingClearAfterRecovery = false
    /** Written from the main thread, read by the startup check on [scope]. */
    @Volatile private var downloadInteracted = false
    private var downloadJob: Job? = null
    private val pendingDownloadPersist = OrderedWriteQueue(scope)
    /** Serializes markdown preview persistence writes in interaction order. */
    private val markdownPreviewPersist = OrderedWriteQueue(scope)
    /**
     * Explicit preview/source tap stops the persisted choice from re-applying
     * (sort-source twin). Written from the main thread (chip tap), read by the
     * [markdownPreviewSource] collector on [scope]'s dispatcher — volatile for
     * visibility across those threads, like [downloadInteracted].
     */
    @Volatile private var markdownPreviewOverridden = false
    private var started = false
    private var diffJob: Job? = null

    fun start() {
        if (started) return
        started = true
        loadDiff()
        loadContent()
        scope.launch {
            // Check the persisted request once on startup so a recreated process
            // resumes an interrupted download without risking post-consume echo loops.
            val persisted = pendingDownloadSource.firstOrNull()
            // Only a request whose picker actually opened is resumed: the system
            // still owes that picker's result, so this screen re-fetches the bytes
            // and waits for it. A request without the marker was left behind by a
            // download abandoned before its picker opened (the user left while the
            // bytes were loading) — resuming it would pop a picker nobody asked
            // for — so it is dropped instead. Once the user has acted here, their
            // own request write or clear owns the persisted slot.
            //
            // If the system redelivered the picker result before this read settled
            // (cold process recreation), markPickerResultReceived deferred clearing
            // DataStore until we captured `persisted`; flush that clear now.
            var resumeJob: Job? = null
            var clearPersisted = false
            synchronized(downloadLock) {
                recoveryReadCompleted = true
                val pickerResultPending = pendingClearAfterRecovery
                pendingClearAfterRecovery = false
                val idle = downloadState.value.let { !it.fetching && it.ready == null && it.error == null }
                when {
                    downloadInteracted -> downloadState.update { it.copy(recoveryChecked = true) }
                    persisted != null && persisted.pickerLaunched && idle -> {
                        downloadState.value = ViewerDownloadUiState(
                            fetching = true,
                            recoveryChecked = true,
                        )
                        resumeJob = createDownloadJob(
                            fileName = persisted.fileName.ifBlank { stateFlow.value.fileName },
                            persist = false,
                        )
                        clearPersisted = pickerResultPending
                    }
                    persisted != null && idle -> {
                        downloadState.update { it.copy(recoveryChecked = true) }
                        clearPersisted = true
                    }
                    else -> {
                        downloadState.update { it.copy(recoveryChecked = true) }
                        clearPersisted = pickerResultPending
                    }
                }
            }
            if (clearPersisted) {
                clearPersistedPendingDownload(ifUntouched = true)
            }
            resumeJob?.start()
        }
        scope.launch {
            markdownPreviewSource.collect { preview ->
                if (!markdownPreviewOverridden && preview != stateFlow.value.markdownPreview) {
                    stateFlow.update { it.copy(markdownPreview = preview) }
                }
            }
        }
    }

    fun refresh() {
        loadDiff()
        loadContent()
    }

    // ------------------------------------------------------------- download --

    /**
     * Whether the download action is offered (web `canDownload`: the file read
     * succeeded and carries content — binary files still download).
     */
    fun isDownloadable(): Boolean = when (stateFlow.value.content) {
        is FileContentUiState.Image, is FileContentUiState.Text, FileContentUiState.Binary -> true
        FileContentUiState.Loading, is FileContentUiState.Failed, FileContentUiState.Empty -> false
    }

    /**
     * Re-fetches the file's bytes for saving. The bytes are deliberately NOT
     * taken from [FileContentUiState]: the Text state holds a UTF-8-decoded
     * string (re-encoding corrupts non-UTF-8 files) and the Binary state drops
     * the bytes entirely — the fresh read is the only lossless source (and the
     * web's: the same `readSessionFile` payload). The request is persisted
     * before the picker launches and cleared on completion, cancellation, or
     * reported failure so process death mid-flow recovers.
     */
    fun requestDownload() {
        val job = synchronized(downloadLock) {
            if (downloadState.value.fetching || downloadState.value.ready != null) return
            downloadInteracted = true
            downloadState.update { ViewerDownloadUiState(fetching = true, recoveryChecked = it.recoveryChecked) }
            createDownloadJob(fileName = stateFlow.value.fileName, persist = true)
        }
        job.start()
    }

    /**
     * Records that the SAF picker has been launched for the ready payload, so a
     * remount or process death while the picker is open never launches a second
     * one: the in-memory flag survives a composition remount (the ViewModel is
     * retained), and the persisted marker survives process death. Called right
     * before `launch`.
     */
    fun markPickerLaunched(ready: FileDownload) {
        pendingDownloadPersist.enqueue {
            try {
                onPendingDownloadChanged(
                    PendingDownloadRequest(path = path, fileName = ready.fileName, pickerLaunched = true),
                )
            } catch (e: CancellationException) {
                throw e
            } catch (_: Exception) {
                // Best-effort marker; the in-memory picker still works.
            }
        }
    }

    /**
     * The picker returned a destination for the ready payload. From here the
     * save needs no process-death recovery — the returned Uri is retained by the
     * screen and the bytes are in memory — so the request is cleared now rather
     * than after the write: a screen that goes away mid-write would otherwise
     * leave a request that the next visit resumes with a picker nobody asked
     * for. A write that fails from here reports through the error snackbar.
     *
     * On cold process recreation the redelivered picker result can arrive
     * before [start]'s initial DataStore read completes; defer clearing until
     * that read settles so we never delete the persisted request before
     * recovery reads it.
     */
    fun markPickerResultReceived() {
        val shouldClearNow = synchronized(downloadLock) {
            if (recoveryReadCompleted || downloadInteracted) {
                true
            } else {
                pendingClearAfterRecovery = true
                false
            }
        }
        if (shouldClearNow) {
            clearPersistedPendingDownload()
        }
    }

    /** Caller must hold [downloadLock]; returns a lazy job to start outside the lock. */
    private fun createDownloadJob(fileName: String, persist: Boolean): Job {
        downloadJob?.cancel()
        val job = scope.launch(start = CoroutineStart.LAZY) {
            if (persist) {
                try {
                    pendingDownloadPersist.runOrdered {
                        onPendingDownloadChanged(PendingDownloadRequest(path, fileName))
                    }
                } catch (e: CancellationException) {
                    throw e
                } catch (_: Exception) {
                    // Persistence failure must not block the in-memory download.
                }
            }
            val state = try {
                val response = gateway.readFile(sessionId, path)
                when {
                    !response.success || response.content == null -> ViewerDownloadUiState(
                        error = response.error?.takeIf { it.isNotBlank() } ?: strings.downloadFailedDefault,
                    )
                    else -> {
                        val bytes = try {
                            Base64.getMimeDecoder().decode(response.content)
                        } catch (_: IllegalArgumentException) {
                            null
                        }
                        if (bytes == null) {
                            ViewerDownloadUiState(error = strings.downloadFailedDefault)
                        } else {
                            ViewerDownloadUiState(
                                ready = FileDownload(
                                    fileName = fileName,
                                    mimeType = FileDownloads.downloadMimeType(path),
                                    bytes = bytes,
                                ),
                            )
                        }
                    }
                }
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                ViewerDownloadUiState(error = e.message?.takeIf { it.isNotBlank() } ?: strings.downloadFailedDefault)
            }
            // Guard the write the way the cancel guards its reset: a job cancelled
            // after `readFile` returned has no suspension point left, so it would
            // otherwise land `ready` (or an error) on top of the reset state and
            // the screen would relaunch the picker. Checking under downloadLock
            // means a cancel landing mid-way still wins.
            val landed = synchronized(downloadLock) {
                if (isActive) {
                    downloadState.update { current -> state.copy(recoveryChecked = current.recoveryChecked) }
                    true
                } else {
                    false
                }
            }
            if (landed && state.error != null) {
                clearPersistedPendingDownload()
            }
        }
        downloadJob = job
        return job
    }

    /** Clears a consumed payload after the SAF picker saved the file. */
    fun consumeReadyDownload() {
        val shouldClear = synchronized(downloadLock) {
            downloadInteracted = true
            if (downloadState.value.ready != null) {
                downloadState.update { ViewerDownloadUiState(recoveryChecked = it.recoveryChecked) }
                true
            } else {
                false
            }
        }
        if (shouldClear) {
            clearPersistedPendingDownload()
        }
    }

    /** Cancels any active, ready, or persisted download (e.g., picker cancelled). */
    fun cancelPendingDownload() {
        synchronized(downloadLock) {
            downloadInteracted = true
            downloadJob?.cancel()
            downloadJob = null
            downloadState.update { ViewerDownloadUiState(recoveryChecked = it.recoveryChecked) }
        }
        clearPersistedPendingDownload()
    }

    private fun clearPersistedPendingDownload(ifUntouched: Boolean = false) {
        pendingDownloadPersist.enqueue {
            // Decided at write time, not at check time: a download the user
            // started in the meantime queued its own request ahead of this clear.
            if (ifUntouched && downloadInteracted) return@enqueue
            try {
                onPendingDownloadChanged(null)
            } catch (e: CancellationException) {
                throw e
            } catch (_: Exception) {
                // Best-effort clear; UI state is already reset.
            }
        }
    }

    fun clearDownloadError() {
        downloadState.update { it.copy(error = null) }
    }

    fun setMode(mode: ViewerMode) {
        modeChosen = true
        stateFlow.update { it.copy(mode = mode) }
    }

    /** Staged/unstaged toggle: reloads the diff for the other side. */
    fun setStaged(staged: Boolean) {
        if (stateFlow.value.staged == staged) return
        stateFlow.update { it.copy(staged = staged) }
        loadDiff()
    }

    /**
     * Preview/source toggle: applies immediately and persists (web
     * `setMarkdownPreviewMode`). Every explicit tap is persisted, including
     * one equal to the temporary default shown before [markdownPreviewSource]
     * first emits — that default is not the stored preference, and
     * [markdownPreviewOverridden] stops the stored value from applying, so
     * skipping the write would resurrect it on reopen (same guarantee as the
     * files-screen sort). Only the redundant state update is skipped.
     */
    fun setMarkdownPreview(preview: Boolean) {
        markdownPreviewOverridden = true
        if (stateFlow.value.markdownPreview != preview) {
            stateFlow.update { it.copy(markdownPreview = preview) }
        }
        // Ordered: rapid toggles must reach DataStore in interaction order,
        // or an older choice can become the persisted one (review Minor, same
        // guarantee as the files-screen expand/sort writes).
        markdownPreviewPersist.enqueue {
            try {
                onMarkdownPreviewChanged(preview)
            } catch (e: CancellationException) {
                throw e
            } catch (_: Exception) {
                // Best-effort persistence; the in-memory choice is already applied.
            }
        }
    }

    // ---------------------------------------------------------------- diff --

    private fun loadDiff() {
        diffJob?.cancel()
        stateFlow.update { it.copy(diff = DiffUiState.Loading) }
        diffJob = scope.launch {
            val staged = stateFlow.value.staged
            val diff = try {
                val response = gateway.gitDiffFile(sessionId, path, staged)
                when {
                    !response.success ->
                        DiffUiState.Failed(response.error ?: response.stderr ?: strings.loadDiffFailed)
                    response.stdout.isNullOrEmpty() -> DiffUiState.Empty
                    else -> {
                        val files = UnifiedDiffParser.parse(response.stdout.orEmpty())
                        if (files.isEmpty()) DiffUiState.Empty else DiffUiState.Ready(files)
                    }
                }
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                DiffUiState.Failed(e.message ?: strings.loadDiffFailed)
            }
            stateFlow.update { it.copy(diff = diff) }
            autoSelectMode()
        }
    }

    // ------------------------------------------------------------- content --

    private fun loadContent() {
        scope.launch {
            val content = try {
                decodeContent(gateway.readFile(sessionId, path))
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                stateFlow.update { it.copy(content = FileContentUiState.Failed(e.message ?: strings.readFileFailed)) }
                return@launch
            }
            stateFlow.update {
                it.copy(
                    content = content.state,
                    sizeBytes = content.size,
                    modifiedAt = content.modified,
                )
            }
            autoSelectMode()
        }
    }

    private class DecodedContent(val state: FileContentUiState, val size: Long?, val modified: Long?)

    private fun decodeContent(response: FileReadResponse): DecodedContent {
        if (!response.success) {
            return DecodedContent(
                FileContentUiState.Failed(response.error ?: strings.readFileFailed),
                response.size,
                response.modified,
            )
        }
        val base64 = response.content
        if (base64.isNullOrEmpty()) {
            return DecodedContent(FileContentUiState.Empty, response.size, response.modified)
        }

        val bytes = try {
            Base64.getMimeDecoder().decode(base64)
        } catch (_: IllegalArgumentException) {
            // Undecodable payload — treat like the web's failed decode: binary.
            return DecodedContent(FileContentUiState.Binary, response.size, response.modified)
        }

        val mime = imageMimeType(path)
        if (mime != null) {
            return DecodedContent(FileContentUiState.Image(bytes, mime), response.size, response.modified)
        }

        val text = String(bytes, Charsets.UTF_8)
        if (isBinaryContent(text)) {
            return DecodedContent(FileContentUiState.Binary, response.size, response.modified)
        }
        if (text.isEmpty()) {
            return DecodedContent(FileContentUiState.Empty, response.size, response.modified)
        }
        return DecodedContent(
            FileContentUiState.Text(
                text = text,
                language = fileExtension(path),
                isMarkdown = isMarkdownFile(path),
            ),
            response.size,
            response.modified,
        )
    }

    // ---------------------------------------------------------------- mode --

    /**
     * Web `file.tsx` effect: images always open full; an empty or failed diff
     * falls back to full. Skipped once the user (or the route) chose a mode.
     */
    private fun autoSelectMode() {
        if (modeChosen) {
            // Images have no text diff worth showing even when explicitly
            // requested via mode=diff from a stale link.
            return
        }
        val current = stateFlow.value
        val shouldShowFile = current.content is FileContentUiState.Image ||
            current.diff is DiffUiState.Empty ||
            current.diff is DiffUiState.Failed
        if (shouldShowFile && current.mode == ViewerMode.DIFF) {
            stateFlow.update { it.copy(mode = ViewerMode.FILE) }
        }
    }

    companion object {
        /** Web `IMAGE_MIME_BY_EXTENSION` (`file.tsx`). */
        private val IMAGE_MIME_BY_EXTENSION = mapOf(
            "apng" to "image/apng",
            "avif" to "image/avif",
            "bmp" to "image/bmp",
            "gif" to "image/gif",
            "ico" to "image/x-icon",
            "jpeg" to "image/jpeg",
            "jpg" to "image/jpeg",
            "png" to "image/png",
            "svg" to "image/svg+xml",
            "tif" to "image/tiff",
            "tiff" to "image/tiff",
            "webp" to "image/webp",
        )

        fun fileExtension(path: String): String? {
            val parts = path.split(".")
            if (parts.size <= 1) return null
            return parts.last().lowercase().ifEmpty { null }
        }

        fun imageMimeType(path: String): String? =
            fileExtension(path)?.let { IMAGE_MIME_BY_EXTENSION[it] }

        /** Web `isMarkdownFile` (`file-markdown-preview.ts`): md / mdx only. */
        fun isMarkdownFile(path: String): Boolean {
            val ext = fileExtension(path)
            return ext == "md" || ext == "mdx"
        }

        /** Web `isBinaryContent`: NUL, or > 10% control chars (excluding \t \n \r). */
        fun isBinaryContent(content: String): Boolean {
            if (content.isEmpty()) return false
            if ('\u0000' in content) return true
            val nonPrintable = content.count { it.code < 32 && it.code != 9 && it.code != 10 && it.code != 13 }
            return nonPrintable.toDouble() / content.length > 0.1
        }
    }
}
