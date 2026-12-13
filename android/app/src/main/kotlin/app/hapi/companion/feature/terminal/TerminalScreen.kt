package app.hapi.companion.feature.terminal

import androidx.compose.foundation.background
import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.foundation.gestures.awaitLongPressOrCancellation
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material.icons.automirrored.filled.Send
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Surface
import app.hapi.companion.ui.components.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.TopAppBar
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.derivedStateOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.input.pointer.PointerEventPass
import androidx.compose.ui.input.pointer.changedToUpIgnoreConsumed
import androidx.compose.ui.input.pointer.positionChanged
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.layout.onSizeChanged
import androidx.compose.ui.platform.LocalClipboardManager
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.platform.LocalUriHandler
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
import androidx.compose.ui.text.LinkAnnotation
import androidx.compose.ui.text.LinkInteractionListener
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.TextLinkStyles
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.rememberTextMeasurer
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.text.style.TextDecoration
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import app.hapi.companion.R
import app.hapi.companion.ui.components.HapiAlertDialog
import app.hapi.companion.ui.components.HapiDialogConfirmButton
import app.hapi.companion.ui.components.HapiDialogDismissButton
import app.hapi.companion.ui.theme.ReadingColumn

/** Font ladder mirrored from the web `useTerminalFontSize` (sp instead of px). */
private val TERMINAL_FONT_SIZES = intArrayOf(9, 11, 13, 15, 17)

/** Connection dot colors mirror the web indicator (emerald / amber / hint). */
private val TerminalConnectedColor = Color(0xFF10B981)
private val TerminalConnectingColor = Color(0xFBBF24)

/**
 * Interactive remote terminal: monospace grid rendering of the
 * emulator snapshot, connection status chrome, and the web compact-control
 * input area (command box + direct quick-key pages with sticky Ctrl/Alt).
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun TerminalScreen(
    viewModel: TerminalViewModel,
    onBack: () -> Unit,
    modifier: Modifier = Modifier,
    onAppendToComposer: ((String) -> Unit)? = null,
) {
    val state by viewModel.uiState.collectAsState()
    // Web `onExit`: once the view model's 700 ms look at the exited marker has
    // passed (and nothing revived the terminal meanwhile) the route goes back.
    LaunchedEffect(state.exitReturnDue) {
        if (state.exitReturnDue) onBack()
    }
    // The grid's selection (P6v), held here because two of the screen's own strips read it: the grid
    // paints and copies it, and "Selection to agent" quotes it into the composer.
    val selection = remember { TerminalSelectionState() }
    Scaffold(
        modifier = modifier.fillMaxSize(),
        topBar = {
            TerminalTopBar(
                subtitle = state.session.subtitle ?: viewModel.sessionId,
                status = state.status,
                fontSizeSp = state.fontSizeSp,
                onStepFont = viewModel::stepFont,
                onBack = onBack,
            )
        },
        bottomBar = {
            ReadingColumn {
                Column(Modifier.fillMaxWidth().navigationBarsPadding().imePadding()) {
                    if (onAppendToComposer != null) {
                        TerminalDraftActions(
                            snapshot = state.snapshot,
                            supported = state.session.supported,
                            selection = selection.text(),
                            onAppendToComposer = onAppendToComposer,
                        )
                    }
                    TerminalInputArea(state = state, onWrite = viewModel::write, modifier = Modifier.fillMaxWidth())
                }
            }
        },
    ) { padding ->
        Column(
            modifier = Modifier
                .fillMaxSize()
                .padding(padding),
        ) {
            TerminalBanners(state = state, onRetry = viewModel::retry)
            if (state.session.supported) {
                TerminalGrid(
                    state = state,
                    onGridMeasured = viewModel::onGridMeasured,
                    linksEnabled = true,
                    // What the web gets by dragging across the xterm canvas: a cross-row selection on
                    // the grid, beside the strips that copy what is on screen or the whole buffer.
                    copyActions = true,
                    selection = selection,
                    modifier = Modifier
                        .fillMaxWidth()
                        .weight(1f),
                )
            } else {
                UnsupportedBody(modifier = Modifier.weight(1f))
            }
        }
    }
}

// ------------------------------------------------------------------ top bar --

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun TerminalTopBar(
    subtitle: String,
    status: TerminalStatus,
    fontSizeSp: Int,
    onStepFont: (up: Boolean) -> Unit,
    onBack: () -> Unit,
) {
    TopAppBar(
        navigationIcon = {
            IconButton(onClick = onBack) {
                Icon(Icons.AutoMirrored.Filled.ArrowBack, contentDescription = stringResource(R.string.chat_back))
            }
        },
        title = {
            Column {
                Text(stringResource(R.string.terminal_title), style = MaterialTheme.typography.titleMedium)
                Text(
                    subtitle,
                    style = MaterialTheme.typography.labelSmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }
        },
        actions = {
            TextButton(
                onClick = { onStepFont(false) },
                enabled = fontSizeSp > TERMINAL_FONT_SIZES.first(),
            ) {
                Text(stringResource(R.string.terminal_font_decrease))
            }
            TextButton(
                onClick = { onStepFont(true) },
                enabled = fontSizeSp < TERMINAL_FONT_SIZES.last(),
            ) {
                Text(stringResource(R.string.terminal_font_increase))
            }
            StatusDot(status)
        },
    )
}

/**
 * The connection dot in the top bar — web `ConnectionIndicator` of
 * `terminal.tsx`: a 10px circle carrying `role="status"` and its label.
 *
 * The role is why the label is not merely painted: the state changes on its own
 * (the socket connects, drops, is retried), so a reader who is not looking at
 * the dot has to hear it. Compose has no status role, so the twinned pair is
 * what the web's `role="status" aria-label=…` means here — the node's own
 * content description plus a *polite* live region: the change is announced when
 * the reader is between sentences, and only the label that is current is. One
 * node, one sentence: no second copy of the state is put beside it (a state
 * description with the same words would be read twice, and one with different
 * words would say two things at once).
 */
@Composable
internal fun StatusDot(status: TerminalStatus, modifier: Modifier = Modifier) {
    val (color, labelRes) = when (status) {
        TerminalStatus.Connected -> TerminalConnectedColor to R.string.terminal_status_connected
        TerminalStatus.Connecting -> TerminalConnectingColor to R.string.terminal_status_connecting
        TerminalStatus.Idle, is TerminalStatus.Error ->
            MaterialTheme.colorScheme.onSurfaceVariant to R.string.terminal_status_offline
    }
    val label = stringResource(labelRes)
    Box(
        modifier = modifier
            .padding(end = 12.dp)
            .size(10.dp)
            .background(color, CircleShape)
            .semantics {
                contentDescription = label
                liveRegion = LiveRegionMode.Polite
            }
            .testTag(TERMINAL_STATUS_DOT_TAG),
    )
}

/** The dot's tag: a reader's test, and the one node a state change is announced from. */
const val TERMINAL_STATUS_DOT_TAG: String = "terminal-status-dot"

// ------------------------------------------------------------------ banners --

@Composable
internal fun TerminalBanners(state: TerminalUiState, onRetry: () -> Unit) {
    if (state.session.loaded && !state.session.active) {
        InfoBanner(text = stringResource(R.string.terminal_inactive))
    }
    if (!state.session.supported) {
        ErrorBanner(text = stringResource(R.string.terminal_unsupported), retryLabel = null, onRetry = onRetry)
    }
    val status = state.status
    if (status is TerminalStatus.Error && state.session.supported) {
        ErrorBanner(
            text = terminalErrorText(status.message, stringResource(R.string.terminal_startup_timeout)),
            retryLabel = if (state.session.active) stringResource(R.string.terminal_retry) else null,
            onRetry = onRetry,
        )
    }
    state.exitInfo?.let { exit -> InfoBanner(text = exitBannerText(exit)) }
}

/**
 * The view model keeps the web's English sentences (they are the wire's own
 * words, and the tests assert them); the one sentence the app itself reports —
 * a `terminal:create` the hub never answered — is the app's to translate, so the
 * banner says [startupTimeout] in the reader's language instead.
 */
internal fun terminalErrorText(message: String, startupTimeout: String): String =
    if (message == TERMINAL_STARTUP_TIMEOUT_MESSAGE) startupTimeout else message

@Composable
private fun exitBannerText(exit: TerminalExitInfo): String = when {
    exit.code != null && exit.signal != null ->
        stringResource(R.string.terminal_exited_with_code_and_signal, exit.code, exit.signal)
    exit.code != null -> stringResource(R.string.terminal_exited_with_code, exit.code)
    else -> stringResource(R.string.terminal_exited)
}

@Composable
private fun InfoBanner(text: String) {
    Surface(
        color = MaterialTheme.colorScheme.surfaceContainerHigh,
        contentColor = MaterialTheme.colorScheme.onSurfaceVariant,
        modifier = Modifier.fillMaxWidth(),
    ) {
        Text(
            text = text,
            style = MaterialTheme.typography.labelMedium,
            modifier = Modifier.padding(horizontal = 16.dp, vertical = 8.dp),
        )
    }
}

@Composable
private fun ErrorBanner(text: String, retryLabel: String?, onRetry: () -> Unit) {
    Surface(
        color = MaterialTheme.colorScheme.errorContainer,
        contentColor = MaterialTheme.colorScheme.onErrorContainer,
        modifier = Modifier.fillMaxWidth(),
    ) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            Text(
                text = text,
                style = MaterialTheme.typography.labelMedium,
                maxLines = 3,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier
                    .weight(1f)
                    .padding(start = 16.dp, top = 8.dp, bottom = 8.dp),
            )
            if (retryLabel != null) {
                TextButton(onClick = onRetry) { Text(retryLabel) }
            }
        }
    }
}

@Composable
private fun UnsupportedBody(modifier: Modifier = Modifier) {
    Box(modifier = modifier.fillMaxWidth(), contentAlignment = Alignment.Center) {
        Text(
            text = stringResource(R.string.terminal_unsupported),
            style = MaterialTheme.typography.bodyMedium,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
        )
    }
}

// --------------------------------------------------------------------- grid --

/**
 * Shared by the terminal screen and the chat-embedded agent-terminal panel:
 * monospace cell grid + auto-scroll with follow-pause (scrolling up
 * stops following; back at the bottom resumes). Pure function of the snapshot,
 * so the agent panel feeds it a synthesized [TerminalUiState].
 *
 * [linksEnabled] is the main terminal's: its lines are a shell's own output, so
 * an address in them opens (web `WebLinksAddon` on `TerminalView`). The agent
 * terminal panel draws model-run output and keeps plain text.
 *
 * What the web gets by dragging across the xterm canvas (P6v) is a selection over
 * the whole grid: a long press on a cell puts an anchor down, the drag extends it
 * across rows — folded (wrapped) rows included — and the strip above the grid
 * [terminalCopyText]s either what is on screen or the whole buffer while
 * [TerminalSelectionActions] copies or clears the selected span. The frame is
 * frozen for as long as the selection is held, so output arriving mid-drag cannot
 * move either end, and the gesture only claims the pointer *after* the long press
 * fired: a drag that starts as a scroll stays a scroll, and a tap on an address
 * still opens it.
 *
 * [selection] is the screen's own state, so the draft actions under the grid can
 * quote the selection; a caller that only reads the output (the agent panel)
 * leaves it out and gets a private one.
 */
@Composable
internal fun TerminalGrid(
    state: TerminalUiState,
    onGridMeasured: (cols: Int, rows: Int) -> Unit,
    linksEnabled: Boolean = false,
    modifier: Modifier = Modifier,
    /** Show the [TerminalCopyActions] row (the terminal screen and the agent panel both do). */
    copyActions: Boolean = false,
    /** Long press a cell to select, drag to extend, copy or quote the span. */
    selectionEnabled: Boolean = true,
    /** The screen's selection, quoted by its draft actions; null ⇒ the grid keeps its own. */
    selection: TerminalSelectionState? = null,
) {
    val fontSizeSp = state.fontSizeSp
    val textMeasurer = rememberTextMeasurer()
    // Char cell metrics for the current font: measure one monospace glyph at
    // the exact text style lines render with, so cols/rows floor-divide true.
    val cellSize = remember(fontSizeSp) {
        val style = TextStyle(fontFamily = FontFamily.Monospace, fontSize = fontSizeSp.sp)
        textMeasurer.measure(AnnotatedString("M"), style).size
    }
    val snapshot = state.snapshot
    val selectionState = selection ?: remember { TerminalSelectionState() }
    // The clipboard and the long-press haptic the grid's copy reads: the same pair the copy row uses.
    @Suppress("DEPRECATION")
    val clipboard = LocalClipboardManager.current
    val haptic = LocalHapticFeedback.current
    // A held selection shows the frame it was taken from: the highlight, the copied text and what the
    // reader sees are one thing, and the terminal's output resumes when the selection lets it go.
    val displayed = selectionState.frame ?: snapshot
    val listState = rememberLazyListState()
    val atBottom by remember {
        derivedStateOf {
            val info = listState.layoutInfo
            (info.visibleItemsInfo.lastOrNull()?.index ?: -1) >= info.totalItemsCount - 2
        }
    }
    LaunchedEffect(displayed) {
        if (selectionState.frame == null && displayed.lines.isNotEmpty() && atBottom) {
            listState.scrollToItem(displayed.lines.lastIndex)
        }
    }
    // 8dp horizontal line padding (TerminalLineText) is subtracted from the
    // measured width before the char-count floor division.
    val horizontalChromePx = with(LocalDensity.current) { 8.dp.toPx() }
    // The line text's own 4dp inset: the hit test counts cells from where the glyphs start.
    val lineInsetPx = with(LocalDensity.current) { 4.dp.toPx() }
    // Read when a copy button is tapped, not when it is composed: the window the reader sees is the
    // one to copy, whatever the last layout pass was. A grid that has not laid out yet has no window
    // to report, and then the whole buffer is what "visible" means.
    val visibleRange = {
        val visible = listState.layoutInfo.visibleItemsInfo
        val first = visible.firstOrNull()?.index ?: 0
        val last = visible.lastOrNull()?.index ?: displayed.lines.lastIndex.coerceAtLeast(0)
        first..last
    }
    // The painted highlight, one span per line it covers (an empty row needs no paint).
    val highlight = remember(selectionState.selection, displayed) {
        selectionState.selection
            ?.let { selected -> terminalSelectionSpans(selected, displayed.lines).filter { it.to > it.from } }
            ?.associateBy { it.line }
            .orEmpty()
    }
    /**
     * The cell under a pointer. The rows are read from the list's own layout at the moment of the
     * gesture — what the reader can see is what can be hit.
     */
    fun cellAt(position: Offset): TerminalCellPosition? {
        if (cellSize.width <= 0 || cellSize.height <= 0) return null
        val rows = listState.layoutInfo.visibleItemsInfo.map { info ->
            // A list item's `size` is its main-axis extent, which for these rows is the height.
            TerminalRowWindow(info.index, info.offset.toFloat(), info.size.toFloat())
        }
        return terminalCellAt(
            lines = displayed.lines,
            rows = rows,
            point = position,
            cellWidth = cellSize.width.toFloat(),
            horizontalPadding = lineInsetPx,
        )
    }
    Column(modifier = modifier.fillMaxSize()) {
        if (copyActions) {
            TerminalCopyActions(
                snapshot = displayed,
                visibleRange = visibleRange,
                modifier = Modifier.fillMaxWidth(),
            )
        }
        if (selectionState.selection != null) {
            TerminalSelectionActions(
                label = stringResource(R.string.terminal_selection_active),
                onCopy = {
                    // Sync clipboard API is the deliberate choice (PathRow / FileActionsMenu precedent).
                    selectionState.text()?.let { text ->
                        clipboard.setText(AnnotatedString(text))
                        haptic.performHapticFeedback(HapticFeedbackType.LongPress)
                    }
                },
                onClear = { selectionState.clear() },
                modifier = Modifier.fillMaxWidth(),
            )
        }
        Box(
            modifier = Modifier
                .fillMaxWidth()
                .weight(1f)
                .testTag("terminal-grid")
                .onSizeChanged { size ->
                    if (cellSize.width <= 0 || cellSize.height <= 0) return@onSizeChanged
                    val cols = ((size.width - horizontalChromePx) / cellSize.width)
                        .toInt().coerceAtLeast(1)
                    val rows = (size.height / cellSize.height).toInt().coerceAtLeast(1)
                    if (cols > 0 && rows > 0) onGridMeasured(cols, rows)
                }
                .terminalSelectionGestures(
                    enabled = selectionEnabled,
                    onStart = { position ->
                        cellAt(position)?.let { cell -> selectionState.begin(displayed, cell) }
                    },
                    onMove = { position -> cellAt(position)?.let { cell -> selectionState.extend(cell) } },
                    onFinish = { selectionState.finish() },
                ),
        ) {
            LazyColumn(state = listState, modifier = Modifier.fillMaxSize()) {
                items(count = displayed.lines.size, key = { index -> index }) { index ->
                    TerminalLineText(
                        line = displayed.lines[index],
                        fontSizeSp = fontSizeSp,
                        cursorVisible = displayed.cursorVisible,
                        linksEnabled = linksEnabled,
                        // The cells this row contributes to the selection, painted over its styles.
                        selection = highlight[index]?.let { span -> span.from until span.to },
                    )
                }
            }
        }
    }
}

/**
 * One drag over the grid, as the reader means it (P6v): the pointer is claimed **after** the long
 * press has fired. Before that the events go where they went — a drag scrolls the grid, a tap opens
 * the address under it — and only then does the gesture consume what follows, so scrolling and
 * selecting are two answers to one pointer and never both.
 */
@Composable
private fun Modifier.terminalSelectionGestures(
    enabled: Boolean,
    onStart: (Offset) -> Unit,
    onMove: (Offset) -> Unit,
    onFinish: () -> Unit,
): Modifier {
    val start by rememberUpdatedState(onStart)
    val move by rememberUpdatedState(onMove)
    val finish by rememberUpdatedState(onFinish)
    if (!enabled) return this
    return pointerInput(enabled) {
        awaitEachGesture {
            // The down is not consumed: the scroll and the links still see it.
            val down = awaitFirstDown(requireUnconsumed = false, pass = PointerEventPass.Initial)
            // A pointer that moves (or is consumed) before the press is held is a scroll, not a
            // selection — this returns null and the grid keeps its own gesture.
            val longPress = awaitLongPressOrCancellation(down.id) ?: return@awaitEachGesture
            start(longPress.position)
            while (true) {
                // Initial pass: consuming here means the scrollable and the line's links never see
                // the move that extends the selection.
                val event = awaitPointerEvent(PointerEventPass.Initial)
                val change = event.changes.firstOrNull { it.id == longPress.id } ?: break
                if (change.changedToUpIgnoreConsumed()) {
                    change.consume()
                    finish()
                    break
                }
                if (change.positionChanged()) {
                    change.consume()
                    move(change.position)
                }
            }
        }
    }
}

/**
 * The selected span's own row (P6v): it says a selection is holding the frame, and offers the two
 * things a selection is for — copy it, or let the grid follow the terminal again.
 */
@Composable
private fun TerminalSelectionActions(
    label: String,
    onCopy: () -> Unit,
    onClear: () -> Unit,
    modifier: Modifier = Modifier,
) {
    Row(
        modifier = modifier
            .padding(horizontal = 8.dp)
            .semantics { contentDescription = label },
        horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        TextButton(
            onClick = onCopy,
            modifier = Modifier.weight(1f).testTag("terminal-copy-selection"),
        ) { Text(stringResource(R.string.terminal_copy_selection)) }
        TextButton(
            onClick = onClear,
            modifier = Modifier.weight(1f).testTag("terminal-selection-clear"),
        ) { Text(stringResource(R.string.terminal_clear_selection)) }
    }
}

@Composable
private fun TerminalLineText(
    line: TerminalSnapshotLine,
    fontSizeSp: Int,
    cursorVisible: Boolean,
    linksEnabled: Boolean,
    selection: IntRange?,
) {
    // Web `WebLinksAddon`: an address printed by the shell opens where it points.
    // The handler is read per composition (a share/test surface may swap it).
    val uriHandler = LocalUriHandler.current
    val text = remember(line, cursorVisible, uriHandler, linksEnabled, selection) {
        buildLineAnnotatedString(
            line = line,
            cursorVisible = cursorVisible,
            links = if (linksEnabled) terminalLineLinks(line) else emptyList(),
            onOpenUrl = if (linksEnabled) {
                { url -> runCatching { uriHandler.openUri(url) } }
            } else {
                null
            },
            selection = selection,
        )
    }
    Text(
        text = text,
        softWrap = false,
        overflow = TextOverflow.Clip,
        style = TextStyle(fontFamily = FontFamily.Monospace, fontSize = fontSizeSp.sp),
        modifier = Modifier
            .fillMaxWidth()
            .padding(horizontal = 4.dp),
    )
}

/** One clickable http(s) address in a line, as offsets into the line's text. */
internal data class TerminalLineLink(val start: Int, val end: Int, val url: String)

/**
 * Web `@xterm/addon-web-links` default `urlRegex`, kept verbatim: `http`/`https`
 * (either case), `://`, then anything but whitespace/quotes/brackets/backslash,
 * ending on a character that is not sentence punctuation — so `see (https://x/y).`
 * links the address without the `)` or `.`.
 */
private val TERMINAL_URL_PATTERN = Regex(
    """(https?|HTTPS?):[/]{2}[^\s"'!*(){}|\\^<>`]*[^\s"':,.!?{}|\\^~\[\]`()<>]""",
)

/**
 * Every http(s) address on [line], in line-text coordinates — the same ranges
 * `AnnotatedString` uses, so a link may span the style runs it was split into
 * (an address with a bold or coloured segment is one link, not three).
 *
 * Detection is per rendered line: the web joins wrapped lines before matching,
 * which a grid of independent rows cannot. A wrapped address therefore links its
 * first line, where the reader can see and tap it.
 */
internal fun terminalLineLinks(line: TerminalSnapshotLine): List<TerminalLineLink> {
    val text = buildString { line.runs.forEach { append(it.text) } }
    return TERMINAL_URL_PATTERN.findAll(text)
        .filter { hasTerminalUrlHost(it.value) }
        .map { TerminalLineLink(it.range.first, it.range.last + 1, it.value) }
        .toList()
}

/**
 * Web `LinkComputer.isLikelyUrl`: `http:///path` parses to no host and the addon
 * skips it, so neither does the app. The authority is what sits between `://`
 * and the path/query/fragment, without any `user@` prefix.
 */
private fun hasTerminalUrlHost(url: String): Boolean {
    val authority = url.substringAfter("://", "")
        .substringBefore('/')
        .substringBefore('?')
        .substringBefore('#')
    return authority.substringAfterLast('@').isNotEmpty()
}

/**
 * Maps emulator runs to styled spans. Defaults follow Material (onSurface /
 * transparent), indexed + RGB colors are absolute (VGA/xterm palette),
 * `inverse` swaps fg/bg, and the cursor renders as a swapped block.
 *
 * [onOpenUrl] makes every [terminalLineLinks] address a tappable link over its
 * whole range; every other character stays the plain text the screen copies.
 *
 * [selection] is the cells of this row a grid selection covers (P6v): they are
 * painted over whatever colours the run resolved to, so the span reads as chosen
 * without losing the VT colours underneath it.
 */
internal fun buildLineAnnotatedString(
    line: TerminalSnapshotLine,
    cursorVisible: Boolean,
    links: List<TerminalLineLink> = terminalLineLinks(line),
    onOpenUrl: ((String) -> Unit)? = null,
    selection: IntRange? = null,
): AnnotatedString = buildAnnotatedString {
    for (run in line.runs) {
        pushStyle(runSpanStyle(run, cursorVisible))
        append(run.text)
        pop()
    }
    for (link in links) {
        addLink(
            LinkAnnotation.Clickable(
                tag = "terminal-url:${link.url}",
                styles = TerminalUrlLinkStyles,
                linkInteractionListener = onOpenUrl?.let { open -> LinkInteractionListener { open(link.url) } },
            ),
            link.start,
            link.end,
        )
    }
    selection?.let { cells ->
        val from = terminalLineCharOffset(line, cells.first).coerceIn(0, length)
        val to = terminalLineCharOffset(line, cells.last + 1).coerceIn(from, length)
        if (to > from) addStyle(SpanStyle(background = TerminalSelectionBackground), from, to)
    }
}

/**
 * The selected cells' wash. Terminal colours are theme-independent (see
 * [TerminalDefaultForeground]), and a translucent blue reads as a selection over
 * both the dark default background and a painted VT background.
 */
private val TerminalSelectionBackground = Color(0x663B82F6)

/**
 * The web underlines a link under the pointer; with no pointer the underline is
 * the only affordance a tap needs — and it leaves the VT foreground colour, which
 * is itself information, untouched.
 */
private val TerminalUrlLinkStyles = TextLinkStyles(
    style = SpanStyle(textDecoration = TextDecoration.Underline),
    hoveredStyle = SpanStyle(textDecoration = TextDecoration.Underline),
    pressedStyle = SpanStyle(textDecoration = TextDecoration.Underline),
)

private fun runSpanStyle(run: TerminalRun, cursorVisible: Boolean): SpanStyle {
    val style = run.style
    var foreground = style.foreground
    var background = style.background
    if (style.inverse) {
        val swap = foreground
        foreground = if (background is TerminalColor.Default) TerminalColor.Indexed(0) else background
        background = if (swap is TerminalColor.Default) TerminalColor.Indexed(7) else swap
    }
    // Cursor swap happens in Compose-color space: the cursor paints over
    // whatever resolved colors this run ended up with.
    var fgCompose = composeColor(foreground, defaultForeground = true, bold = style.bold)
    var bgCompose = composeColor(background, defaultForeground = false, bold = style.bold)
    if (run.isCursor && cursorVisible) {
        val swap = fgCompose
        fgCompose = TerminalCursorForeground
        bgCompose = if (swap == TerminalDefaultForeground) TerminalCursorBackground else swap
    }
    return SpanStyle(
        color = fgCompose,
        background = bgCompose,
        fontWeight = if (style.bold) FontWeight.Bold else null,
        fontStyle = if (style.italic) FontStyle.Italic else null,
        textDecoration = when {
            style.strikethrough && style.underline ->
                TextDecoration.combine(listOf(TextDecoration.LineThrough, TextDecoration.Underline))
            style.strikethrough -> TextDecoration.LineThrough
            style.underline -> TextDecoration.Underline
            else -> null
        },
    )
}

/**
 * Terminal colors are theme-independent (VT palettes must render the same on
 * light and dark apps); only the two defaults would need Material — they map
 * to near-black / white, which reads correctly on both themes.
 */
private val TerminalDefaultForeground = Color(0xFFD8DEE9)
private val TerminalDefaultBackground = Color.Transparent
private val TerminalCursorForeground = Color(0xFF12161C)
private val TerminalCursorBackground = Color(0xFFD8DEE9)

private fun composeColor(color: TerminalColor, defaultForeground: Boolean, bold: Boolean): Color = when (color) {
    is TerminalColor.Default -> if (defaultForeground) TerminalDefaultForeground else TerminalDefaultBackground
    // Palette/RGB values are alpha-less 0xRRGGBB; Compose's Color(Int) reads ARGB.
    is TerminalColor.Indexed -> argb(TerminalPalette.resolveIndexed(color.index, bold))
    is TerminalColor.Rgb -> argb(color.rgb)
}

private fun argb(rgb: Int): Color = Color(0xFF000000.toInt() or rgb)

// ------------------------------------------------------------- input area --

private const val INPUT_MODE_COMMAND = "command"
private const val INPUT_MODE_DIRECT = "direct"

@Composable
internal fun TerminalInputArea(
    state: TerminalUiState,
    onWrite: (String) -> Unit,
    modifier: Modifier = Modifier,
) {
    val inputEnabled = state.session.active && state.session.supported && state.status == TerminalStatus.Connected
    var inputMode by rememberSaveable { mutableStateOf(INPUT_MODE_COMMAND) }
    var directPage by rememberSaveable { mutableStateOf(DIRECT_KEY_PAGE_IDS.first()) }
    var commandDraft by rememberSaveable { mutableStateOf("") }
    // Web `pasteDialogOpen`: the clipboard could not be read, so the text comes
    // from the user instead.
    var manualPasteOpen by rememberSaveable { mutableStateOf(false) }
    // Sticky Ctrl/Alt (screen-local; a disconnect, rotation, or mode switch clears them).
    var ctrlActive by remember(inputEnabled, inputMode) { mutableStateOf(false) }
    var altActive by remember(inputEnabled, inputMode) { mutableStateOf(false) }

    @Suppress("DEPRECATION")
    val clipboard = LocalClipboardManager.current

    fun resetModifiers() {
        ctrlActive = false
        altActive = false
    }

    /** Web `writePlainInput`: paste raw text and clear the modifiers instead of applying them. */
    fun pastePlain(text: String) {
        if (!inputEnabled || text.isEmpty()) return
        onWrite(text)
        resetModifiers()
    }

    /** Web `handlePasteAction`: send what the clipboard holds, ignore an empty one, ask when the read failed. */
    fun pasteFromClipboard() {
        if (!inputEnabled) return
        val read = runCatching { clipboard.getText()?.text }
        when (terminalPastePlan(read.getOrNull(), read.isFailure)) {
            TerminalPastePlan.SEND -> pastePlain(read.getOrNull().orEmpty())
            TerminalPastePlan.IGNORE -> Unit
            TerminalPastePlan.ASK -> manualPasteOpen = true
        }
    }

    /** Quick-key dispatch: apply sticky modifiers, send, consume them. */
    fun dispatch(sequence: String) {
        if (!inputEnabled) return
        val modifierState = ModifierState(ctrl = ctrlActive, alt = altActive)
        onWrite(applyModifierState(sequence, modifierState))
        if (shouldResetModifiers(sequence, modifierState)) resetModifiers()
    }

    fun submitCommand() {
        if (!inputEnabled || commandDraft.trim().isEmpty()) return
        onWrite(buildTerminalCommandSequence(commandDraft))
        commandDraft = ""
        resetModifiers()
    }

    Column(
        modifier = modifier.padding(horizontal = 8.dp, vertical = 6.dp),
        verticalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        SegmentedRow(
            options = listOf(
                INPUT_MODE_COMMAND to stringResource(R.string.terminal_input_mode_command),
                INPUT_MODE_DIRECT to stringResource(R.string.terminal_input_mode_direct),
            ),
            selected = inputMode,
            onSelect = {
                inputMode = it
                resetModifiers()
            },
            rowLabel = stringResource(R.string.terminal_input_mode),
        )
        if (inputMode == INPUT_MODE_COMMAND) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                OutlinedTextField(
                    value = commandDraft,
                    onValueChange = { commandDraft = it },
                    placeholder = { Text(stringResource(R.string.terminal_command_placeholder)) },
                    modifier = Modifier
                        .weight(1f)
                        .heightIn(min = 52.dp),
                    enabled = inputEnabled,
                    singleLine = false,
                    maxLines = 3,
                    textStyle = TextStyle(fontFamily = FontFamily.Monospace, fontSize = 13.sp),
                    keyboardOptions = KeyboardOptions(imeAction = ImeAction.Send),
                    keyboardActions = KeyboardActions(onSend = { submitCommand() }),
                )
                IconButton(
                    onClick = { submitCommand() },
                    enabled = inputEnabled && commandDraft.trim().isNotEmpty(),
                ) {
                    Icon(
                        Icons.AutoMirrored.Filled.Send,
                        contentDescription = stringResource(R.string.terminal_command_run),
                    )
                }
            }
            QuickKeyGrid(
                inputs = BASIC_COMMANDS,
                enabled = inputEnabled,
                ctrlActive = false,
                altActive = false,
                rowLabel = stringResource(R.string.terminal_command_shortcuts),
                // Command templates fill the box (web handleCommandTemplate);
                // the trailing space in `cd ` survives verbatim.
                onPress = { input -> input.sequence?.let { commandDraft = it } },
                onToggleModifier = {},
            )
            QuickKeyGrid(
                inputs = COMMAND_MODE_KEYS,
                enabled = inputEnabled,
                ctrlActive = false,
                altActive = false,
                rowLabel = stringResource(R.string.terminal_command_input_label),
                onPress = { input ->
                    // Android-only ⏎ key: insert an explicit newline into the
                    // draft (sent as CR by buildTerminalCommandSequence).
                    when (input.sequence) {
                        "\n" -> commandDraft += "\n"
                        else -> input.sequence?.let { dispatch(it) }
                    }
                },
                onToggleModifier = {},
            )
        } else {
            val pasteLabel = stringResource(R.string.terminal_paste)
            TerminalDirectInput(
                enabled = inputEnabled,
                onData = ::dispatch,
                onPaste = ::pasteFromClipboard,
                modifier = Modifier.fillMaxWidth(),
            )
            SegmentedRow(
                options = DIRECT_KEY_PAGE_IDS.map { page -> page to stringResource(directPageLabel(page)) },
                selected = directPage,
                onSelect = { directPage = it },
                rowLabel = stringResource(R.string.terminal_direct_pages),
            )
            QuickKeyGrid(
                inputs = DIRECT_KEY_PAGES[directPage].orEmpty(),
                enabled = inputEnabled,
                ctrlActive = ctrlActive,
                altActive = altActive,
                rowLabel = stringResource(R.string.terminal_direct_pages),
                onPress = { input -> input.sequence?.let { dispatch(it) } },
                onToggleModifier = { modifier ->
                    if (!inputEnabled) return@QuickKeyGrid
                    // Web toggleModifier: enabling one clears the other.
                    if (modifier == MODIFIER_CTRL) {
                        ctrlActive = !ctrlActive
                        altActive = false
                    } else {
                        altActive = !altActive
                        ctrlActive = false
                    }
                },
                leading = if (directPage == "control") {
                    {
                        OutlinedButton(
                            onClick = ::pasteFromClipboard,
                            enabled = inputEnabled,
                            modifier = Modifier
                                .fillMaxWidth()
                                .heightIn(min = 36.dp),
                            contentPadding = PaddingValues(horizontal = 8.dp),
                        ) { Text(pasteLabel) }
                    }
                } else {
                    null
                },
            )
        }
    }
    if (manualPasteOpen) {
        TerminalManualPasteDialog(
            onDismiss = { manualPasteOpen = false },
            onPaste = { text ->
                manualPasteOpen = false
                pastePlain(text)
            },
        )
    }
}

/**
 * Web `terminal.paste.fallback*`: the clipboard read failed, so the user supplies
 * the text. What is typed is sent verbatim — no trailing carriage return, no
 * sticky modifiers (web `handleManualPasteSubmit` → `writePlainInput`), and a
 * blank draft cannot be sent.
 */
@Composable
internal fun TerminalManualPasteDialog(onDismiss: () -> Unit, onPaste: (String) -> Unit) {
    var text by rememberSaveable { mutableStateOf("") }
    HapiAlertDialog(
        onDismissRequest = onDismiss,
        title = { Text(stringResource(R.string.terminal_paste_fallback_title)) },
        text = {
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                Text(
                    stringResource(R.string.terminal_paste_fallback_description),
                    style = MaterialTheme.typography.bodySmall,
                )
                OutlinedTextField(
                    value = text,
                    onValueChange = { text = it },
                    placeholder = { Text(stringResource(R.string.terminal_paste_placeholder)) },
                    textStyle = TextStyle(fontFamily = FontFamily.Monospace, fontSize = 13.sp),
                    modifier = Modifier
                        .fillMaxWidth()
                        .heightIn(min = 96.dp, max = 240.dp)
                        .testTag("terminal-paste-input"),
                )
            }
        },
        confirmButton = {
            HapiDialogConfirmButton(
                label = stringResource(R.string.terminal_paste),
                modifier = Modifier.testTag("terminal-paste-confirm"),
                enabled = text.trim().isNotEmpty(),
                onClick = { onPaste(text) },
            )
        },
        dismissButton = {
            HapiDialogDismissButton(label = stringResource(R.string.home_cancel), onClick = onDismiss)
        },
    )
}

@Composable
private fun directPageLabel(page: String): Int = when (page) {
    "control" -> R.string.terminal_direct_page_control
    "navigation" -> R.string.terminal_direct_page_navigation
    "shell" -> R.string.terminal_direct_page_shell
    else -> R.string.terminal_direct_page_symbols
}

/** Web-style segmented selector (two or four options, one selected). */
@Composable
private fun SegmentedRow(
    options: List<Pair<String, String>>,
    selected: String,
    onSelect: (String) -> Unit,
    rowLabel: String,
) {
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .height(40.dp)
            .semantics { contentDescription = rowLabel },
        horizontalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        options.forEach { (value, label) ->
            val active = value == selected
            // Web `terminal.tsx` (`inputMode`, `directKeyPage`): the two branches of one segmented control are
            // `aria-pressed` buttons of a `role="group"`. Here each is a tab of that group, so a reader is told
            // both what it is and which one is showing — the filled look says neither on its own.
            val tabSemantics = Modifier.semantics {
                role = Role.Tab
                this.selected = active
            }
            if (active) {
                Button(
                    onClick = { onSelect(value) },
                    modifier = Modifier.weight(1f).then(tabSemantics),
                    contentPadding = PaddingValues(horizontal = 4.dp),
                ) {
                    Text(label, maxLines = 1, overflow = TextOverflow.Ellipsis)
                }
            } else {
                OutlinedButton(
                    onClick = { onSelect(value) },
                    modifier = Modifier.weight(1f).then(tabSemantics),
                    contentPadding = PaddingValues(horizontal = 4.dp),
                ) {
                    Text(label, maxLines = 1, overflow = TextOverflow.Ellipsis)
                }
            }
        }
    }
}

/**
 * Grid of quick keys: 4 per row (web `grid-cols-4`), with an optional leading
 * cell (paste). Modifier toggles show their sticky state as filled.
 */
@Composable
private fun QuickKeyGrid(
    inputs: List<QuickInput>,
    enabled: Boolean,
    ctrlActive: Boolean,
    altActive: Boolean,
    rowLabel: String,
    onPress: (QuickInput) -> Unit,
    onToggleModifier: (String) -> Unit,
    leading: (@Composable () -> Unit)? = null,
) {
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .semantics { contentDescription = rowLabel },
        verticalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        val rows = remember(inputs, leading) {
            val cells: List<QuickInput?> = buildList {
                if (leading != null) add(null)
                inputs.forEach { add(it) }
            }
            cells.chunked(4)
        }
        rows.forEach { rowInputs ->
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                rowInputs.forEach { input ->
                    when (input) {
                        // The leading slot (paste) is only ever the first cell.
                        null -> Box(modifier = Modifier.weight(1f)) { leading?.invoke() }
                        else -> QuickKeyButton(
                            input = input,
                            enabled = enabled,
                            active = (input.modifier == MODIFIER_CTRL && ctrlActive) ||
                                (input.modifier == MODIFIER_ALT && altActive),
                            // weight lives here: the button itself is not in RowScope.
                            modifier = Modifier.weight(1f),
                            onPress = onPress,
                            onToggleModifier = onToggleModifier,
                        )
                    }
                }
                // Pad short rows so every cell keeps equal width.
                repeat(4 - rowInputs.size) { Box(Modifier.weight(1f)) }
            }
        }
    }
}

@Composable
private fun QuickKeyButton(
    input: QuickInput,
    enabled: Boolean,
    active: Boolean,
    modifier: Modifier = Modifier,
    onPress: (QuickInput) -> Unit,
    onToggleModifier: (String) -> Unit,
) {
    val stickyModifier = input.modifier
    if (stickyModifier != null) {
        Button(
            onClick = { onToggleModifier(stickyModifier) },
            enabled = enabled,
            modifier = modifier.heightIn(min = 36.dp),
            contentPadding = PaddingValues(horizontal = 4.dp),
            colors = if (active) {
                ButtonDefaults.buttonColors()
            } else {
                ButtonDefaults.buttonColors(
                    containerColor = MaterialTheme.colorScheme.surfaceContainerHigh,
                    contentColor = MaterialTheme.colorScheme.onSurface,
                )
            },
        ) {
            Text(input.label, maxLines = 1, overflow = TextOverflow.Ellipsis)
        }
    } else {
        OutlinedButton(
            onClick = { onPress(input) },
            enabled = enabled,
            modifier = modifier.heightIn(min = 36.dp),
            contentPadding = PaddingValues(horizontal = 4.dp),
        ) {
            Text(input.label, maxLines = 1, overflow = TextOverflow.Ellipsis)
        }
    }
}
