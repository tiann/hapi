package app.hapi.companion.feature.files

import android.annotation.SuppressLint
import android.icu.text.BreakIterator
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyListState
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material.icons.filled.Close
import androidx.compose.material.icons.filled.Refresh
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Surface
import androidx.compose.material3.TextButton
import androidx.compose.material3.TopAppBar
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.snapshotFlow
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalClipboardManager
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.role
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import app.hapi.companion.R
import app.hapi.companion.di.LocalAppGraph
import app.hapi.companion.ui.components.DownloadGlyph
import app.hapi.companion.ui.components.HapiIcons
import app.hapi.companion.ui.components.HapiToastWords
import app.hapi.companion.ui.components.LocalHapiToasts
import app.hapi.companion.ui.components.Text
import app.hapi.companion.ui.components.DiffTextSize
import app.hapi.companion.ui.components.VirtualizedDiffList
import app.hapi.companion.ui.components.ZoomableImage
import app.hapi.companion.ui.components.ZoomableImageContent
import app.hapi.companion.ui.components.ZoomableImageViewerDialog
import app.hapi.companion.ui.markdown.CodeBlock
import app.hapi.companion.ui.markdown.LocalCodeWrap
import app.hapi.companion.ui.markdown.Markdown
import app.hapi.companion.ui.theme.hapi
import coil.Coil
import coil.ImageLoader
import coil.compose.AsyncImage
import coil.compose.AsyncImagePainter
import java.io.ByteArrayInputStream
import java.util.Locale
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

/** Line chunk size for virtualizing long source files in [FileViewerScreen]'s [LazyColumn]. */
private const val FILE_CHUNK_LINES = 80

/**
 * Single-file viewer (`chat/{sessionId}/file`), the Android take on web
 * `file.tsx`: diff mode (parsed unified diff in virtualized [VirtualizedDiffList],
 * staged/unstaged toggle) ⇄ full mode (chunked virtualized [CodeBlock];
 * markdown gets a Source/Preview toggle over the shared [Markdown] renderer;
 * images reuse the shared Coil [ImageLoader] and open the zoomable viewer on
 * tap). Top bar shows the file name with the middle-ellipsized path, a
 * copy-path action, and — once the read carries content — a download action.
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun FileViewerScreen(
    viewModel: FileViewerViewModel,
    onBack: () -> Unit,
    modifier: Modifier = Modifier,
    imageLoader: ImageLoader? = null,
    /** False for directory/search/chat file links that did not request a Git diff. */
    showDiff: Boolean = true,
    onOpenFile: (path: String) -> Unit = {},
    /** Web `sessionStorage` twin: where this file was left scrolled. */
    scrollMemory: FileViewerScrollMemory = FileViewerScrollMemory.shared,
) {
    DisposableEffect(viewModel) {
        viewModel.start()
        onDispose { }
    }

    // Persisted preview/source choice (web localStorage
    // `hapi.filePreview.markdownMode.v1`, one entry for markdown and HTML):
    // bound here because the DataStore lives on the app graph, while the
    // ViewModel is built by the Navigation holder.
    val previewChoice = LocalAppGraph.current.markdownPreviewPrefs
    LaunchedEffect(viewModel, previewChoice) { viewModel.bindPreviewChoice(previewChoice) }

    val viewerState by viewModel.state.collectAsState()
    val htmlDocument by viewModel.htmlDocument.collectAsState()
    val state = if (showDiff) viewerState else viewerState.copy(mode = ViewerMode.FILE, diff = DiffUiState.Empty)
    val download by viewModel.download.collectAsState()
    val colors = MaterialTheme.hapi
    // Web `fileScrollKey` (session : path : staged side) — one entry per file.
    val scrollKey = remember(viewModel.sessionId, state.path, state.staged) {
        scrollMemory.key(viewModel.sessionId, state.path, state.staged)
    }

    val context = LocalContext.current
    val resolvedImageLoader = imageLoader ?: remember(context) { Coil.imageLoader(context) }
    val scope = rememberCoroutineScope()
    // Said into the app's toasts, as the web's download failure is (web `DirectoryTree`'s `addToast`).
    val toasts = LocalHapiToasts.current
    val downloadFailedTitle = stringResource(R.string.files_download_failed)
    val downloadFailedDefault = stringResource(R.string.files_download_failed_default)
    val downloadPicker = rememberLauncherForActivityResult(CreateDocumentNamed()) { uri ->
        val pending = viewModel.download.value.ready
        if (uri != null && pending != null) {
            scope.launch {
                if (!FileDownloads.writeTo(context, uri, pending.bytes)) {
                    toasts.show(HapiToastWords(title = downloadFailedTitle, body = downloadFailedDefault))
                }
            }
        }
        viewModel.consumeReadyDownload()
    }
    LaunchedEffect(download.ready) {
        val pending = download.ready ?: return@LaunchedEffect
        downloadPicker.launch(pending.mimeType to pending.fileName)
    }
    LaunchedEffect(download.error) {
        download.error?.let { detail ->
            toasts.show(HapiToastWords(title = downloadFailedTitle, body = detail))
            viewModel.clearDownloadError()
        }
    }

    Scaffold(
        modifier = modifier.fillMaxSize(),
        topBar = {
            TopAppBar(
                navigationIcon = {
                    IconButton(onClick = onBack) {
                        Icon(Icons.AutoMirrored.Filled.ArrowBack, contentDescription = stringResource(R.string.files_back))
                    }
                },
                title = {
                    Column {
                        Text(
                            text = state.fileName,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                        Text(
                            text = formatFileMetadata(state.sizeBytes, state.modifiedAt) ?: state.path,
                            fontSize = 11.sp,
                            color = colors.hint,
                            maxLines = 1,
                            overflow = TextOverflow.MiddleEllipsis,
                        )
                    }
                },
                actions = {
                    // Web `file.tsx`: offered once the read carries content.
                    if (viewModel.isDownloadable()) {
                        if (download.fetching) {
                            CircularProgressIndicator(
                                modifier = Modifier
                                    .padding(horizontal = 16.dp)
                                    .size(20.dp),
                                strokeWidth = 2.dp,
                            )
                        } else {
                            IconButton(
                                onClick = viewModel::requestDownload,
                                enabled = download.ready == null,
                            ) {
                                Icon(
                                    DownloadGlyph,
                                    contentDescription = stringResource(R.string.files_download),
                                )
                            }
                        }
                    }
                    IconButton(onClick = viewModel::refresh) {
                        Icon(Icons.Filled.Refresh, contentDescription = stringResource(R.string.files_refresh))
                    }
                },
            )
        },
    ) { padding ->
        Column(
            modifier = Modifier
                .fillMaxSize()
                .padding(padding),
        ) {
            PathRow(path = state.path)
            ModeToggleRow(state, viewModel)

            Box(
                modifier = Modifier
                    .weight(1f)
                    .fillMaxWidth()
                    .padding(horizontal = 12.dp, vertical = 8.dp),
            ) {
                FileViewerBody(
                    state = state,
                    imageLoader = resolvedImageLoader,
                    htmlDocument = htmlDocument,
                    renderMarkdown = { text, bodyModifier -> FileMarkdownPreview(text, viewModel, onOpenFile, bodyModifier) },
                    scrollKey = scrollKey,
                    scrollMemory = scrollMemory,
                )
            }
        }
    }
}

/** Keeps the file-page back affordance even if its route has no usable path. */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun MissingFileViewerScreen(onBack: () -> Unit) {
    Scaffold(
        topBar = {
            TopAppBar(
                navigationIcon = {
                    IconButton(onClick = onBack) {
                        Icon(Icons.AutoMirrored.Filled.ArrowBack, stringResource(R.string.files_back))
                    }
                },
                title = {
                    Column {
                        Text(stringResource(R.string.files_viewer_file))
                        Text(stringResource(R.string.files_viewer_unknown_path), fontSize = 11.sp, color = MaterialTheme.hapi.hint)
                    }
                },
            )
        },
    ) { padding ->
        Box(Modifier.padding(padding).padding(horizontal = 12.dp)) {
            HintBlock(stringResource(R.string.files_viewer_missing_path))
        }
    }
}

@Composable
internal fun FileViewerBody(
    state: FileViewerUiState,
    imageLoader: ImageLoader,
    htmlDocument: FileViewerViewModel.HtmlPreviewUiState = FileViewerViewModel.HtmlPreviewUiState.Inactive,
    renderMarkdown: @Composable (String, Modifier) -> Unit = { text, modifier -> Markdown(text, modifier) },
    /** Web `fileScrollKey`: null keeps the preview stateless (a fixture body). */
    scrollKey: String? = null,
    scrollMemory: FileViewerScrollMemory = FileViewerScrollMemory.shared,
) {
    // One scroll state for the file body, so a remount can find where the reader
    // stopped (web `restoreFileScroll` + the sessionStorage save on unmount).
    val listState = rememberLazyListState()
    val content = state.content
    // Only the source and image bodies keep a place: the diff's rows are a list
    // of their own ([diffListState]), read once the diff has parsed.
    val contentReady = content is FileContentUiState.Text || content is FileContentUiState.Image
    var restoredKey by remember { mutableStateOf<String?>(null) }
    LaunchedEffect(scrollKey, contentReady) {
        if (scrollKey == null || !contentReady) return@LaunchedEffect
        if (restoredKey != scrollKey) {
            // Restore once per file — a query refresh of the same file must not
            // drag the reader back (web `restoredScrollKeyRef`).
            restoredKey = scrollKey
            scrollMemory.read(scrollKey)?.let { saved -> listState.scrollToItem(saved.index, saved.offset) }
        }
        // Every later stop is remembered where it happened, so leaving the
        // screen (or the files panel remounting) finds it. Recording resumes when
        // the body comes back (a diff round trip does not forget the place).
        snapshotFlow { FileViewerScrollPosition(listState.firstVisibleItemIndex, listState.firstVisibleItemScrollOffset) }
            .collect { position -> scrollMemory.write(scrollKey, position) }
    }
    // The diff body is virtualized in its own list, so it keeps a place of its
    // own, and only once the diff has arrived: before that there are no rows to
    // land on (web restores the page scroller after `git-diff-file` renders).
    val diffListState = rememberLazyListState()
    val diffKey = remember(scrollKey) { scrollKey?.let { it + FileViewerScrollMemory.DIFF_SUFFIX } }
    val diffReady = state.diff is DiffUiState.Ready
    var restoredDiffKey by remember { mutableStateOf<String?>(null) }
    LaunchedEffect(diffKey, diffReady) {
        if (diffKey == null || !diffReady) return@LaunchedEffect
        if (restoredDiffKey != diffKey) {
            restoredDiffKey = diffKey
            scrollMemory.read(diffKey)?.let { saved -> diffListState.scrollToItem(saved.index, saved.offset) }
        }
        snapshotFlow { FileViewerScrollPosition(diffListState.firstVisibleItemIndex, diffListState.firstVisibleItemScrollOffset) }
            .collect { position -> scrollMemory.write(diffKey, position) }
    }
    Column(Modifier.fillMaxSize(), verticalArrangement = Arrangement.spacedBy(8.dp)) {
        (state.diff as? DiffUiState.Failed)?.let { failure ->
            ExpandableFileError(fileErrorMessage(failure.message, diff = true), diff = true)
        }
        Box(Modifier.fillMaxWidth().weight(1f)) {
            when (state.mode) {
                ViewerMode.DIFF -> DiffContent(state, diffListState)
                ViewerMode.FILE -> FileContent(state, imageLoader, htmlDocument, listState, renderMarkdown)
            }
        }
    }
}

@Composable
private fun PathRow(path: String) {
    val colors = MaterialTheme.hapi
    // Sync clipboard API is the deliberate choice, matching CodeBlock's copy.
    @Suppress("DEPRECATION")
    val clipboard = LocalClipboardManager.current
    var copied by remember { mutableStateOf(false) }
    LaunchedEffect(copied) {
        if (copied) {
            delay(1600)
            copied = false
        }
    }

    Row(
        modifier = Modifier
            .fillMaxWidth()
            .padding(start = 16.dp, end = 8.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Text(
            text = path,
            fontSize = 12.sp,
            color = colors.hint,
            maxLines = 1,
            overflow = TextOverflow.MiddleEllipsis,
            modifier = Modifier.weight(1f),
        )
        Text(
            text = stringResource(if (copied) R.string.files_viewer_copied else R.string.files_viewer_copy_path),
            fontSize = 12.sp,
            fontWeight = FontWeight.Medium,
            color = if (copied) MaterialTheme.colorScheme.primary else colors.hint,
            modifier = Modifier
                .clickable {
                    clipboard.setText(AnnotatedString(path))
                    copied = true
                }
                .padding(horizontal = 8.dp, vertical = 6.dp),
        )
    }
}

@Composable
private fun ModeToggleRow(state: FileViewerUiState, viewModel: FileViewerViewModel) {
    val hasDiff = state.diff is DiffUiState.Ready
    val isMarkdownFile = (state.content as? FileContentUiState.Text)?.isMarkdown == true
    val isHtmlFile = (state.content as? FileContentUiState.Text)?.isHtml == true
    if (!hasDiff && !isMarkdownFile && !isHtmlFile && state.focusLine == null) return

    Row(
        modifier = Modifier
            .fillMaxWidth()
            .padding(horizontal = 12.dp, vertical = 6.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        if (hasDiff) {
            ModeChip(stringResource(R.string.files_viewer_diff), state.mode == ViewerMode.DIFF) { viewModel.setMode(ViewerMode.DIFF) }
            ModeChip(stringResource(R.string.files_viewer_file), state.mode == ViewerMode.FILE) { viewModel.setMode(ViewerMode.FILE) }
        }
        if (hasDiff && state.mode == ViewerMode.DIFF) {
            Text("·", color = MaterialTheme.hapi.hint)
            ModeChip(stringResource(R.string.files_viewer_unstaged), !state.staged) { viewModel.setStaged(false) }
            ModeChip(stringResource(R.string.files_viewer_staged), state.staged) { viewModel.setStaged(true) }
        }
        if (isMarkdownFile && state.mode == ViewerMode.FILE) {
            if (hasDiff) Text("·", color = MaterialTheme.hapi.hint)
            ModeChip(stringResource(R.string.files_viewer_source), !state.markdownPreview) { viewModel.setMarkdownPreview(false) }
            ModeChip(stringResource(R.string.files_viewer_preview), state.markdownPreview) { viewModel.setMarkdownPreview(true) }
        }
        if (isHtmlFile && state.mode == ViewerMode.FILE) {
            if (hasDiff) Text("·", color = MaterialTheme.hapi.hint)
            ModeChip(stringResource(R.string.files_viewer_source), !state.htmlPreview) { viewModel.setHtmlPreview(false) }
            ModeChip(stringResource(R.string.files_viewer_preview), state.htmlPreview) { viewModel.setHtmlPreview(true) }
        }
        state.focusLine?.let { line ->
            Text(
                text = stringResource(R.string.files_viewer_line, line),
                fontSize = 11.sp,
                color = MaterialTheme.hapi.hint,
                modifier = Modifier.padding(start = 4.dp),
            )
        }
    }
}

/**
 * One of the viewer's modes (diff / file, unstaged / staged, source / preview). Web `terminal.tsx`'s segmented
 * buttons carry `aria-pressed`; here the chip is a tab of its toggle group, so it says both what it is
 * ([Role.Tab]) and whether it is the one showing ([selected]) — a colour alone says neither to a reader.
 */
@Composable
internal fun ModeChip(label: String, selected: Boolean, onClick: () -> Unit) {
    val colors = MaterialTheme.hapi
    Text(
        text = label,
        fontSize = 12.sp,
        fontWeight = FontWeight.SemiBold,
        color = if (selected) MaterialTheme.colorScheme.onPrimary else colors.hint,
        modifier = Modifier
            .background(
                color = if (selected) MaterialTheme.colorScheme.primary else colors.codeHeaderBackground,
                shape = RoundedCornerShape(50),
            )
            .clickable(onClick = onClick)
            .semantics {
                role = Role.Tab
                this.selected = selected
            }
            .padding(horizontal = 10.dp, vertical = 4.dp),
    )
}

// ---------------------------------------------------------------- content --

@Composable
private fun DiffContent(state: FileViewerUiState, listState: LazyListState) {
    when (val diff = state.diff) {
        DiffUiState.Loading -> LoadingBlock()
        DiffUiState.Empty -> HintBlock(stringResource(R.string.files_viewer_no_changes))
        is DiffUiState.Failed -> Unit // The same warning stays visible after the fallback to file mode.
        // The full-pane viewer reads at the comfortable size — web
        // `DiffView`'s `size="comfortable"` dialog face, `text-sm leading-6`
        // (14sp/24sp). The embedded transcript diff keeps `compact` (12sp/16sp),
        // which is what the web's inline chat surface passes.
        is DiffUiState.Ready -> VirtualizedDiffList(
            files = diff.files,
            modifier = Modifier.fillMaxSize(),
            listState = listState,
            size = DiffTextSize.COMFORTABLE,
        )
    }
}

@Composable
private fun FileContent(
    state: FileViewerUiState,
    imageLoader: ImageLoader,
    htmlDocument: FileViewerViewModel.HtmlPreviewUiState,
    listState: LazyListState,
    renderMarkdown: @Composable (String, Modifier) -> Unit,
) {
    when (val content = state.content) {
        FileContentUiState.Loading -> LoadingBlock()
        is FileContentUiState.Failed -> ExpandableFileError(fileErrorMessage(content.message, diff = false), diff = false)
        FileContentUiState.Empty -> HintBlock(stringResource(R.string.files_viewer_empty))
        FileContentUiState.Binary -> HintBlock(stringResource(R.string.files_viewer_binary))
        is FileContentUiState.Image -> LazyColumn(state = listState, modifier = Modifier.fillMaxSize()) {
            item(key = "image") {
                ImageContent(content, state.fileName, state.sizeBytes, imageLoader)
            }
        }
        is FileContentUiState.Text -> key(state.path) {
            FileTextContent(
                content,
                state.fileName,
                state.markdownPreview,
                state.htmlPreview,
                htmlDocument,
                renderMarkdown,
                listState = listState,
            )
        }
    }
}

@Composable
internal fun FileTextContent(
    content: FileContentUiState.Text,
    fileName: String,
    markdownPreview: Boolean,
    htmlPreview: Boolean,
    htmlDocument: FileViewerViewModel.HtmlPreviewUiState = FileViewerViewModel.HtmlPreviewUiState.Inactive,
    renderMarkdown: @Composable (String, Modifier) -> Unit = { text, modifier -> Markdown(text, modifier) },
    /** The viewer's scroll state, so this file keeps its place across remounts. */
    listState: LazyListState? = null,
) {
    val isMarkdownPreview = content.isMarkdown && markdownPreview
    if (content.isHtml && htmlPreview) {
        when (htmlDocument) {
            FileViewerViewModel.HtmlPreviewUiState.Inactive, FileViewerViewModel.HtmlPreviewUiState.Loading ->
                HintBlock(stringResource(R.string.files_viewer_loading_file))
            is FileViewerViewModel.HtmlPreviewUiState.Ready ->
                HtmlFilePreview(html = htmlDocument.document, fileName = fileName, modifier = Modifier.fillMaxSize())
        }
        return
    }

    // The clipboard takes the decoded file, not the first virtualized chunk.
    val copyable = remember(content.text) { isCopyableFileText(content.text) }
    val chunks = if (isMarkdownPreview) emptyList() else remember(content.text) { splitSourceChunks(content.text) }
    val fallbackListState = rememberLazyListState()
    LazyColumn(
        state = listState ?: fallbackListState,
        modifier = Modifier.fillMaxSize(),
        verticalArrangement = Arrangement.spacedBy(8.dp),
        contentPadding = PaddingValues(bottom = 16.dp),
    ) {
        if (!isMarkdownPreview || copyable) {
            item(key = "file-content-header") {
                FileContentHeader(
                    label = if (isMarkdownPreview) stringResource(R.string.files_viewer_preview) else content.language ?: "text",
                    copyText = content.text.takeIf { copyable },
                    showWrap = !isMarkdownPreview,
                )
            }
        }
        if (isMarkdownPreview) {
            item(key = "markdown") { renderMarkdown(content.text, Modifier.fillMaxWidth()) }
        } else {
            items(chunks, key = { chunk -> chunk.startLine }) { chunk ->
                CodeBlock(
                    code = chunk.text,
                    language = content.language,
                    title = if (chunks.size > 1) {
                        "${content.language ?: fileName} (${chunk.startLine}–${chunk.endLine})"
                    } else {
                        null
                    },
                    showActions = false,
                    startLine = chunk.startLine,
                    modifier = Modifier.fillMaxWidth(),
                )
            }
        }
    }
}

private const val MAX_COPYABLE_FILE_BYTES = 1_000_000

internal fun isCopyableFileText(text: String): Boolean =
    text.length in 1..MAX_COPYABLE_FILE_BYTES && text.toByteArray(Charsets.UTF_8).size <= MAX_COPYABLE_FILE_BYTES

@Composable
private fun FileContentHeader(label: String, copyText: String?, showWrap: Boolean) {
    val colors = MaterialTheme.hapi
    val codeWrap = LocalCodeWrap.current
    @Suppress("DEPRECATION")
    val clipboard = LocalClipboardManager.current
    var copied by remember(copyText) { mutableStateOf(false) }
    LaunchedEffect(copied, copyText) {
        if (copied) {
            delay(1600)
            copied = false
        }
    }
    Row(
        modifier = Modifier.fillMaxWidth()
            .background(colors.codeHeaderBackground, RoundedCornerShape(8.dp))
            .padding(start = 12.dp, end = 4.dp)
            .testTag("file-content-header"),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Text(
            label.uppercase(), fontFamily = FontFamily.Monospace, fontSize = 11.sp,
            color = colors.codeHeaderForeground, maxLines = 1, overflow = TextOverflow.Ellipsis,
            modifier = Modifier.weight(1f),
        )
        if (showWrap) {
            IconButton(onClick = { codeWrap.onToggle(!codeWrap.wrap) }) {
                Icon(
                    HapiIcons.Wrap,
                    stringResource(if (codeWrap.wrap) R.string.code_wrap_disable else R.string.code_wrap_enable),
                    tint = if (codeWrap.wrap) MaterialTheme.colorScheme.onSurface else colors.codeHeaderForeground,
                    modifier = Modifier.size(14.dp),
                )
            }
        }
        if (copyText != null) {
            IconButton(
                onClick = {
                    // Binder/clipboard errors (especially on large files) must not crash the viewer
                    // or report a successful copy. Download remains available for the original bytes.
                    copied = runCatching { clipboard.setText(AnnotatedString(copyText)) }.isSuccess
                },
                modifier = Modifier.testTag("file-copy-content"),
            ) {
                Icon(
                    if (copied) HapiIcons.Check else HapiIcons.Copy,
                    stringResource(R.string.files_viewer_copy_content),
                    tint = colors.codeHeaderForeground,
                    modifier = Modifier.size(14.dp),
                )
            }
        }
    }
}

@Composable
private fun fileErrorMessage(message: String, diff: Boolean): String {
    val detail = message.trim()
    val fallback = stringResource(if (diff) R.string.files_error_load_diff else R.string.files_error_read_file)
    val webFallback = if (diff) "Failed to load diff" else "Failed to read file"
    return if (detail.isEmpty() || detail == fallback || detail == webFallback ||
        detail == "Missing session or path" || detail == "Session unavailable"
    ) {
        stringResource(if (diff) R.string.files_viewer_diff_unavailable else R.string.files_viewer_read_failed)
    } else {
        stringResource(if (diff) R.string.files_viewer_diff_unavailable_detail else R.string.files_viewer_read_failed_detail, detail)
    }
}

@Composable
private fun ExpandableFileError(message: String, diff: Boolean) {
    val preview = remember(message) { fileErrorPreview(message) }
    var expanded by remember(message) { mutableStateOf(false) }
    val toggle = stringResource(if (expanded) R.string.files_viewer_collapse_error else R.string.files_viewer_expand_error)
    val colors = MaterialTheme.hapi
    Text(
        text = if (expanded || preview == null) message else preview,
        fontSize = if (diff) 12.sp else 13.sp,
        color = colors.hint,
        maxLines = if (!expanded && preview != null) 1 else Int.MAX_VALUE,
        overflow = TextOverflow.Ellipsis,
        modifier = Modifier.fillMaxWidth()
            .then(if (diff) Modifier.background(MaterialTheme.colorScheme.tertiaryContainer.copy(alpha = .35f), RoundedCornerShape(6.dp)) else Modifier)
            .then(if (preview != null) Modifier.clickable(onClickLabel = toggle, role = Role.Button) { expanded = !expanded } else Modifier)
            .semantics { liveRegion = LiveRegionMode.Polite }
            .testTag(if (diff) "file-diff-error" else "file-read-error")
            .heightIn(max = 160.dp)
            .then(if (expanded || preview == null) Modifier.verticalScroll(rememberScrollState()) else Modifier)
            .padding(8.dp),
    )
}

/**
 * Web `ExpandableErrorMessage`: count graphemes, not UTF-16 code units, and
 * collapse whitespace to one line. Shared with the 变更 tab's git error line.
 */
internal fun fileErrorPreview(message: String): String? {
    val singleLine = message.replace(Regex("[\\s\\p{Z}\\uFEFF]+"), " ").trim()
    val graphemes = BreakIterator.getCharacterInstance(Locale.ROOT).apply { setText(singleLine) }
    var end = 0
    repeat(160) {
        end = graphemes.next()
        if (end == BreakIterator.DONE) return null
    }
    return if (end < singleLine.length) singleLine.substring(0, end).trimEnd() + "…" else null
}

private enum class HtmlPresentation { Fullscreen, Window }

@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun HtmlFilePreview(
    html: String,
    fileName: String,
    modifier: Modifier = Modifier,
    render: @Composable (String, Modifier) -> Unit = { text, viewModifier -> HtmlPreviewWebView(text, viewModifier) },
) {
    var presentation by remember(html, fileName) { mutableStateOf<HtmlPresentation?>(null) }
    Column(modifier) {
        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.End) {
            TextButton(onClick = { presentation = HtmlPresentation.Fullscreen }) {
                Text(stringResource(R.string.files_viewer_html_fullscreen))
            }
            TextButton(onClick = { presentation = HtmlPresentation.Window }) {
                Text(stringResource(R.string.files_viewer_html_open_window))
            }
        }
        render(html, Modifier.fillMaxWidth().weight(1f))
    }
    presentation?.let { target ->
        val close = { presentation = null }
        // Never open untrusted source in an external browser with a different isolation policy.
        Dialog(
            onDismissRequest = close,
            properties = DialogProperties(usePlatformDefaultWidth = false, dismissOnClickOutside = false),
        ) {
            Surface(Modifier.fillMaxSize().testTag("file-html-${target.name.lowercase()}")) {
                if (target == HtmlPresentation.Window) {
                    Scaffold(
                        topBar = {
                            TopAppBar(
                                title = { Text(fileName, maxLines = 1, overflow = TextOverflow.Ellipsis) },
                                navigationIcon = { HtmlPreviewCloseButton(close) },
                            )
                        },
                    ) { padding -> render(html, Modifier.fillMaxSize().padding(padding)) }
                } else {
                    Box(Modifier.fillMaxSize()) {
                        render(html, Modifier.fillMaxSize())
                        Surface(
                            modifier = Modifier.align(Alignment.TopEnd).padding(8.dp),
                            shape = RoundedCornerShape(50),
                        ) { HtmlPreviewCloseButton(close) }
                    }
                }
            }
        }
    }
}

@Composable
private fun HtmlPreviewCloseButton(onClose: () -> Unit) {
    IconButton(onClick = onClose, modifier = Modifier.testTag("file-html-close")) {
        Icon(Icons.Filled.Close, stringResource(R.string.files_viewer_html_close))
    }
}

/**
 * The resource policy of the viewer's sandboxed HTML preview — the Android
 * counterpart of the web client's `sandbox="allow-scripts"` iframe with no CSP
 * (`web/src/components/HtmlFilePreview.tsx`: scripts run, the page gets an
 * opaque origin, and it may still fetch remote sub-resources). Pure, free of
 * Android types, and the *only* place the preview's decisions are made:
 * [HtmlPreviewWebView]'s `WebViewClient` just asks it.
 *
 * The four walls that stay up regardless of what a previewed file asks for:
 * no local-file/`content:` access (the WebView settings), no top-level
 * navigation (a preview is a dead end), no mixed content
 * (`MIXED_CONTENT_NEVER_ALLOW`), and no scheme outside this allowlist.
 */
internal object HtmlPreviewPolicy {

    /**
     * Schemes a previewed document may load sub-resources from.
     *
     * - `https` — remote images, CDN stylesheets, fonts: exactly what the web
     *   iframe may reach. Plain `http` stays out (see
     *   [WebSettings.MIXED_CONTENT_NEVER_ALLOW] in [HtmlPreviewWebView] and the
     *   cleartext ban below).
     * - `data:` / `blob:` — the inliner's `data:` payloads (images, fonts,
     *   stylesheets, scripts become data URLs) and URLs scripts mint with
     *   `URL.createObjectURL`.
     * - `about:` — `about:blank`, the page the WebView itself starts on.
     *
     * `javascript:` is deliberately absent: script evaluation is not a
     * sub-resource request, so a `javascript:` URL never reaches
     * `shouldInterceptRequest`; as a *URL* it is refused like every other
     * scheme not listed here.
     */
    val RESOURCE_SCHEMES: Set<String> = setOf("https", "data", "blob", "about")

    /** True when this sub-resource request may load (https/CDN assets, data:, blob:, about:). */
    fun allowsResource(url: String?): Boolean {
        val scheme = schemeOf(url) ?: return false
        return scheme in RESOURCE_SCHEMES
    }

    /**
     * True when this top-level navigation must be intercepted — which is every
     * one of them: link clicks, form posts, meta refreshes and redirects to any
     * scheme, external `https` included. External links are intercepted; the
     * preview is a dead-end by design. [url] is taken only because the caller
     * has it to hand — the answer does not depend on it.
     */
    fun blocksNavigation(url: String?): Boolean = true

    /**
     * The request's lowercased scheme, or null when [url] is null, blank, or
     * not a URL with a scheme (`RFC 3986`: `ALPHA *( ALPHA / DIGIT / "+" / "-"
     * / "." ) ":"`). Everything unparseable is refused, so a malformed string
     * fails closed instead of falling through to a load.
     */
    private fun schemeOf(url: String?): String? {
        val trimmed = url?.trim().orEmpty()
        if (trimmed.isEmpty()) return null
        val colon = trimmed.indexOf(':')
        if (colon <= 0) return null
        val scheme = trimmed.substring(0, colon)
        if (!isAsciiLetter(scheme[0])) return null
        for (index in 1 until scheme.length) {
            val ch = scheme[index]
            if (!isAsciiLetter(ch) && ch !in '0'..'9' && ch != '+' && ch != '-' && ch != '.') return null
        }
        return scheme.lowercase()
    }

    private fun isAsciiLetter(ch: Char): Boolean = ch in 'a'..'z' || ch in 'A'..'Z'
}

/** The refusal answer for a blocked sub-resource: an empty `text/plain` body. */
private fun blockedResourceResponse(): WebResourceResponse =
    WebResourceResponse("text/plain", "utf-8", ByteArrayInputStream(ByteArray(0)))

@Suppress("DEPRECATION")
@SuppressLint("SetJavaScriptEnabled")
@Composable
private fun HtmlPreviewWebView(html: String, modifier: Modifier = Modifier) {
    // Key the actual view to the source. Ordinary screen recompositions must not rerun scripts.
    key(html) {
        AndroidView(
            modifier = modifier,
            factory = { ctx ->
                WebView(ctx).apply {
                    setBackgroundColor(android.graphics.Color.WHITE)
                    settings.apply {
                        javaScriptEnabled = true
                        javaScriptCanOpenWindowsAutomatically = false
                        setSupportMultipleWindows(false)
                        // No local-file / provider access, and no file-URL origin
                        // privileges on top of that (implied by the line above,
                        // stated anyway — the preview only ever holds a string).
                        allowFileAccess = false
                        allowContentAccess = false
                        setAllowFileAccessFromFileURLs(false)
                        setAllowUniversalAccessFromFileURLs(false)
                        // Remote sub-resources are part of the web's preview
                        // contract (`<img src="https://…">`, a CDN stylesheet),
                        // so the blanket network block is gone — the allowlist in
                        // [HtmlPreviewPolicy] now decides request by request.
                        blockNetworkLoads = false
                        // https-only documents (base URL below) never upgrade a
                        // cleartext sub-resource into the preview.
                        mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
                        domStorageEnabled = false
                        databaseEnabled = false
                        setSupportZoom(true)
                        builtInZoomControls = true
                        displayZoomControls = false
                    }
                    webViewClient = object : WebViewClient() {
                        /**
                         * External links are intercepted; the preview is a dead-end
                         * by design (see [HtmlPreviewPolicy.blocksNavigation]) — a
                         * previewed page can never navigate the app away.
                         */
                        override fun shouldOverrideUrlLoading(view: WebView?, request: WebResourceRequest?): Boolean =
                            HtmlPreviewPolicy.blocksNavigation(request?.url?.toString())

                        /** Every sub-resource passes the allowlist; anything else gets an empty body. */
                        override fun shouldInterceptRequest(
                            view: WebView?, request: WebResourceRequest?,
                        ): WebResourceResponse? =
                            if (HtmlPreviewPolicy.allowsResource(request?.url?.toString())) null
                            else blockedResourceResponse()
                    }
                    loadDataWithBaseURL("https://hapi-preview.invalid/", html, "text/html", "utf-8", null)
                }
            },
            onRelease = { view -> view.destroy() },
        )
    }
}

internal data class SourceChunk(val startLine: Int, val endLine: Int, val text: String)

internal fun splitSourceChunks(text: String, linesPerChunk: Int = FILE_CHUNK_LINES): List<SourceChunk> {
    if (text.isEmpty()) return listOf(SourceChunk(1, 1, ""))
    val trimmed = text.removeSuffix("\n")
    val lines = trimmed.split('\n')
    if (lines.size <= linesPerChunk) {
        return listOf(SourceChunk(1, lines.size, text))
    }
    val chunks = ArrayList<SourceChunk>((lines.size + linesPerChunk - 1) / linesPerChunk)
    var index = 0
    while (index < lines.size) {
        val endExclusive = minOf(index + linesPerChunk, lines.size)
        chunks += SourceChunk(
            startLine = index + 1,
            endLine = endExclusive,
            text = lines.subList(index, endExclusive).joinToString("\n"),
        )
        index = endExclusive
    }
    return chunks
}

@Composable
private fun ImageContent(
    content: FileContentUiState.Image,
    fileName: String,
    /** The read's byte count, worn by the viewer's title bar (web `ImagePreview fileSize`). */
    sizeBytes: Long?,
    imageLoader: ImageLoader,
) {
    var viewerOpen by remember(content) { mutableStateOf(false) }
    var failed by remember(content) { mutableStateOf(false) }
    val zoomHint = stringResource(R.string.files_image_zoom_hint)
    if (!failed) {
        AsyncImage(
            model = content.bytes,
            imageLoader = imageLoader,
            contentDescription = fileName,
            onState = { state -> failed = state is AsyncImagePainter.State.Error },
            contentScale = ContentScale.Fit,
            modifier = Modifier
                .fillMaxWidth()
                .clickable(onClickLabel = zoomHint) { viewerOpen = true },
        )
    } else {
        HintBlock(stringResource(R.string.files_viewer_image_unsupported))
    }
    if (viewerOpen) {
        ZoomableImageViewerDialog(
            // Web `file.tsx` → `ImagePreview`: the file's own byte count, its
            // pixel size measured by the viewer once the bitmap is there.
            images = listOf(
                ZoomableImage(
                    content = ZoomableImageContent.Loaded(content.bytes, imageLoader),
                    fileName = fileName,
                    sizeBytes = sizeBytes,
                ),
            ),
            onDismiss = { viewerOpen = false },
        )
    }
}

/**
 * The content skeleton (`FileContentSkeleton` in the web): `role="status" aria-live="polite"` with its label in
 * an `sr-only` span, so the reader is told what is being read rather than finding a bare spinner.
 */
@Composable
internal fun LoadingBlock(label: String = stringResource(R.string.files_viewer_loading_file)) {
    Box(
        modifier = Modifier
            .fillMaxWidth()
            .testTag("file-loading")
            .semantics { contentDescription = label; liveRegion = LiveRegionMode.Polite }
            .padding(top = 48.dp),
        contentAlignment = Alignment.Center,
    ) {
        CircularProgressIndicator()
    }
}

@Composable
private fun HintBlock(text: String) {
    Text(
        text = text,
        fontSize = 13.sp,
        color = MaterialTheme.hapi.hint,
        modifier = Modifier.padding(horizontal = 8.dp, vertical = 16.dp),
    )
}
