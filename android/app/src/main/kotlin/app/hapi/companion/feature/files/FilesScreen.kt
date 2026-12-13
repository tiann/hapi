package app.hapi.companion.feature.files

import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.compose.animation.core.LinearEasing
import androidx.compose.animation.core.RepeatMode
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.infiniteRepeatable
import androidx.compose.animation.core.rememberInfiniteTransition
import androidx.compose.animation.core.tween
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyListState
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Scaffold
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.composed
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.draw.shadow
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.StrokeJoin
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.input.pointer.PointerEventPass
import androidx.compose.ui.input.pointer.PointerEventType
import androidx.compose.ui.input.pointer.PointerType
import androidx.compose.ui.input.pointer.isSecondaryPressed
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.layout.onGloballyPositioned
import androidx.compose.ui.layout.positionInWindow
import androidx.compose.ui.platform.LocalClipboardManager
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.platform.LocalSoftwareKeyboardController
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.CollectionInfo
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.collectionInfo
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.disabled
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.onClick
import androidx.compose.ui.semantics.onLongClick
import androidx.compose.ui.semantics.role
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.TextRange
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.TextFieldValue
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.IntOffset
import androidx.compose.ui.unit.IntRect
import androidx.compose.ui.unit.IntSize
import androidx.compose.ui.unit.LayoutDirection
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import app.hapi.companion.R
import app.hapi.companion.feature.chat.ChatHeader
import app.hapi.companion.feature.chat.ChatHeaderUi
import app.hapi.companion.feature.chat.HeaderAction
import app.hapi.companion.feature.chat.HeaderActionsEnd
import app.hapi.companion.feature.chat.OutlineOpenSignal
import app.hapi.companion.ui.components.DownloadGlyph
import app.hapi.companion.ui.components.FolderGlyph
import app.hapi.companion.ui.components.GitBranchGlyph
import app.hapi.companion.ui.components.HapiActionMenuAt
import app.hapi.companion.ui.components.HapiActionMenuGap
import app.hapi.companion.ui.components.HapiActionMenuHeading
import app.hapi.companion.ui.components.HapiActionMenuItem
import app.hapi.companion.ui.components.HapiChoiceDialog
import app.hapi.companion.ui.components.HapiIcons
import app.hapi.companion.ui.components.HapiMenuAnchor
import app.hapi.companion.ui.components.HapiPageHeader
import app.hapi.companion.ui.components.HapiPageTitleSize
import app.hapi.companion.ui.components.HapiToastWords
import app.hapi.companion.ui.components.LocalHapiToasts
import app.hapi.companion.ui.components.SortGlyph
import app.hapi.companion.ui.components.Text
import app.hapi.companion.ui.components.shape
import app.hapi.companion.ui.components.spec
import app.hapi.companion.ui.components.webIcon
import app.hapi.companion.ui.theme.HapiPalette
import app.hapi.companion.ui.theme.HapiTypography
import app.hapi.companion.ui.theme.hapiTokens
import app.hapi.protocol.git.GitFileChange
import app.hapi.protocol.git.GitFileStatus
import app.hapi.protocol.git.GitStatusFiles
import app.hapi.protocol.wire.FileSearchItem
import kotlinx.coroutines.launch

/**
 * The session's files (web `/sessions/$sessionId/files`: `routes/sessions/files.tsx` with
 * `components/SessionFiles/DirectoryTree.tsx`), the page the chat header's files button opens.
 *
 * The header is the conversation's own — web `SessionHeader`, with the files button in its
 * pressed look, and the session's ⋮ menu in its [actions] slot — when the conversation is under
 * this page; without it a plain one. In the wide workspace's third column the page draws its own
 * 40dp head instead ("files" and a close button, web `files.tsx:538-552`'s `filesPanel?.inPanel`
 * branch), because that column sits beside the conversation's header rather than under it.
 * Under the header: the search strip with the refresh button; the two tabs, 变更 and 目录; then
 * the open tab's list — or, while the search box has a query, what the search found, whichever
 * tab is open.
 *
 * 变更: the branch line, then a section for the staged files and one for the unstaged, each row
 * a file glyph, its name over its folder, the lines added and removed, and the status letter in
 * its colour. 目录: the tree, folders first, 14 further in with each level, a download button on
 * every file. A row opens the file viewer (a 变更 row carries its staged side); a long press on a
 * file row opens the file menu where the finger was (web `FileActionMenu`): copy the path, copy
 * the absolute path, add the path to the conversation's composer.
 */
@Composable
fun FilesScreen(
    viewModel: FilesViewModel,
    onBack: () -> Unit,
    onOpenFile: (path: String, staged: Boolean?) -> Unit,
    modifier: Modifier = Modifier,
    /** The conversation's header (web `SessionHeader`), when its entry is under this page; null draws a plain one. */
    header: ChatHeaderUi? = null,
    /** Web `handleAddFileToComposer`: the path goes into the conversation's composer and the page returns to it; null hides the row. */
    onAddFileToComposer: ((path: String) -> Unit)? = null,
    /** The hub this session lives on: the scroll memory's key is hub + session + tab (null keeps no places). */
    hubUrl: String? = null,
    /** Web `hapi-dir-scroll-<sessionId>:<tab>` twin: where each of the three lists was left. */
    scrollMemory: FilesListScrollMemory = FilesListScrollMemory.shared,
    /**
     * Web `filesPanel?.inPanel` (`files.tsx:538-552`): this page is the wide workspace's third
     * column, so it draws the column's own 40dp head ("文件" and ✕) instead of the conversation's
     * header — and no ⋮ menu, which the web's column does not have either.
     */
    inPanel: Boolean = false,
    /** The column's ✕; null falls back to [onBack] (the same way out, as on the web). */
    onClose: (() -> Unit)? = null,
    /**
     * The session's ⋮ menu (web `SessionHeader`'s `SessionActionMenu`, which `files.tsx:554`
     * draws on this route too), handed in by the caller that owns the conversation's model.
     * Null — no conversation under this page, or a fixture — leaves only the page's own actions.
     */
    actions: (@Composable () -> Unit)? = null,
) {
    // Entering the page (web: the files route's queries mounting with their cached
    // data). The first entry loads everything; a later entry — the holder keeps the
    // view model across the route — refreshes the open tab in the background, which
    // is why this is a `DisposableEffect` on the view model and not a one-shot
    // `LaunchedEffect`: each new composition of this screen is one more entry.
    DisposableEffect(viewModel) {
        viewModel.start()
        onDispose { }
    }
    val changes by viewModel.changes.collectAsState()
    val browse by viewModel.browse.collectAsState()
    val search by viewModel.search.collectAsState()
    val sort by viewModel.sort.collectAsState()
    val tab by viewModel.tab.collectAsState()
    val downloads by viewModel.downloads.collectAsState()
    val workspacePath by viewModel.workspacePath.collectAsState()

    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    // Said into the app's toasts, as the web's download failure is (web `DirectoryTree`'s `addToast`).
    val toasts = LocalHapiToasts.current
    val downloadFailedTitle = stringResource(R.string.files_download_failed)
    val downloadFailedDefault = stringResource(R.string.files_download_failed_default)
    val downloadPicker = rememberLauncherForActivityResult(CreateDocumentNamed()) { uri ->
        val pending = viewModel.downloads.value.ready
        if (uri != null && pending != null) {
            scope.launch {
                if (!FileDownloads.writeTo(context, uri, pending.bytes)) {
                    toasts.show(HapiToastWords(title = downloadFailedTitle, body = downloadFailedDefault))
                }
            }
        }
        viewModel.consumeReadyDownload()
    }
    LaunchedEffect(downloads.ready) {
        val pending = downloads.ready ?: return@LaunchedEffect
        downloadPicker.launch(pending.mimeType to pending.fileName)
    }
    LaunchedEffect(downloads.error) {
        downloads.error?.let { detail ->
            toasts.show(HapiToastWords(title = downloadFailedTitle, body = detail))
            viewModel.clearDownloadError()
        }
    }

    // Hub + session, once: each list's own key adds its tab. A fixture body
    // (no hub) keeps no places, as the web keeps none without a session.
    val scrollKeys = remember(hubUrl, viewModel.sessionId, scrollMemory) {
        hubUrl?.let { FilesListScrollKeys(memory = scrollMemory, hubUrl = it, sessionId = viewModel.sessionId) }
    }
    FilesPage(
        header = header,
        tab = tab,
        changes = changes,
        browse = browse,
        search = search,
        sort = sort,
        downloads = downloads,
        workspacePath = workspacePath,
        onBack = onBack,
        onOpenFile = onOpenFile,
        onSelectTab = viewModel::setTab,
        onQueryChange = viewModel::setSearchQuery,
        onSortChange = viewModel::setSort,
        onRefresh = viewModel::refresh,
        onToggle = viewModel::toggleDirectory,
        onDownload = viewModel::downloadFile,
        onAddFileToComposer = onAddFileToComposer,
        scrollKeys = scrollKeys,
        modifier = modifier,
        inPanel = inPanel,
        onClose = onClose,
        actions = actions,
    )
}

/**
 * The page over a state (the part [FilesScreen] hands its ViewModel's to): the header, the search strip,
 * the tabs and what is showing — kept apart from the ViewModel so a specimen can draw any state.
 */
@Composable
internal fun FilesPage(
    header: ChatHeaderUi?,
    tab: FilesTab,
    changes: ChangesUiState,
    browse: BrowseUiState,
    search: SearchUiState,
    sort: DirectorySort,
    downloads: DownloadsUiState,
    workspacePath: String?,
    onBack: () -> Unit,
    onOpenFile: (path: String, staged: Boolean?) -> Unit,
    onSelectTab: (FilesTab) -> Unit,
    onQueryChange: (String) -> Unit,
    onSortChange: (DirectorySort) -> Unit,
    onRefresh: () -> Unit,
    onToggle: (path: String) -> Unit,
    onDownload: (path: String, fileName: String) -> Unit,
    onAddFileToComposer: ((path: String) -> Unit)?,
    modifier: Modifier = Modifier,
    /** Where each list was left (web `hapi-dir-scroll-<sessionId>:<tab>`); null keeps no places. */
    scrollKeys: FilesListScrollKeys? = null,
    /** Web `filesPanel?.inPanel`: draw the third column's own 40dp head instead of a header. */
    inPanel: Boolean = false,
    /** That head's ✕; null falls back to [onBack]. */
    onClose: (() -> Unit)? = null,
    /** The session's ⋮ menu, drawn in the conversation header's actions (null leaves the page's own two). */
    actions: (@Composable () -> Unit)? = null,
) {
    // Each list keeps its own place, and keeps it across remounts — the wide
    // workspace's panel swaps this page for a file viewer and back, which used to
    // land every list at the top (web `files.tsx` restores the entry on mount).
    val changesListState = rememberFilesListState(scrollKeys, scrollKeys?.key(FilesTab.CHANGES))
    val browseListState = rememberFilesListState(scrollKeys, scrollKeys?.key(FilesTab.DIRECTORIES))
    val searchListState = rememberFilesListState(scrollKeys, scrollKeys?.searchKey())

    // One file menu at a time (web keeps a page-level menu singleton), opened where the finger was.
    var menu by remember { mutableStateOf<FileMenu?>(null) }
    val menuActions = FileMenuActions(
        menu = menu,
        workspacePath = workspacePath,
        onOpenMenu = { path, x, y -> menu = FileMenu(path, x, y) },
        onDismissMenu = { menu = null },
        // Web `appendFileReferenceToComposerDraft`: the path in backticks.
        // Web `appendFileReferenceToComposerDraft`: the path in backticks, as its own line after what is there.
        onAddToComposer = onAddFileToComposer?.let { add -> { path: String -> add("`$path`") } },
    )

    val tokens = MaterialTheme.hapiTokens
    val returnToChat = stringResource(R.string.files_return_to_chat)
    // Web `session.outline.open`: the header's outline toggle, which here asks
    // the conversation to open its outline and returns to it (web
    // `handleToggleOutline` → `/sessions/:id?outline=true`).
    val openOutline = stringResource(R.string.outline_open)
    val searching = search.query.isNotBlank()
    Scaffold(
        modifier = modifier.fillMaxSize(),
        containerColor = tokens.bg,
        topBar = {
            when {
                // Web `filesPanel?.inPanel`: the wide workspace's third column is beside
                // the conversation's header, not under it, so it draws its own head — the
                // page's title and the ✕ that closes the column.
                inPanel -> FilesPanelHead(onClose = onClose ?: onBack)
                header != null -> {
                    ChatHeader(
                        header = header,
                        reconnecting = false,
                        onBack = onBack,
                        onRetry = {},
                        modifier = Modifier.padding(end = HeaderActionsEnd).testTag("files-header"),
                    ) {
                        // Web `headerToggleClass(true)`: the files button in its pressed look, which returns to the conversation.
                        HeaderAction(icon = HapiIcons.Files, contentDescription = returnToChat, onClick = onBack, modifier = Modifier.testTag("files-return"), active = true)
                        // Web's outline button: opens the conversation's outline.
                        HeaderAction(
                            icon = HapiIcons.Outline,
                            contentDescription = openOutline,
                            onClick = {
                                OutlineOpenSignal.request()
                                onBack()
                            },
                            modifier = Modifier.testTag("files-outline"),
                        )
                        // The session's own ⋮ menu (web `files.tsx:554` renders `SessionHeader`,
                        // whose `SessionActionMenu` this is). Absent without a conversation to wire.
                        actions?.invoke()
                    }
                }
                else -> HapiPageHeader(title = stringResource(R.string.files_title), onBack = onBack, titleSize = HapiPageTitleSize.Medium, tag = "files-header")
            }
        },
    ) { padding ->
        Column(
            modifier = Modifier
                .fillMaxSize()
                .padding(padding),
        ) {
            SearchBar(
                query = search.query,
                onQueryChange = onQueryChange,
                sort = sort,
                onSortChange = onSortChange,
                showSort = tab == FilesTab.DIRECTORIES || searching,
                onRefresh = onRefresh,
            )
            Tabs(tab = tab, onSelect = onSelectTab)
            Box(Modifier.fillMaxWidth().weight(1f)) {
                when {
                    searching -> SearchResults(search, menuActions, searchListState) { onOpenFile(it, null) }
                    tab == FilesTab.CHANGES -> ChangesList(changes, menuActions, changesListState, onOpenFile)
                    else -> DirectoryTree(
                        state = browse,
                        downloads = downloads,
                        menuActions = menuActions,
                        listState = browseListState,
                        onToggle = onToggle,
                        onOpenFile = { onOpenFile(it, null) },
                        onDownload = onDownload,
                    )
                }
            }
        }
    }

    menu?.let { open -> FileActionsMenu(menuActions, open.path) }
}

/**
 * The wide workspace's third column head (web `files.tsx:538-552`, the
 * `filesPanel?.inPanel` branch): 40 tall under the status bar, the page's title
 * with the room left over, and the ✕ that closes the column (`button.close`,
 * a 32px round button with a 16px glyph in the hint color).
 */
@Composable
private fun FilesPanelHead(onClose: () -> Unit) {
    val tokens = MaterialTheme.hapiTokens
    val closeLabel = stringResource(R.string.dialog_close)
    Column(Modifier.fillMaxWidth().background(tokens.bg).statusBarsPadding()) {
        Row(
            modifier = Modifier
                .testTag("files-panel-head")
                .fillMaxWidth()
                .height(40.dp)
                .drawBehind {
                    // The hairline has a pixel of its own under the padding, as a CSS border does.
                    val y = size.height - 1.dp.toPx()
                    drawLine(tokens.border, Offset(0f, y), Offset(size.width, y), strokeWidth = 1.dp.toPx())
                }
                .padding(start = 12.dp, end = 8.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Text(
                text = stringResource(R.string.files_title),
                style = MaterialTheme.typography.bodyLarge.copy(fontWeight = FontWeight.SemiBold),
                color = tokens.fg,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.weight(1f).testTag("files-panel-title"),
            )
            Box(
                modifier = Modifier
                    .testTag("files-panel-close")
                    .size(32.dp)
                    .clip(CircleShape)
                    .pressable(role = Role.Button, onClick = onClose)
                    .semantics { contentDescription = closeLabel },
                contentAlignment = Alignment.Center,
            ) {
                Icon(HapiIcons.Close, contentDescription = null, tint = tokens.hint, modifier = Modifier.size(16.dp))
            }
        }
    }
}

/**
 * A files route for a session with no workspace path: the web offers no such
 * page at all (`SessionChat.tsx:2679` hides the entry; `files.tsx` has nothing to
 * list), so a route that arrives anyway — a restored back stack, a deep link —
 * keeps its back affordance and says why there is nothing here.
 */
@Composable
internal fun MissingFilesScreen(onBack: () -> Unit) {
    val tokens = MaterialTheme.hapiTokens
    Scaffold(
        containerColor = tokens.bg,
        topBar = {
            HapiPageHeader(
                title = stringResource(R.string.files_title),
                onBack = onBack,
                titleSize = HapiPageTitleSize.Medium,
                tag = "files-missing-header",
            )
        },
    ) { padding ->
        Text(
            text = stringResource(R.string.files_missing_workspace),
            style = MaterialTheme.typography.bodyMedium,
            color = tokens.hint,
            modifier = Modifier.padding(padding).padding(horizontal = 20.dp, vertical = 16.dp).testTag("files-missing-body"),
        )
    }
}

// ------------------------------------------------------- file-action menu --

/** The file menu's state: the file it is about, and where the finger that opened it was (window pixels). */
private data class FileMenu(val path: String, val x: Int, val y: Int)

/** Cross-tab wiring for the long-press file menu (web `FileActionMenu` twin). */
private data class FileMenuActions(
    val menu: FileMenu?,
    val workspacePath: String?,
    val onOpenMenu: (path: String, x: Int, y: Int) -> Unit,
    val onDismissMenu: () -> Unit,
    val onAddToComposer: ((path: String) -> Unit)?,
)

/**
 * The long-press file menu (web `FileActionMenu`): an action menu whose left edge starts at the
 * finger (web `useAnchoredMenu` with `align: 'start'`), with the web's heading and its rows.
 */
@Composable
private fun FileActionsMenu(actions: FileMenuActions, path: String) {
    // Sync clipboard API is the deliberate choice (PathRow / CodeBlock precedent).
    @Suppress("DEPRECATION")
    val clipboard = LocalClipboardManager.current
    val haptic = LocalHapticFeedback.current

    fun copy(value: String) {
        clipboard.setText(AnnotatedString(value))
        haptic.performHapticFeedback(HapticFeedbackType.LongPress)
        actions.onDismissMenu()
    }

    val open = actions.menu ?: return
    HapiActionMenuAt(
        expanded = open.path == path,
        onDismissRequest = actions.onDismissMenu,
        anchor = HapiMenuAnchor.Point(open.x, open.y, startAligned = true),
    ) {
        HapiActionMenuHeading(text = stringResource(R.string.files_menu_title))
        HapiActionMenuItem(
            text = stringResource(R.string.files_menu_copy_path),
            icon = HapiIcons.Copy,
            onClick = { copy(path) },
        )
        HapiActionMenuGap()
        HapiActionMenuItem(
            text = stringResource(R.string.files_menu_copy_absolute_path),
            icon = HapiIcons.Copy,
            onClick = { copy(FilePaths.resolveAbsoluteFilePath(actions.workspacePath, path)) },
        )
        actions.onAddToComposer?.let { addToComposer ->
            HapiActionMenuGap()
            HapiActionMenuItem(
                text = stringResource(R.string.files_menu_add_to_composer),
                icon = HapiIcons.PlusCircle,
                onClick = {
                    actions.onDismissMenu()
                    addToComposer(path)
                },
            )
        }
    }
}

// ---------------------------------------------------------------- gestures --

/** A plain press (no ripple: the web's rows only change on hover) that accessibility can perform too. */
private fun Modifier.pressable(enabled: Boolean = true, role: Role? = null, onClick: () -> Unit): Modifier =
    pointerInput(enabled, onClick) {
        if (enabled) detectTapGestures(onTap = { onClick() })
    }
        .semantics {
            role?.let { this.role = it }
            if (!enabled) disabled()
            this.onClick {
                if (!enabled) return@onClick false
                onClick()
                true
            }
        }

/**
 * Web `useFileMenuTrigger`'s `onContextMenu`: a **mouse's secondary button** opens the row's menu,
 * a touch's long press does — and the two never blur into each other. A drag or a touch press that
 * happens to last long is not a right click, and a right click is not a tap (the press is consumed
 * before [detectTapGestures] can call it one).
 */
internal fun isFileMenuSecondaryClick(
    eventType: PointerEventType,
    pointerType: PointerType,
    secondaryPressed: Boolean,
): Boolean = eventType == PointerEventType.Press && pointerType == PointerType.Mouse && secondaryPressed

/**
 * A row that opens on a tap and, when [onLongPress] is given, reports the menu on a long press —
 * with the place in the window the finger holds, so the menu can start there as the web's does —
 * or at the pointer on a mouse's right click (web `useFileMenuTrigger` `onContextMenu`).
 */
private fun Modifier.rowPress(onClick: () -> Unit, onLongPress: ((x: Int, y: Int) -> Unit)? = null): Modifier = composed {
    var origin by remember { mutableStateOf(Offset.Zero) }
    onGloballyPositioned { origin = it.positionInWindow() }
        .pointerInput(onLongPress) {
            detectTapGestures(
                onTap = { onClick() },
                onLongPress = onLongPress?.let { report -> { place: Offset -> report((origin.x + place.x).toInt(), (origin.y + place.y).toInt()) } },
            )
        }
        // Innermost of the row's pointer nodes, so the secondary press is consumed on the way out
        // (Main pass runs inner → outer) before detectTapGestures reads it as a down: a right click
        // opens the menu and never also opens the file. Mouse only — a touch long press is the other
        // trigger, and a drag is neither.
        .pointerInput(onLongPress) {
            if (onLongPress == null) return@pointerInput
            awaitPointerEventScope {
                while (true) {
                    val event = awaitPointerEvent(PointerEventPass.Main)
                    val change = event.changes.firstOrNull() ?: continue
                    if (!isFileMenuSecondaryClick(event.type, change.type, event.buttons.isSecondaryPressed)) continue
                    event.changes.forEach { it.consume() }
                    onLongPress((origin.x + change.position.x).toInt(), (origin.y + change.position.y).toInt())
                }
            }
        }
        .semantics {
            this.role = Role.Button
            this.onClick {
                onClick()
                true
            }
            if (onLongPress != null) {
                this.onLongClick {
                    onLongPress(origin.x.toInt(), origin.y.toInt())
                    true
                }
            }
        }
}

// ------------------------------------------------------------------ glyphs --

/** The tree's chevron (web `ChevronIcon`): `polyline 9 18 15 12 9 6`, a 2px round stroke, turned 90px when open. */
private val ChevronGlyph by lazy {
    webIcon(spec("FilesChevron", stroke = 2f, cap = StrokeCap.Round, join = StrokeJoin.Round, shapes = arrayOf(shape("M9 18 15 12 9 6"))))
}

/** The file glyph (web `FileIcon`): a 1.6px stroke, colored by the file's extension. */
private val FileGlyph by lazy {
    webIcon(
        spec(
            "FilesFile",
            stroke = 1.6f,
            cap = StrokeCap.Round,
            join = StrokeJoin.Round,
            shapes = arrayOf(shape("M14 2H7a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"), shape("M14 2v6h6")),
        ),
    )
}

/** Web `FileIcon`'s `EXTENSION_COLORS`; a file whose extension is not here takes the hint color. */
private val ExtensionColors = mapOf(
    "ts" to Color(0xFF3178C6), "tsx" to Color(0xFF3178C6),
    "js" to Color(0xFFF7DF1E), "jsx" to Color(0xFFF7DF1E),
    "json" to Color(0xFFF59E0B),
    "md" to Color(0xFF64748B), "mdx" to Color(0xFF64748B),
    "css" to Color(0xFF2563EB), "scss" to Color(0xFFDB2777),
    "html" to Color(0xFFF97316), "rs" to Color(0xFFF97316),
    "yml" to Color(0xFFEF4444), "yaml" to Color(0xFFEF4444),
    "sh" to Color(0xFF10B981), "bash" to Color(0xFF10B981),
    "py" to Color(0xFF3776AB),
    "go" to Color(0xFF0EA5E9),
)

/** Web `getFileExtension`: `.gitignore` is `gitignore`, `a.b.ts` is `ts`, `Makefile` is nothing. */
internal fun fileExtensionColor(fileName: String, hint: Color): Color {
    val trimmed = fileName.trim()
    val extension = if (trimmed.startsWith('.') && trimmed.indexOf('.', 1) == -1) {
        trimmed.drop(1).lowercase()
    } else {
        val parts = trimmed.split('.')
        if (parts.size <= 1) "" else parts.last().lowercase()
    }
    return ExtensionColors[extension] ?: hint
}

@Composable
private fun FileIcon(name: String, modifier: Modifier = Modifier) {
    // Named: an icon that says nothing has no node of its own, and a test measures it.
    Icon(
        FileGlyph,
        contentDescription = null,
        tint = fileExtensionColor(name, MaterialTheme.hapiTokens.hint),
        modifier = modifier.size(22.dp).testTag("files-glyph"),
    )
}

// -------------------------------------------------------------- search bar --

/**
 * The search strip (web `mx-auto flex w-full max-w-content items-center gap-2 border-b p-3`): the
 * box with the search glyph, the clear button while there is a query and — on the 目录 tab or with
 * a query — the sort button set into its end; then the refresh button. 12 at the sides and above,
 * 12 and a hairline under, 8 between the two.
 */
@Composable
private fun SearchBar(
    query: String,
    onQueryChange: (String) -> Unit,
    sort: DirectorySort,
    onSortChange: (DirectorySort) -> Unit,
    showSort: Boolean,
    onRefresh: () -> Unit,
) {
    val tokens = MaterialTheme.hapiTokens
    val clearLabel = stringResource(R.string.files_search_clear)
    val refreshLabel = stringResource(R.string.files_refresh_view)
    Row(
        modifier = Modifier
            .testTag("files-search-bar")
            .fillMaxWidth()
            .drawBehind {
                // The hairline has a pixel of its own under the padding, as a CSS border does.
                val y = size.height - 1.dp.toPx()
                drawLine(tokens.border, Offset(0f, y), Offset(size.width, y), strokeWidth = 1.dp.toPx())
            }
            .padding(start = 12.dp, end = 12.dp, top = 12.dp, bottom = 13.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Box(Modifier.weight(1f).height(36.dp)) {
            SearchBox(query, onQueryChange, Modifier.fillMaxSize())
            if (query.isNotEmpty()) {
                // `absolute inset-y-0 right-10 flex items-center rounded p-0.5`: its end 40 short of the box's.
                Box(Modifier.align(Alignment.CenterEnd).fillMaxHeight().padding(end = 40.dp)) {
                    Box(
                        Modifier
                            .testTag("files-search-clear")
                            .fillMaxHeight()
                            .width(18.dp)
                            .clip(RoundedCornerShape(4.dp))
                            .pressable { onQueryChange("") }
                            .semantics { contentDescription = clearLabel },
                        contentAlignment = Alignment.Center,
                    ) {
                        Icon(HapiIcons.Close, contentDescription = null, tint = tokens.hint, modifier = Modifier.size(14.dp))
                    }
                }
            }
            if (showSort) {
                Box(Modifier.align(Alignment.CenterEnd).fillMaxHeight()) { SortButton(sort, onSortChange) }
            }
        }
        // `Button variant="outline" h-9 w-9`: 36 square, a hairline, 6px corners, the 18px glyph in the foreground.
        Box(
            Modifier
                .testTag("files-refresh")
                .size(36.dp)
                .clip(RoundedCornerShape(6.dp))
                .border(1.dp, tokens.border, RoundedCornerShape(6.dp))
                .pressable(role = Role.Button, onClick = onRefresh)
                .semantics { contentDescription = refreshLabel },
            contentAlignment = Alignment.Center,
        ) {
            Icon(HapiIcons.Refresh, contentDescription = null, tint = tokens.fg, modifier = Modifier.size(18.dp))
        }
    }
}

/**
 * The box itself (`h-9 w-full rounded-md border bg py-2 pl-9 pr-20 text-sm`): 36 tall, 6px corners,
 * a hairline that becomes the link color with a pixel ring of it outside once focused; the 16px
 * search glyph 12 in; the text 36 from the start and kept 80 from the end, where the clear button
 * and the sort button stand.
 *
 * The box keeps its own text and caret, and is handed back exactly what it reported, the same
 * frame: `query` is the ViewModel's copy, which comes back through a StateFlow some frames later,
 * and given to the field as its value it is still the text before the last keystroke in between
 * (the home screen's search field dropped letters that way).
 */
@Composable
private fun SearchBox(query: String, onQueryChange: (String) -> Unit, modifier: Modifier = Modifier) {
    val tokens = MaterialTheme.hapiTokens
    val keyboard = LocalSoftwareKeyboardController.current
    val hint = stringResource(R.string.files_search_placeholder)
    var focused by remember { mutableStateOf(false) }
    var field by remember { mutableStateOf(TextFieldValue(query, TextRange(query.length))) }
    val pending = remember { ArrayDeque<String>() }
    LaunchedEffect(query) {
        val index = pending.indexOf(query)
        if (index >= 0) {
            repeat(index + 1) { pending.removeFirst() }
            return@LaunchedEffect
        }
        pending.clear()
        if (query != field.text) field = TextFieldValue(query, TextRange(query.length))
    }
    val shape = RoundedCornerShape(6.dp)

    BasicTextField(
        value = field,
        onValueChange = { next ->
            val changed = next.text != field.text
            field = next
            if (changed) {
                pending.addLast(next.text)
                onQueryChange(next.text)
            }
        },
        singleLine = true,
        textStyle = MaterialTheme.typography.bodyMedium.copy(color = tokens.fg),
        cursorBrush = SolidColor(tokens.fg),
        keyboardOptions = KeyboardOptions(imeAction = ImeAction.Search, autoCorrect = false),
        keyboardActions = KeyboardActions(onSearch = { keyboard?.hide() }),
        modifier = modifier
            .onFocusChanged { focused = it.isFocused }
            .semantics { contentDescription = hint }
            .testTag("files-search-input"),
        decorationBox = { input ->
            Box(
                Modifier
                    .fillMaxSize()
                    .drawBehind {
                        // `focus:ring-1 focus:ring-[var(--app-link)]`: a pixel of the link color outside the hairline.
                        if (focused) {
                            val ring = 1.dp.toPx()
                            drawRoundRect(
                                color = tokens.link,
                                topLeft = Offset(-ring, -ring),
                                size = Size(this.size.width + 2 * ring, this.size.height + 2 * ring),
                                cornerRadius = CornerRadius(7.dp.toPx()),
                                style = Stroke(ring),
                            )
                        }
                    }
                    .border(1.dp, if (focused) tokens.link else tokens.border, shape)
                    .background(tokens.bg, shape),
            ) {
                Icon(
                    HapiIcons.Search,
                    contentDescription = null,
                    tint = tokens.hint,
                    modifier = Modifier.align(Alignment.CenterStart).padding(start = 12.dp).size(16.dp),
                )
                Box(
                    Modifier.fillMaxSize().padding(start = 36.dp, end = 80.dp, top = 8.dp, bottom = 8.dp),
                    contentAlignment = Alignment.CenterStart,
                ) {
                    if (field.text.isEmpty()) {
                        Text(hint, style = MaterialTheme.typography.bodyMedium, color = tokens.hint, maxLines = 1, overflow = TextOverflow.Ellipsis)
                    }
                    input()
                }
            }
        },
    )
}

/**
 * The sort button set into the search box's end (`flex w-10 shrink-0 self-stretch … rounded-r-md
 * rounded-l-sm`): 40 wide and as tall as the box, the 18px sort glyph in the hint color. Its menu
 * is the web `DirectorySortMenu`'s own popover, not a view menu: 192 wide, 8 inside, rows 32 tall.
 */
@Composable
private fun SortButton(sort: DirectorySort, onChange: (DirectorySort) -> Unit) {
    val tokens = MaterialTheme.hapiTokens
    val label = stringResource(R.string.files_sort)
    var expanded by remember { mutableStateOf(false) }
    Box {
        Box(
            Modifier
                .testTag("files-sort")
                .size(40.dp, 36.dp)
                .clip(RoundedCornerShape(topStart = 2.dp, bottomStart = 2.dp, topEnd = 6.dp, bottomEnd = 6.dp))
                .pressable { expanded = true }
                .semantics { contentDescription = label },
            contentAlignment = Alignment.Center,
        ) {
            Icon(SortGlyph, contentDescription = null, tint = tokens.hint, modifier = Modifier.size(18.dp))
        }
        // P7c: a centred choice dialog — the same rows as the popup that hung
        // off the button's corner, where the app's other choices are made.
        if (expanded) {
            HapiChoiceDialog(onDismissRequest = { expanded = false }, tag = "files-sort-menu") {
                SortPopoverRows(sort) {
                    expanded = false
                    onChange(it)
                }
            }
        }
    }
}

/**
 * The sort menu's rows — a heading, three fields, a line, two directions —
 * inside the dialog that now hosts them (P7c; it was a `z-50 w-48` popover
 * box of its own). The rows keep their wording and their 32dp height.
 */
@Composable
private fun SortPopoverRows(sort: DirectorySort, onChange: (DirectorySort) -> Unit) {
    val tokens = MaterialTheme.hapiTokens
    Column(Modifier.fillMaxWidth().padding(8.dp)) {
        // `px-2 pb-1 text-xs font-semibold text-[var(--app-hint)]`
        Text(
            text = stringResource(R.string.files_sort_by),
            style = MaterialTheme.typography.bodySmall.copy(fontWeight = FontWeight.SemiBold),
            color = tokens.hint,
            modifier = Modifier.padding(start = 8.dp, end = 8.dp, bottom = 4.dp),
        )
        for (field in DirectorySortField.entries) {
            SortRow(stringResource(sortFieldLabelRes(field)), checked = sort.field == field) { onChange(sort.copy(field = field)) }
        }
        // `my-1 border-t border-[var(--app-divider)]`
        Box(Modifier.fillMaxWidth().padding(vertical = 4.dp).height(1.dp).background(tokens.divider))
        for (direction in DirectorySortDirection.entries) {
            SortRow(stringResource(sortDirectionLabelRes(sort.field, direction)), checked = sort.direction == direction) { onChange(sort.copy(direction = direction)) }
        }
    }
}

/** `flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-sm`: 32 tall, a 16px check slot, the label. */
@Composable
private fun SortRow(label: String, checked: Boolean, onClick: () -> Unit) {
    Row(
        modifier = Modifier
            .testTag("files-sort-row")
            .fillMaxWidth()
            .height(32.dp)
            .clip(RoundedCornerShape(4.dp))
            .pressable(role = Role.Button, onClick = onClick)
            .padding(horizontal = 8.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Box(Modifier.size(16.dp), contentAlignment = Alignment.Center) {
            if (checked) Icon(HapiIcons.Check, contentDescription = null, tint = MaterialTheme.hapiTokens.fg, modifier = Modifier.size(14.dp))
        }
        Text(label, style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.hapiTokens.fg)
    }
}

private fun sortFieldLabelRes(field: DirectorySortField): Int = when (field) {
    DirectorySortField.NAME -> R.string.files_sort_name
    DirectorySortField.MODIFIED -> R.string.files_sort_modified
    DirectorySortField.SIZE -> R.string.files_sort_size
}

private fun sortDirectionLabelRes(field: DirectorySortField, direction: DirectorySortDirection): Int =
    when (field) {
        DirectorySortField.NAME ->
            if (direction == DirectorySortDirection.ASC) R.string.files_sort_name_asc else R.string.files_sort_name_desc
        DirectorySortField.MODIFIED ->
            if (direction == DirectorySortDirection.ASC) R.string.files_sort_oldest else R.string.files_sort_newest
        DirectorySortField.SIZE ->
            if (direction == DirectorySortDirection.ASC) R.string.files_sort_smallest else R.string.files_sort_largest
    }

// -------------------------------------------------------------------- tabs --

/**
 * The two tabs (`grid grid-cols-2` under a hairline): each 44 tall — 12, a 14/20 semibold line,
 * 12 — in the foreground when open and in the hint color when not, with a 40 × 2 rounded bar in
 * the link color on the bottom edge of the open one.
 *
 * The row is the web's `role="tablist"`: a [selectableGroup] of one collection, two cells wide, so
 * a screen reader reads a tab as "selected, 1 of 2" and the arrow keys walk the pair instead of
 * tabbing out to whatever is beside the page. The selection lives on the tab itself (`aria-selected`
 * on the web's `role="tab"` button); the underline is decoration and says nothing — a second
 * `selected` on it would be the same fact twice, and the reading jumps from one to the other.
 */
@Composable
private fun Tabs(tab: FilesTab, onSelect: (FilesTab) -> Unit) {
    val tokens = MaterialTheme.hapiTokens
    val changesLabel = stringResource(R.string.files_tab_changes)
    val directoriesLabel = stringResource(R.string.files_tab_browse)
    Row(
        modifier = Modifier
            .testTag("files-tabs")
            .fillMaxWidth()
            .height(45.dp)
            .selectableGroup()
            .semantics {
                // One row of the two tabs, in reading order: what a cell is read against.
                collectionInfo = CollectionInfo(rowCount = 1, columnCount = 2)
            }
            .drawBehind {
                val y = size.height - 1.dp.toPx()
                drawLine(tokens.divider, Offset(0f, y), Offset(size.width, y), strokeWidth = 1.dp.toPx())
            }
            .padding(bottom = 1.dp),
    ) {
        for ((which, label) in listOf(FilesTab.CHANGES to changesLabel, FilesTab.DIRECTORIES to directoriesLabel)) {
            val open = tab == which
            Box(
                Modifier
                    .weight(1f)
                    .fillMaxHeight()
                    .testTag("files-tab-" + which.storageKey)
                    .pressable(role = Role.Tab) { onSelect(which) }
                    .semantics { selected = open },
                contentAlignment = Alignment.Center,
            ) {
                Text(
                    text = label,
                    style = MaterialTheme.typography.bodyMedium.copy(fontWeight = FontWeight.SemiBold),
                    color = if (open) tokens.fg else tokens.hint,
                )
                // `absolute bottom-0 left-1/2 h-0.5 w-10 -translate-x-1/2 rounded-full`: on the hairline.
                // Decoration only — no `selected` here, the tab itself carries it.
                Box(
                    Modifier
                        .testTag("files-tab-indicator")
                        .align(Alignment.BottomCenter)
                        .size(40.dp, 2.dp)
                        .clip(CircleShape)
                        .background(if (open) tokens.link else Color.Transparent),
                )
            }
        }
    }
}

// ----------------------------------------------------------------- changes --

/**
 * The 变更 tab: the branch line once git has answered, then — in the scrolled part — the error
 * line when there is one, the staged section, the unstaged section; the skeleton while git is
 * being read the first time, a sentence when it cannot be had or when nothing changed.
 */
@Composable
private fun ChangesList(
    state: ChangesUiState,
    menuActions: FileMenuActions,
    listState: LazyListState,
    onOpenFile: (path: String, staged: Boolean?) -> Unit,
) {
    val status = state.status
    val tokens = MaterialTheme.hapiTokens
    Column(Modifier.fillMaxSize()) {
        if (!state.loading && status != null) BranchBar(status)
        LazyColumn(state = listState, modifier = Modifier.fillMaxSize().testTag("files-changes")) {
            // Web: the amber line is the first thing in the scrolled part whenever git said something,
            // over the sections as over the sentence that says git cannot be had.
            state.error?.let { item(key = "error") { ErrorLine(it) } }
            when {
                state.loading && status == null -> item(key = "skeleton") { ListSkeleton(stringResource(R.string.files_loading_git)) }
                status == null -> item(key = "unavailable") { Notice(stringResource(R.string.files_git_unavailable)) }
                else -> {
                    val staged = status.stagedFiles
                    val unstaged = status.unstagedFiles
                    if (staged.isEmpty() && unstaged.isEmpty()) {
                        item(key = "none") { Notice(stringResource(R.string.files_no_changes)) }
                    }
                    if (staged.isNotEmpty()) {
                        item(key = "staged-header") { SectionHeader(stringResource(R.string.files_staged_header, staged.size), tokens.gitStagedColor, "files-section-staged") }
                        items(staged.size, key = { "staged-$it" }) { index ->
                            GitFileRow(staged[index], divider = index < staged.lastIndex || unstaged.isNotEmpty(), menuActions) { onOpenFile(it, true) }
                        }
                    }
                    if (unstaged.isNotEmpty()) {
                        item(key = "unstaged-header") { SectionHeader(stringResource(R.string.files_unstaged_header, unstaged.size), tokens.gitUnstagedColor, "files-section-unstaged") }
                        items(unstaged.size, key = { "unstaged-$it" }) { index ->
                            GitFileRow(unstaged[index], divider = index < unstaged.lastIndex, menuActions) { onOpenFile(it, false) }
                        }
                    }
                }
            }
        }
    }
}

/** `px-3 py-2 border-b`: the 16px branch glyph, the branch's name 14/20 semibold, the counts 12/16 in the hint color. */
@Composable
private fun BranchBar(status: GitStatusFiles) {
    val tokens = MaterialTheme.hapiTokens
    Column(
        Modifier
            .testTag("files-branch")
            .fillMaxWidth()
            .drawBehind {
                val y = size.height - 1.dp.toPx()
                drawLine(tokens.divider, Offset(0f, y), Offset(size.width, y), strokeWidth = 1.dp.toPx())
            }
            .padding(start = 12.dp, end = 12.dp, top = 8.dp, bottom = 9.dp),
    ) {
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            Icon(GitBranchGlyph, contentDescription = null, tint = tokens.hint, modifier = Modifier.size(16.dp))
            Text(
                text = status.branch ?: stringResource(R.string.files_detached_head),
                style = MaterialTheme.typography.bodyMedium.copy(fontWeight = FontWeight.SemiBold),
                color = tokens.fg,
            )
        }
        Text(
            text = stringResource(R.string.files_staged_unstaged, status.totalStaged, status.totalUnstaged),
            style = MaterialTheme.typography.bodySmall,
            color = tokens.hint,
        )
    }
}

/** A section's name (`px-3 py-2 text-xs font-semibold border-b`): 12/16 semibold in the section's color, 33 tall with its hairline. */
@Composable
private fun SectionHeader(text: String, color: Color, tag: String) {
    val divider = MaterialTheme.hapiTokens.divider
    Box(
        Modifier
            .testTag(tag)
            .fillMaxWidth()
            .drawBehind {
                val y = size.height - 1.dp.toPx()
                drawLine(divider, Offset(0f, y), Offset(size.width, y), strokeWidth = 1.dp.toPx())
            }
            .padding(start = 12.dp, end = 12.dp, top = 8.dp, bottom = 9.dp),
    ) {
        Text(text = text, style = MaterialTheme.typography.bodySmall.copy(fontWeight = FontWeight.SemiBold), color = color)
    }
}

/**
 * One changed file (`flex w-full items-center gap-3 px-3 py-2`): 57 tall with its hairline — the
 * 22px file glyph, the name over its folder, then the lines added and removed in a monospace face
 * and the status letter in its colored box, ending 12 inside.
 */
@Composable
private fun GitFileRow(file: GitFileStatus, divider: Boolean, menuActions: FileMenuActions, onClick: (String) -> Unit) {
    val tokens = MaterialTheme.hapiTokens
    val projectRoot = stringResource(R.string.files_project_root)
    Row(
        modifier = Modifier
            .testTag("files-change-row")
            .fillMaxWidth()
            .height(57.dp)
            .rowPress({ onClick(file.fullPath) }) { x, y -> menuActions.onOpenMenu(file.fullPath, x, y) }
            .drawBehind {
                if (divider) {
                    val y = size.height - 1.dp.toPx()
                    drawLine(tokens.divider, Offset(0f, y), Offset(size.width, y), strokeWidth = 1.dp.toPx())
                }
            }
            .padding(start = 12.dp, end = 12.dp, top = 8.dp, bottom = 9.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        FileIcon(file.fileName)
        Column(Modifier.weight(1f)) {
            Text(
                text = file.fileName,
                style = MaterialTheme.typography.bodyLarge.copy(fontWeight = FontWeight.Medium),
                color = tokens.fg,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
            // Web `getProjectRootLabel`: the folder the file is in, or "project root" at the top.
            Text(
                text = file.filePath.ifBlank { projectRoot },
                style = MaterialTheme.typography.bodySmall,
                color = tokens.hint,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
        }
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            LineChanges(file.linesAdded, file.linesRemoved)
            StatusBadge(file.status)
        }
    }
}

/** `flex items-center gap-1 text-[11px] font-mono`: `+n` and `−n`; nothing when both are zero. */
@Composable
private fun LineChanges(added: Int, removed: Int) {
    if (added == 0 && removed == 0) return
    val tokens = MaterialTheme.hapiTokens
    val style = HapiTypography.wholeLines(
        TextStyle(fontFamily = HapiTypography.monoFamily, fontSize = 11.sp, lineHeight = 16.5.sp),
    )
    Row(horizontalArrangement = Arrangement.spacedBy(4.dp)) {
        if (added > 0) Text(text = "+$added", style = style, color = tokens.diffAddedText)
        if (removed > 0) Text(text = "-$removed", style = style, color = tokens.diffRemovedText)
    }
}

/**
 * The status letter (`rounded border px-1.5 py-0.5 text-[10px] font-semibold`): 10/15 semibold in
 * a 1px box of the status's color, 4px corners — 21 tall.
 */
@Composable
private fun StatusBadge(status: GitFileChange) {
    val color = statusColor(status, MaterialTheme.hapiTokens)
    Text(
        text = statusLetter(status),
        style = HapiTypography.wholeLines(TextStyle(fontSize = 10.sp, lineHeight = 15.sp, fontWeight = FontWeight.SemiBold)),
        color = color,
        modifier = Modifier
            .testTag("files-status")
            // The hairline has a pixel of its own outside the padding, as a CSS border does: 2 + 15 + 2 and the pixel.
            .padding(1.dp)
            .border(1.dp, color, RoundedCornerShape(4.dp))
            .padding(horizontal = 6.dp, vertical = 2.dp),
    )
}

/** `p-6 text-sm text-[var(--app-hint)]`: a sentence on its own, 24 around it. */
@Composable
private fun Notice(text: String) {
    Box(Modifier.testTag("files-notice").fillMaxWidth().padding(24.dp)) {
        Text(text = text, style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.hapiTokens.hint)
    }
}

/**
 * The line git's refusals are written in (`border-b bg-amber-500/10 px-3 py-2
 * text-xs text-[var(--app-hint)]`), folded: web `ExpandableErrorMessage` in the
 * changes list (`files.tsx` above the sections) keeps the message to one
 * truncated line — whitespace collapsed, 160 graphemes, an ellipsis — and shows
 * it whole on a tap, folding it back on the next. A message short enough to fit
 * is left alone and takes no tap, as the web's plain branch does.
 */
@Composable
private fun ErrorLine(message: String) {
    val tokens = MaterialTheme.hapiTokens
    // A new message folds again: the expansion belongs to what was shown.
    val preview = remember(message) { fileErrorPreview(message) }
    var expanded by remember(message) { mutableStateOf(false) }
    val toggle = stringResource(if (expanded) R.string.files_changes_collapse_error else R.string.files_changes_expand_error)
    Box(
        Modifier
            .testTag("files-error-line")
            .fillMaxWidth()
            .drawBehind {
                val y = size.height - 1.dp.toPx()
                drawLine(tokens.divider, Offset(0f, y), Offset(size.width, y), strokeWidth = 1.dp.toPx())
            }
            .background(HapiPalette.amber500.copy(alpha = 0.10f))
            .padding(start = 12.dp, end = 12.dp, top = 8.dp, bottom = 9.dp),
    ) {
        Text(
            text = if (expanded || preview == null) message else preview,
            style = MaterialTheme.typography.bodySmall,
            color = tokens.hint,
            maxLines = if (!expanded && preview != null) 1 else Int.MAX_VALUE,
            overflow = TextOverflow.Ellipsis,
            modifier = Modifier
                .fillMaxWidth()
                .then(
                    if (preview != null) {
                        Modifier.clickable(onClickLabel = toggle, role = Role.Button) { expanded = !expanded }
                    } else {
                        Modifier
                    },
                ),
        )
    }
}

// --------------------------------------------------------------- skeletons --

private val SkeletonTitleWidths = floatArrayOf(1f / 3, 1f / 2, 2f / 3, 2f / 5, 3f / 5)
private val SkeletonSubtitleWidths = floatArrayOf(1f / 2, 2f / 3, 3f / 4, 1f / 3)

/** `animate-pulse`: the opacity goes to half and back, a second each way, for as long as it is shown. */
@Composable
private fun pulseAlpha(): Float {
    val transition = rememberInfiniteTransition(label = "files-pulse")
    val alpha by transition.animateFloat(
        initialValue = 1f,
        targetValue = 0.5f,
        animationSpec = infiniteRepeatable(tween(durationMillis = 1000, easing = LinearEasing), RepeatMode.Reverse),
        label = "alpha",
    )
    return alpha
}

/**
 * The list's skeleton (`p-3 animate-pulse space-y-3`): six rows 28 tall, 12 apart — a 24px square and two bars.
 *
 * Web `FileListSkeleton` sits in `role="status" aria-live="polite"` with its label in an `sr-only` span: the
 * skeleton is all a screen reader would otherwise find, so it says what is being read (git status, the
 * directory, the search) and announces itself politely when it appears.
 */
@Composable
private fun ListSkeleton(label: String) {
    val subtle = MaterialTheme.hapiTokens.subtleBg
    val round = RoundedCornerShape(4.dp)
    Column(
        Modifier
            .fillMaxWidth()
            .testTag("files-skeleton")
            .semantics { contentDescription = label; liveRegion = LiveRegionMode.Polite }
            .padding(12.dp)
            .alpha(pulseAlpha()),
        verticalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        repeat(6) { index ->
            Row(Modifier.testTag("files-skeleton-row").fillMaxWidth().height(28.dp), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                Box(Modifier.testTag("files-skeleton-square").size(24.dp).clip(round).background(subtle))
                Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    Box(Modifier.fillMaxWidth(SkeletonTitleWidths[index % SkeletonTitleWidths.size]).height(12.dp).clip(round).background(subtle))
                    Box(Modifier.fillMaxWidth(SkeletonSubtitleWidths[index % SkeletonSubtitleWidths.size]).height(8.dp).clip(round).background(subtle))
                }
            }
        }
    }
}

// ---------------------------------------------------------------- the tree --

/**
 * The 目录 tab (web `DirectoryTree`): a hairline, then the flattened tree — a folder row, what is
 * under it while it is open, the files of each open folder after its folders. Nothing divides the
 * rows; each level is 14 further in.
 */
@Composable
private fun DirectoryTree(
    state: BrowseUiState,
    downloads: DownloadsUiState,
    menuActions: FileMenuActions,
    listState: LazyListState,
    onToggle: (String) -> Unit,
    onOpenFile: (path: String) -> Unit,
    onDownload: (path: String, fileName: String) -> Unit,
) {
    val tokens = MaterialTheme.hapiTokens
    Column(Modifier.fillMaxSize()) {
        // `border-t border-[var(--app-divider)]`
        Box(Modifier.fillMaxWidth().height(1.dp).background(tokens.divider))
        LazyColumn(state = listState, modifier = Modifier.fillMaxSize().testTag("files-tree")) {
            items(count = state.rows.size, key = { index -> rowKey(state.rows[index]) }) { index ->
                when (val row = state.rows[index]) {
                    is BrowseRow.Dir -> DirectoryRow(row, onToggle)
                    is BrowseRow.File -> TreeFileRow(row, downloads, menuActions, onOpenFile, onDownload)
                    is BrowseRow.Loading -> DirectorySkeleton(row.depth, stringResource(R.string.files_loading_directory))
                    is BrowseRow.Error -> DirectoryErrorRow(row.depth, row.message)
                    is BrowseRow.Empty -> DirectoryEmptyRow(row.depth)
                }
            }
        }
    }
}

private fun rowKey(row: BrowseRow): String = when (row) {
    is BrowseRow.Dir -> "dir:${row.path}"
    is BrowseRow.File -> "file:${row.path}"
    is BrowseRow.Loading -> "loading:${row.parentPath}"
    is BrowseRow.Error -> "error:${row.parentPath}"
    is BrowseRow.Empty -> "empty:${row.parentPath}"
}

/** `paddingLeft: 12 + depth * 14`. */
private fun indent(depth: Int) = (12 + depth * 14).dp

/** A folder (`flex w-full items-center gap-3 px-3 py-2`): 40 tall — the 16px chevron turned when open, the 22px folder in the link color, the name. */
@Composable
private fun DirectoryRow(row: BrowseRow.Dir, onToggle: (String) -> Unit) {
    val tokens = MaterialTheme.hapiTokens
    val turn by animateFloatAsState(if (row.expanded) 90f else 0f, tween(durationMillis = 200), label = "turn")
    val state = stringResource(if (row.expanded) R.string.files_collapse else R.string.files_expand)
    Row(
        modifier = Modifier
            .testTag("files-dir-row")
            .fillMaxWidth()
            .height(40.dp)
            .pressable(role = Role.Button) { onToggle(row.path) }
            .padding(start = indent(row.depth), end = 12.dp, top = 8.dp, bottom = 8.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        // `transition-transform duration-200` + `rotate-90` when open. The glyph turns inside a 16px box of its own.
        Box(Modifier.size(16.dp).testTag("files-chevron")) {
            Icon(ChevronGlyph, contentDescription = state, tint = tokens.hint, modifier = Modifier.size(16.dp).graphicsLayer { rotationZ = turn })
        }
        Icon(
            FolderGlyph,
            contentDescription = null,
            tint = tokens.link,
            modifier = Modifier.size(22.dp).testTag("files-folder-glyph"),
        )
        Text(
            text = row.name,
            style = MaterialTheme.typography.bodyLarge.copy(fontWeight = FontWeight.Medium),
            color = tokens.fg,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
            modifier = Modifier.weight(1f),
        )
    }
}

/**
 * A file in the tree (`DirectoryFileRow`): the room a chevron takes, the 22px file glyph, the
 * name over its size and time where it has them, and the 36px round download button ending 12
 * inside. 56 tall with the second line, 40 without.
 */
@Composable
private fun TreeFileRow(
    row: BrowseRow.File,
    downloads: DownloadsUiState,
    menuActions: FileMenuActions,
    onOpenFile: (path: String) -> Unit,
    onDownload: (path: String, fileName: String) -> Unit,
) {
    val tokens = MaterialTheme.hapiTokens
    val metadata = formatFileMetadata(row.size, row.modified)
    val downloading = downloads.inFlightPath == row.path
    // One download at a time (web `downloadingPath` single-flight); while one is on its way the others wait at half.
    val busy = downloads.inFlightPath != null || downloads.ready != null
    val downloadLabel = stringResource(R.string.files_download_named, row.name)
    val pulse = if (downloading) pulseAlpha() else 1f
    Row(
        modifier = Modifier
            .testTag("files-file-row")
            .fillMaxWidth()
            .rowPress({ onOpenFile(row.path) }) { x, y -> menuActions.onOpenMenu(row.path, x, y) }
            .padding(start = indent(row.depth), end = 12.dp, top = 8.dp, bottom = 8.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        Spacer(Modifier.size(16.dp))
        FileIcon(row.name)
        Column(Modifier.weight(1f)) {
            Text(
                text = row.name,
                style = MaterialTheme.typography.bodyLarge.copy(fontWeight = FontWeight.Medium),
                color = tokens.fg,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
            if (metadata != null) {
                Text(text = metadata, style = MaterialTheme.typography.bodySmall, color = tokens.hint, maxLines = 1, overflow = TextOverflow.Ellipsis)
            }
        }
        // `flex h-9 w-9 … rounded-full text-[var(--app-hint)]`, the glyph pulsing while it downloads.
        Box(
            Modifier
                .testTag("files-download")
                .size(36.dp)
                .clip(CircleShape)
                .alpha(if (busy && !downloading) 0.5f else 1f)
                .pressable(enabled = !busy) { onDownload(row.path, row.name) }
                .semantics {
                    contentDescription = downloadLabel
                    if (busy) disabled()
                },
            contentAlignment = Alignment.Center,
        ) {
            Icon(DownloadGlyph, contentDescription = null, tint = tokens.hint, modifier = Modifier.size(16.dp).alpha(pulse))
        }
    }
}

/**
 * A folder just opened, its listing on its way (`DirectorySkeleton`): four rows 36 tall at the children's indent.
 * It says what it is reading (`aria-live="polite"` with a label, as the list skeleton does): a screen reader
 * would otherwise find four bare boxes under a folder.
 */
@Composable
private fun DirectorySkeleton(depth: Int, label: String) {
    val subtle = MaterialTheme.hapiTokens.subtleBg
    val round = RoundedCornerShape(4.dp)
    Column(
        Modifier
            .fillMaxWidth()
            .testTag("files-tree-skeleton")
            .semantics { contentDescription = label; liveRegion = LiveRegionMode.Polite }
            .alpha(pulseAlpha()),
    ) {
        repeat(4) {
            Row(
                Modifier.testTag("files-tree-skeleton-row").fillMaxWidth().padding(start = indent(depth), end = 12.dp, top = 8.dp, bottom = 8.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                Box(Modifier.testTag("files-tree-skeleton-square").size(20.dp).clip(round).background(subtle))
                Box(Modifier.size(160.dp, 12.dp).clip(round).background(subtle))
            }
        }
    }
}

/** `px-3 py-2 text-xs text-[var(--app-hint)] bg-amber-500/10`: why a folder could not be listed. */
@Composable
private fun DirectoryErrorRow(depth: Int, message: String) {
    Box(
        Modifier
            .testTag("files-tree-error")
            .fillMaxWidth()
            .background(HapiPalette.amber500.copy(alpha = 0.10f))
            .padding(start = indent(depth), end = 12.dp, top = 8.dp, bottom = 8.dp),
    ) {
        Text(text = message, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.hapiTokens.hint)
    }
}

/** An open folder with nothing in it: one sentence at the children's indent. */
@Composable
private fun DirectoryEmptyRow(depth: Int) {
    Box(Modifier.testTag("files-tree-empty").fillMaxWidth().padding(start = indent(depth), end = 12.dp, top = 8.dp, bottom = 8.dp)) {
        Text(text = stringResource(R.string.files_directory_empty), style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.hapiTokens.hint)
    }
}

// ---------------------------------------------------------- search results --

/**
 * What the search found (`border-t`, then the rows): the skeleton while it runs, a sentence when
 * it failed or found nothing, else a row per file — its path from the session's folder, its size
 * and time where it has them — each with a hairline under it but the last.
 */
@Composable
private fun SearchResults(
    state: SearchUiState,
    menuActions: FileMenuActions,
    listState: LazyListState,
    onOpenFile: (path: String) -> Unit,
) {
    val tokens = MaterialTheme.hapiTokens
    LazyColumn(state = listState, modifier = Modifier.fillMaxSize().testTag("files-search-results")) {
        when {
            state.loading -> item(key = "skeleton") { ListSkeleton(stringResource(R.string.files_loading_directory)) }
            state.error != null -> item(key = "error") { Notice(state.error) }
            state.results.isEmpty() -> item(key = "empty") {
                Notice(stringResource(if (state.pathSearch) R.string.files_search_no_match_path else R.string.files_search_no_match))
            }
            else -> {
                item(key = "rule") { Box(Modifier.fillMaxWidth().height(1.dp).background(tokens.divider)) }
                items(count = state.results.size, key = { index -> state.results[index].fullPath }) { index ->
                    SearchResultRow(state.results[index], divider = index < state.results.lastIndex, menuActions, onOpenFile)
                }
            }
        }
    }
}

/** One found file (`SearchResultRow`): 57 tall with its second line, 41 without, a hairline under all but the last. */
@Composable
private fun SearchResultRow(item: FileSearchItem, divider: Boolean, menuActions: FileMenuActions, onOpenFile: (String) -> Unit) {
    val tokens = MaterialTheme.hapiTokens
    val metadata = formatFileMetadata(item.size, item.modified)
    val folder = item.fileType == "folder"
    Row(
        modifier = Modifier
            .testTag("files-search-row")
            .fillMaxWidth()
            // The hairline is inside the row, as a CSS border is: 40 or 56 without one.
            .height((if (metadata != null) 56.dp else 40.dp) + if (divider) 1.dp else 0.dp)
            .rowPress({ onOpenFile(item.fullPath) }) { x, y -> menuActions.onOpenMenu(item.fullPath, x, y) }
            .drawBehind {
                if (divider) {
                    val y = size.height - 1.dp.toPx()
                    drawLine(tokens.divider, Offset(0f, y), Offset(size.width, y), strokeWidth = 1.dp.toPx())
                }
            }
            .padding(start = 12.dp, end = 12.dp, top = 8.dp, bottom = 9.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        if (folder) {
            Icon(
                FolderGlyph,
                contentDescription = null,
                tint = tokens.link,
                modifier = Modifier.size(22.dp).testTag("files-folder-glyph"),
            )
        } else {
            FileIcon(item.fileName)
        }
        Column(Modifier.weight(1f)) {
            Text(
                text = item.fullPath,
                style = MaterialTheme.typography.bodyLarge.copy(fontWeight = FontWeight.Medium),
                color = tokens.fg,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
            if (metadata != null) {
                Text(text = metadata, style = MaterialTheme.typography.bodySmall, color = tokens.hint, maxLines = 1, overflow = TextOverflow.Ellipsis)
            }
        }
    }
}
