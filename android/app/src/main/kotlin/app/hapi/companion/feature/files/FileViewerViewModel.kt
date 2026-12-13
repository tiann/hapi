package app.hapi.companion.feature.files

import app.hapi.protocol.git.DiffFile
import app.hapi.protocol.git.UnifiedDiffParser
import app.hapi.protocol.markdown.MarkdownFileAssets
import app.hapi.protocol.wire.DirectoryEntry
import app.hapi.protocol.wire.FileReadResponse
import app.hapi.protocol.wire.SessionSummary
import java.util.Base64
import kotlin.coroutines.cancellation.CancellationException
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.flow.emptyFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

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
        val isHtml: Boolean = false,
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
    /** Markdown files: render preview instead of source (web default: preview; persisted choice). */
    val markdownPreview: Boolean = true,
    /**
     * HTML files: render sandboxed preview instead of source (web default:
     * preview; same persisted choice as [markdownPreview] — the web's one
     * `markdownMode` toggle).
     */
    val htmlPreview: Boolean = true,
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
)

/**
 * One file, two modes (web `file.tsx`): **diff** — `git-diff-file` stdout
 * through `UnifiedDiffParser` into `DiffView`, with a staged/unstaged toggle —
 * and **full** — `file` read, base64-decoded into highlighted text, markdown
 * preview, or an image. Web's gating is mirrored: the diff query only runs
 * while the diff mode is showing — a viewer opened in FILE mode (directory
 * browse, file search, chat citation — `isPureBrowseFileSearch`) never sends
 * the Git request until the user switches to the Diff tab; an empty/failed
 * diff auto-falls to full mode, keeping the failure visible as the web's
 * expandable reason.
 */
class FileViewerViewModel(
    /** The session whose workspace this file belongs to (part of the scroll-memory key). */
    val sessionId: String,
    private val path: String,
    initialStaged: Boolean?,
    initialMode: ViewerMode?,
    focusLine: Int?,
    private val gateway: FilesGateway,
    private val scope: CoroutineScope,
    private val strings: FileViewerStrings = FileViewerStrings(),
    /**
     * Persisted preview/source choice (web localStorage
     * `hapi.filePreview.markdownMode.v1`) — one value shared by markdown and
     * HTML ([FilePreviewChoice]), applied until the user toggles either chip.
     * The viewer screen binds the DataStore-backed instance at composition;
     * null (JVM tests, previews) leaves the in-memory default (Preview).
     */
    previewChoice: FilePreviewChoice? = null,
    /**
     * Session workspace root (web `useSession` metadata.path), enabling the
     * markdown relative-link/image containment checks; null keeps those
     * targets inert (fail closed), like the web without workspace metadata.
     */
    private val workspacePath: String? = null,
    /**
     * Session summaries, read for one thing: `metadata.supersededBySessionId`.
     * A file lives in a session's workspace, and the hub can hand that
     * conversation to a newer id while the file is open — the viewer then moves
     * with it ([SessionFollow], the files page's rule). Empty (JVM tests, a
     * preview) means the page simply never follows.
     */
    private val sessions: Flow<List<SessionSummary>> = emptyFlow(),
    /** CPU-bound parsing/decoding dispatcher (`UnifiedDiffParser`, Base64, UTF-8, binary scan). */
    private val computeDispatcher: CoroutineDispatcher = Dispatchers.Default,
) {
    private val followState = MutableStateFlow<String?>(null)

    /**
     * The newer session this file is read through after the hub hands the
     * conversation over, or null. The navigation layer replaces the route; the
     * viewer itself never navigates.
     */
    val followTarget: StateFlow<String?> = followState.asStateFlow()
    private val sessionFollow = SessionFollow(sessionId)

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
    /**
     * Explicit preview/source tap stops the persisted choice from re-applying
     * (sort-source twin). One flag per format: markdown and HTML chips are
     * separate affordances sharing one persisted value, so tapping the HTML
     * chip must not freeze a markdown viewer that never showed a chip.
     */
    private var markdownPreviewOverridden = false
    private var htmlPreviewOverridden = false
    /** The bound persisted choice; re-bindable, hence a flow rather than a val. */
    private val boundPreviewChoice = MutableStateFlow(previewChoice)
    private var started = false
    private var contentRequested = false
    private var diffJob: Job? = null
    private var contentJob: Job? = null

    /**
     * Binds the persisted preview/source choice (the screen holds the
     * DataStore-backed instance). Safe before or after [start]; a re-bind
     * replaces the collection and applies the new value.
     */
    fun bindPreviewChoice(choice: FilePreviewChoice) {
        boundPreviewChoice.value = choice
    }

    /**
     * Persists the user's preview/source tap. Markdown and HTML write the same
     * entry — the web's single `markdownMode`, so the next file of either
     * format reopens on the choice the user last made.
     */
    private fun persistPreviewChoice(preview: Boolean) {
        val choice = boundPreviewChoice.value ?: return
        scope.launch { choice.setSource(!preview) }
    }

    /**
     * Applies a stored choice to both preview flags, skipping any format the
     * user already toggled in this viewer, and keeps the HTML document in step
     * (a stored Preview must inline assets, a stored Source must drop them).
     */
    private fun applyStoredPreviewChoice(source: Boolean) {
        val preview = !source
        val current = stateFlow.value
        val markdown = if (markdownPreviewOverridden) current.markdownPreview else preview
        val html = if (htmlPreviewOverridden) current.htmlPreview else preview
        if (markdown == current.markdownPreview && html == current.htmlPreview) return
        stateFlow.update { it.copy(markdownPreview = markdown, htmlPreview = html) }
        when {
            html && !current.htmlPreview -> ensureHtmlDocument()
            !html && current.htmlPreview -> dropHtmlDocument()
        }
    }

    fun start() {
        if (started) return
        started = true
        // Web gating: the diff query is enabled only while diff mode is the
        // display mode — a viewer opened in FILE mode (browse/search/chat
        // origin, or an explicit mode= file link) never requests the diff
        // until the user switches to the Diff tab.
        if (stateFlow.value.mode == ViewerMode.DIFF) {
            loadDiff()
        }
        // In DIFF mode, defer full-file fetch until the diff is empty/failed or
        // the user switches to the FILE tab (images open directly in FILE mode).
        if (stateFlow.value.mode == ViewerMode.FILE || (!modeChosen && imageMimeType(path) != null)) {
            ensureContentLoaded()
        }
        scope.launch {
            // collectLatest: a late/re-bound choice cancels the previous
            // DataStore collection instead of stacking two.
            boundPreviewChoice.collectLatest { choice ->
                choice?.source?.collect { source -> applyStoredPreviewChoice(source) }
            }
        }
        scope.launch {
            sessions.collect { summaries ->
                // The hub handed this file's conversation to a newer id: the
                // viewer moves with it (see [SessionFollow]). A session already
                // superseded before the file opened stays where it is.
                val summary = summaries.firstOrNull { it.id == sessionId } ?: return@collect
                sessionFollow.observe(summary.metadata?.supersededBySessionId)?.let { followState.value = it }
            }
        }
    }

    fun refresh() {
        if (stateFlow.value.mode == ViewerMode.DIFF) {
            loadDiff()
        }
        if (stateFlow.value.mode == ViewerMode.FILE || contentRequested) {
            loadContent()
        }
    }

    private fun ensureContentLoaded() {
        if (contentRequested) return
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
     * web's: the same `readSessionFile` payload).
     */
    fun requestDownload() {
        if (downloadState.value.fetching || downloadState.value.ready != null) return
        downloadState.value = ViewerDownloadUiState(fetching = true)
        scope.launch {
            val state = try {
                val response = gateway.readFile(sessionId, path)
                when {
                    !response.success || response.content == null -> ViewerDownloadUiState(
                        error = response.error?.takeIf { it.isNotBlank() } ?: strings.downloadFailedDefault,
                    )
                    else -> {
                        val bytes = withContext(computeDispatcher) {
                            try {
                                Base64.getMimeDecoder().decode(response.content)
                            } catch (_: IllegalArgumentException) {
                                null
                            }
                        }
                        if (bytes == null) {
                            ViewerDownloadUiState(error = strings.downloadFailedDefault)
                        } else {
                            ViewerDownloadUiState(
                                ready = FileDownload(
                                    fileName = stateFlow.value.fileName,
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
            downloadState.value = state
        }
    }

    /** Clears a consumed payload after the SAF picker resolved (or was cancelled). */
    fun consumeReadyDownload() {
        if (downloadState.value.ready != null) {
            downloadState.update { ViewerDownloadUiState() }
        }
    }

    fun clearDownloadError() {
        downloadState.update { it.copy(error = null) }
    }

    fun setMode(mode: ViewerMode) {
        modeChosen = true
        stateFlow.update { it.copy(mode = mode) }
        if (mode == ViewerMode.FILE) {
            ensureContentLoaded()
        } else {
            // Switching to the Diff tab mounts the query the FILE-mode entry
            // never sent (web: `displayMode === 'diff'` enables the query).
            loadDiff()
        }
    }

    /** Staged/unstaged toggle: reloads the diff for the other side. */
    fun setStaged(staged: Boolean) {
        if (stateFlow.value.staged == staged) return
        stateFlow.update { it.copy(staged = staged) }
        loadDiff()
    }

    /** Preview/source toggle: applies and persists (web `setMarkdownPreviewMode`). */
    fun setMarkdownPreview(preview: Boolean) {
        markdownPreviewOverridden = true
        if (stateFlow.value.markdownPreview == preview) return
        stateFlow.update { it.copy(markdownPreview = preview) }
        persistPreviewChoice(preview)
    }

    /**
     * HTML preview/source toggle (web `HtmlFilePreview`): applies, persists the
     * same shared choice the markdown chip writes (web toggles both through one
     * `markdownMode`), and arms/drops the inlined preview document.
     */
    fun setHtmlPreview(preview: Boolean) {
        htmlPreviewOverridden = true
        if (stateFlow.value.htmlPreview == preview) return
        stateFlow.update { it.copy(htmlPreview = preview) }
        if (preview) {
            ensureHtmlDocument()
        } else {
            dropHtmlDocument()
        }
        persistPreviewChoice(preview)
    }

    // ------------------------------------------------------- html preview doc --

    /** State of the self-contained HTML preview document ([htmlDocument]). */
    sealed interface HtmlPreviewUiState {
        /** No HTML document applies (not an HTML file / preview off / content not ready). */
        data object Inactive : HtmlPreviewUiState
        data object Loading : HtmlPreviewUiState
        /** The inlined document; failures fall back to the raw source, like the web's per-asset skips. */
        data class Ready(val document: String) : HtmlPreviewUiState
    }

    private val mutableHtmlDocument = MutableStateFlow<HtmlPreviewUiState>(HtmlPreviewUiState.Inactive)
    /** The workspace-asset-inlined document for the sandboxed WebView (web `inlineHtmlAssets`). */
    val htmlDocument: StateFlow<HtmlPreviewUiState> = mutableHtmlDocument.asStateFlow()

    private var htmlJob: Job? = null
    private var htmlRequested = false

    private fun ensureHtmlDocument() {
        val content = stateFlow.value.content
        if (content !is FileContentUiState.Text || !content.isHtml) {
            mutableHtmlDocument.value = HtmlPreviewUiState.Inactive
            return
        }
        if (htmlRequested) return
        htmlRequested = true
        loadHtmlDocument(content.text)
    }

    /** Source mode (or a stored Source choice): cancel the inline job and forget the document. */
    private fun dropHtmlDocument() {
        htmlJob?.cancel()
        htmlRequested = false
        mutableHtmlDocument.value = HtmlPreviewUiState.Inactive
    }

    private fun loadHtmlDocument(source: String) {
        htmlJob?.cancel()
        mutableHtmlDocument.value = HtmlPreviewUiState.Loading
        htmlJob = scope.launch {
            val inliner = HtmlAssetInliner(
                // Web `MAX_ASSET_FILE_BYTES`: every inlined asset (stylesheets,
                // scripts, images, fonts, CSS `url()` targets) is read with the
                // 4 MiB ceiling, so one huge file cannot be pulled into the
                // preview document. The hub enforces it (`?maxBytes=`); an
                // oversize asset reads as a failed asset and is skipped, like
                // the web's per-asset failure.
                readFileBase64 = { assetPath ->
                    try {
                        gateway.readFileBounded(sessionId, assetPath, HTML_PREVIEW_MAX_ASSET_BYTES).content
                    } catch (cancellation: CancellationException) {
                        throw cancellation
                    } catch (_: Exception) {
                        null
                    }
                },
                listDirectory = { dirPath ->
                    try {
                        gateway.listDirectory(sessionId, dirPath).entries
                    } catch (cancellation: CancellationException) {
                        throw cancellation
                    } catch (_: Exception) {
                        null
                    }
                },
                computeDispatcher = computeDispatcher,
            )
            val document = try {
                inliner.inline(source, path).document
            } catch (cancellation: CancellationException) {
                throw cancellation
            } catch (_: Exception) {
                // The web's per-asset failures only skip that asset; an
                // outright failure here degrades to the raw source document.
                source
            }
            if (mutableHtmlDocument.value !is HtmlPreviewUiState.Inactive) {
                mutableHtmlDocument.value = HtmlPreviewUiState.Ready(document)
            }
        }
    }

    // --------------------------------------------------- markdown file context --

    /**
     * Classifies a link href from this file's markdown preview (web
     * `resolveMarkdownFileLink`): a [MarkdownFileAssets.Target.Local] path
     * opens the same session's file viewer; anchors stay in-document;
     * remote/uri targets keep the normal link policy; everything else is
     * inert (fail closed, never an invented route).
     */
    fun markdownLinkTarget(href: String): MarkdownFileAssets.Target =
        MarkdownFileAssets.resolveFileLink(path, href, workspacePath)

    /**
     * Loads a workspace image referenced by this file's markdown preview as a
     * `data:` URL (web `resolveMarkdownFileImage` + the size/type gate before
     * reading). Null for anything not a local image (the caller keeps its own
     * routing), unreadable files, and images past the web's 10 MiB cap. The
     * cap applies to the LARGER of the hub-reported size and the actually
     * decoded payload — an under-reported size cannot smuggle an oversize
     * image past the gate.
     */
    suspend fun markdownImageDataUrl(src: String): String? {
        val target = MarkdownFileAssets.resolveFileImage(path, src, workspacePath)
        if (target !is MarkdownFileAssets.Target.Local) return null
        val mime = MarkdownFileAssets.imageMimeType(target.path) ?: return null
        val parent = target.path.substringBeforeLast('/', "")
        val listing = try {
            gateway.listDirectory(sessionId, parent.ifEmpty { null })
        } catch (cancellation: CancellationException) {
            throw cancellation
        } catch (_: Exception) {
            return null
        }
        if (!listing.success) return null
        val name = target.path.substringAfterLast('/')
        val entry = listing.entries?.firstOrNull { it.name == name } ?: return null
        if (entry.type != "file") return null
        if ((entry.size ?: 0L) > MarkdownFileAssets.MAX_MARKDOWN_IMAGE_BYTES) return null
        val response = try {
            gateway.readFile(sessionId, target.path)
        } catch (cancellation: CancellationException) {
            throw cancellation
        } catch (_: Exception) {
            return null
        }
        if (!response.success) return null
        val base64 = response.content ?: return null
        val bytes = try {
            Base64.getMimeDecoder().decode(base64)
        } catch (_: IllegalArgumentException) {
            return null
        }
        if (bytes.isEmpty()) return null
        // The reported size gates without trusting it exclusively: the
        // decoded payload length participates, so a hub that under-reports
        // cannot push an oversize image through.
        val effectiveSize = maxOf(entry.size ?: 0L, response.size ?: 0L, bytes.size.toLong())
        if (effectiveSize > MarkdownFileAssets.MAX_MARKDOWN_IMAGE_BYTES) return null
        return "data:$mime;base64,$base64"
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
                        val files = withContext(computeDispatcher) {
                            UnifiedDiffParser.parse(response.stdout.orEmpty())
                        }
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
        contentRequested = true
        contentJob?.cancel()
        stateFlow.update { it.copy(content = FileContentUiState.Loading) }
        contentJob = scope.launch {
            val content = try {
                val response = gateway.readFile(sessionId, path)
                withContext(computeDispatcher) { decodeContent(response) }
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
            // The HTML preview document follows the content load (web runs
            // inlineHtmlAssets once the file text is in hand); a refresh
            // reloads it, a preview toggle arms it lazily.
            if (content.state is FileContentUiState.Text && content.state.isHtml) {
                htmlRequested = false
                if (stateFlow.value.htmlPreview) ensureHtmlDocument()
            } else {
                mutableHtmlDocument.value = HtmlPreviewUiState.Inactive
            }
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

        if (bytes.isEmpty()) {
            return DecodedContent(FileContentUiState.Empty, response.size, response.modified)
        }
        if (isBinaryBytes(bytes)) {
            return DecodedContent(FileContentUiState.Binary, response.size, response.modified)
        }

        val text = String(bytes, Charsets.UTF_8)
        if (text.isEmpty()) {
            return DecodedContent(FileContentUiState.Empty, response.size, response.modified)
        }
        return DecodedContent(
            FileContentUiState.Text(
                text = text,
                language = fileExtension(path),
                isMarkdown = isMarkdownFile(path),
                isHtml = isHtmlFile(path),
            ),
            response.size,
            response.modified,
        )
    }

    // ---------------------------------------------------------------- mode --

    /**
     * Web `file.tsx` effect: images always open full; an empty or failed diff
     * falls back to full (and triggers lazy full-file loading). Skipped once
     * the user (or the route) chose a mode.
     */
    private fun autoSelectMode() {
        val current = stateFlow.value
        val diffUnavailable = current.diff is DiffUiState.Empty || current.diff is DiffUiState.Failed
        if (diffUnavailable) {
            ensureContentLoaded()
        }
        if (modeChosen) {
            // Images have no text diff worth showing even when explicitly
            // requested via mode=diff from a stale link.
            return
        }
        val shouldShowFile = current.content is FileContentUiState.Image || diffUnavailable
        if (shouldShowFile && current.mode == ViewerMode.DIFF) {
            stateFlow.update { it.copy(mode = ViewerMode.FILE) }
        }
    }

    companion object {
        /** Binary detection samples only the leading 8 KiB — avoids allocating/scanning megabytes for binary blobs. */
        const val BINARY_SAMPLE_BYTES = 8_192

        /**
         * Per-asset read ceiling for the sandboxed HTML preview — web
         * `HtmlFilePreview`'s `MAX_ASSET_FILE_BYTES` (`4 * 1024 * 1024`),
         * carried to the hub as `?maxBytes=` on every inlined asset read.
         */
        internal const val HTML_PREVIEW_MAX_ASSET_BYTES = 4L * 1024 * 1024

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

        /** Web `isHtmlFile`: html / htm only. */
        fun isHtmlFile(path: String): Boolean {
            val ext = fileExtension(path)
            return ext == "html" || ext == "htm"
        }

        /** Raw-byte binary heuristic over at most [BINARY_SAMPLE_BYTES]: NUL or > 10% control bytes (excluding \t \n \r). */
        fun isBinaryBytes(bytes: ByteArray): Boolean {
            val sampleLen = minOf(bytes.size, BINARY_SAMPLE_BYTES)
            if (sampleLen == 0) return false
            var nonPrintable = 0
            for (i in 0 until sampleLen) {
                val b = bytes[i].toInt() and 0xFF
                if (b == 0) return true
                if (b < 32 && b != 9 && b != 10 && b != 13) {
                    nonPrintable += 1
                }
            }
            return nonPrintable.toDouble() / sampleLen > 0.1
        }

        /** Web `isBinaryContent` (sampled up to [BINARY_SAMPLE_BYTES] chars): NUL, or > 10% control chars (excluding \t \n \r). */
        fun isBinaryContent(content: String): Boolean {
            val sampleLen = minOf(content.length, BINARY_SAMPLE_BYTES)
            if (sampleLen == 0) return false
            var nonPrintable = 0
            for (i in 0 until sampleLen) {
                val code = content[i].code
                if (code == 0) return true
                if (code < 32 && code != 9 && code != 10 && code != 13) {
                    nonPrintable += 1
                }
            }
            return nonPrintable.toDouble() / sampleLen > 0.1
        }
    }
}
