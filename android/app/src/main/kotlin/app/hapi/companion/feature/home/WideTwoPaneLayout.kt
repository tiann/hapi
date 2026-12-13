package app.hapi.companion.feature.home

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.focusable
import androidx.compose.foundation.gestures.Orientation
import androidx.compose.foundation.gestures.draggable
import androidx.compose.foundation.gestures.rememberDraggableState
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.Stable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.Saver
import androidx.compose.runtime.saveable.listSaver
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.draw.rotate
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.input.key.Key
import androidx.compose.ui.input.key.KeyEventType
import androidx.compose.ui.input.key.isShiftPressed
import androidx.compose.ui.input.key.key
import androidx.compose.ui.input.key.onKeyEvent
import androidx.compose.ui.input.key.type
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.CustomAccessibilityAction
import androidx.compose.ui.semantics.ProgressBarRangeInfo
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.customActions
import androidx.compose.ui.semantics.paneTitle
import androidx.compose.ui.semantics.progressBarRangeInfo
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import app.hapi.companion.R
import app.hapi.companion.Routes
import app.hapi.companion.feature.directorybrowser.RemoteDirectoryPath
import app.hapi.companion.ui.components.HapiButton
import app.hapi.companion.ui.components.HapiButtonVariant
import app.hapi.companion.ui.components.HapiIcons
import app.hapi.companion.ui.components.Text
import app.hapi.companion.ui.theme.hapi
import app.hapi.companion.ui.theme.hapiTokens
import app.hapi.protocol.wire.Machine

const val WIDE_WORKSPACE_MIN_WIDTH_DP = 840
const val WIDE_FILES_PANEL_MIN_WIDTH_DP = 1200

fun isWideWorkspace(screenWidthDp: Int): Boolean = screenWidthDp >= WIDE_WORKSPACE_MIN_WIDTH_DP

fun isWideFilesPanelAvailable(screenWidthDp: Int): Boolean = screenWidthDp >= WIDE_FILES_PANEL_MIN_WIDTH_DP

fun wideSidebarWidth(screenWidthDp: Int): Dp = if (screenWidthDp >= 1200) 360.dp else 320.dp

fun wideFilesPanelWidth(screenWidthDp: Int): Dp = if (screenWidthDp >= 1440) 420.dp else 360.dp

// ------------------------------------------------------- pane resizing --

/**
 * The rails' draggable range: the web's own numbers (`useSidebarResize.ts`
 * `SESSION_SIDEBAR_OPTIONS` 280–600, `SessionFilesPanel.tsx`
 * `SESSION_FILES_PANEL_RESIZE` 320–900). The two fixed pairs above stay the
 * default — a width the finger never touched is still the breakpoint's pair.
 */
const val WIDE_SIDEBAR_RESIZE_MIN_DP = 280
const val WIDE_SIDEBAR_RESIZE_MAX_DP = 600
const val WIDE_FILES_PANEL_RESIZE_MIN_DP = 320
const val WIDE_FILES_PANEL_RESIZE_MAX_DP = 900

/**
 * What the routed page keeps when both rails are wide: the rails give way
 * before the page does (web keeps the middle pane `min-w-0` and caps the rails
 * against the viewport in `index.css`). The rails' own minimums are hard — at
 * the 840dp breakpoint they still win, and the page takes what is left.
 */
const val WIDE_PANE_CONTENT_MIN_DP = 360

/** The hairline between two panes — drawn, not laid out: the finger gets [WIDE_PANE_RESIZER_WIDTH]. */
val WIDE_PANE_DIVIDER_WIDTH = 1.dp

/**
 * The strip that takes the finger between two panes. It is wider than the
 * hairline it draws so a 1dp line can still be caught, and it takes its width
 * out of the row — 11dp per divider the layout did not spend before.
 */
val WIDE_PANE_RESIZER_WIDTH = 12.dp

/** Which rail a resize handle moves. */
enum class WidePaneSide { SIDEBAR, FILES_PANEL }

/**
 * One nudge of the handle's custom action, in dp — the web's keyboard step on
 * its separator (`useSidebarResize.ts` `SIDEBAR_RESIZE_KEYBOARD_STEP` = 16px),
 * which is how an assistive technology resizes the column without dragging.
 */
const val WIDE_PANE_RESIZE_STEP_DP = 16

/**
 * Shift + arrow: the web's coarse nudge (`SIDEBAR_RESIZE_KEYBOARD_LARGE_STEP` =
 * 64px), for crossing a wide split in a few presses rather than sixteen.
 */
const val WIDE_PANE_RESIZE_LARGE_STEP_DP = 64

/** The narrowest the rail gets when the handle is moved all the way in (its range's first end). */
fun widePaneMinWidth(side: WidePaneSide): Int = when (side) {
    WidePaneSide.SIDEBAR -> WIDE_SIDEBAR_RESIZE_MIN_DP
    WidePaneSide.FILES_PANEL -> WIDE_FILES_PANEL_RESIZE_MIN_DP
}

/** The widest it gets — Home and End land here (its range's other end). */
fun widePaneMaxWidth(side: WidePaneSide): Int = when (side) {
    WidePaneSide.SIDEBAR -> WIDE_SIDEBAR_RESIZE_MAX_DP
    WidePaneSide.FILES_PANEL -> WIDE_FILES_PANEL_RESIZE_MAX_DP
}

/** The rail's width inside its own range (web `clamp` in `useSidebarResize`). */
fun clampWidePaneWidth(side: WidePaneSide, widthDp: Int): Int =
    widthDp.coerceIn(widePaneMinWidth(side), widePaneMaxWidth(side))

/**
 * The rail's width after a key pressed on the handle, or null when the key is
 * not the handle's — the native twin of the web separator's `onKeyDown`:
 * Left/Up move the handle leftwards, Right/Down rightwards, one
 * [WIDE_PANE_RESIZE_STEP_DP] at a time ([WIDE_PANE_RESIZE_LARGE_STEP_DP] with
 * Shift held), and Home/End put the rail at the ends of its range. The rail a
 * handle grows is the one it moves away from (as with the drag): moving right
 * widens the sidebar and narrows the files panel.
 *
 * Nothing else is answered on purpose: a press Tab, Enter or a letter lands in
 * whatever the reader was in, and the widest/narrowest widths are already
 * clamped, so a nudge past an end is the end.
 */
fun widePaneWidthForKey(
    side: WidePaneSide,
    widthDp: Int,
    key: Key,
    shiftPressed: Boolean = false,
): Int? {
    val step = if (shiftPressed) WIDE_PANE_RESIZE_LARGE_STEP_DP else WIDE_PANE_RESIZE_STEP_DP
    // A step to the right, in the rail's own terms: the sidebar grows with it, the files panel shrinks.
    val rightwards = if (side == WidePaneSide.FILES_PANEL) -step else step
    val next = when (key) {
        Key.DirectionLeft, Key.DirectionUp -> widthDp - rightwards
        Key.DirectionRight, Key.DirectionDown -> widthDp + rightwards
        Key.MoveHome -> widePaneMinWidth(side)
        Key.MoveEnd -> widePaneMaxWidth(side)
        else -> return null
    }
    return clampWidePaneWidth(side, next)
}

/**
 * Whether the handle draws its outline: while it holds the keyboard's focus (the
 * keyboard can move it) and while a finger is moving it (the drag is live). The
 * two are one state to the eye — "this rail is being resized right now" — so the
 * hairline thickens into the accent once, whichever way it is being moved.
 */
fun widePaneResizerOutlined(focused: Boolean, dragging: Boolean): Boolean = focused || dragging

/** The width a rail has when nobody has dragged it: the breakpoint pair above. */
fun defaultWidePaneWidth(side: WidePaneSide, screenWidthDp: Int): Int = when (side) {
    WidePaneSide.SIDEBAR -> wideSidebarWidth(screenWidthDp).value.toInt()
    WidePaneSide.FILES_PANEL -> wideFilesPanelWidth(screenWidthDp).value.toInt()
}

/** The two rails as they are drawn at the current width. */
data class WidePaneWidths(val sidebarDp: Int, val filesPanelDp: Int)

/**
 * The widths to draw at [screenWidthDp]: each rail inside its range, then —
 * when the row cannot hold both rails and [WIDE_PANE_CONTENT_MIN_DP] of page —
 * the trailing rail shrinks first and the rail before the page second. Run on
 * every composition, so crossing the 840dp breakpoint (or any window resize)
 * re-clamps a stored width instead of pushing the page off the row.
 */
fun reclampWidePaneWidths(
    screenWidthDp: Int,
    sidebarDp: Int,
    filesPanelDp: Int,
    panelShown: Boolean,
): WidePaneWidths {
    var sidebar = clampWidePaneWidth(WidePaneSide.SIDEBAR, sidebarDp)
    var panel = if (panelShown) clampWidePaneWidth(WidePaneSide.FILES_PANEL, filesPanelDp) else 0
    // Two handles when the third column is there, one when it is not.
    val handles = if (panelShown) 2 else 1
    val budget = screenWidthDp - WIDE_PANE_CONTENT_MIN_DP - handles * WIDE_PANE_RESIZER_WIDTH.value.toInt()
    if (sidebar + panel > budget) {
        panel = (budget - sidebar).coerceAtLeast(if (panelShown) WIDE_FILES_PANEL_RESIZE_MIN_DP else 0)
        if (sidebar + panel > budget) {
            sidebar = (budget - panel).coerceAtLeast(WIDE_SIDEBAR_RESIZE_MIN_DP)
        }
    }
    return WidePaneWidths(sidebarDp = sidebar, filesPanelDp = panel)
}

/**
 * The rails' widths as the finger left them, hoisted out of the layout so the
 * choice outlives a window resize. `null` is "never dragged" — the breakpoint
 * default then — and [WidePaneSide] says which rail moved.
 *
 * [onPersist] is called once per gesture (web writes localStorage when the drag
 * ends, not on every pointer move).
 */
@Stable
class WidePaneWidthsState(
    sidebarWidthDp: Int? = null,
    filesPanelWidthDp: Int? = null,
    private val onPersist: ((WidePaneSide, Int) -> Unit)? = null,
) {
    var sidebarWidthDp by mutableStateOf(sidebarWidthDp)
        private set

    var filesPanelWidthDp by mutableStateOf(filesPanelWidthDp)
        private set

    /** A width kept from an earlier session (DataStore, web localStorage): no write. */
    fun restore(side: WidePaneSide, widthDp: Int) = onDrag(side, widthDp)

    /** The handle moving: the rail follows the finger, nothing is written yet. */
    fun onDrag(side: WidePaneSide, widthDp: Int) {
        val next = clampWidePaneWidth(side, widthDp)
        when (side) {
            WidePaneSide.SIDEBAR -> sidebarWidthDp = next
            WidePaneSide.FILES_PANEL -> filesPanelWidthDp = next
        }
    }

    /** The finger lifted: where it stopped is kept. */
    fun onDragEnd(side: WidePaneSide, widthDp: Int) {
        onDrag(side, widthDp)
        onPersist?.invoke(side, clampWidePaneWidth(side, widthDp))
    }
}

/**
 * Routes whose page keeps the session sidebar in the wide workspace: the
 * session list itself (which *is* the rail there) and every hub page under
 * it. Web `router.tsx` keeps the rail (`SessionsPage`'s `<aside>`) for
 * `/sessions` and for every `/sessions/$sessionId/…` child once the `split`
 * breakpoint is reached; only pairing, share intake, browsing and settings
 * replace it. `SCRATCHLIST` is the drafts workbench.
 */
internal val wideWorkspaceSidebarRoutes: Set<String> = setOf(
    Routes.HOME,
    Routes.CHAT,
    Routes.TERMINAL,
    Routes.FILES,
    Routes.FILE_VIEWER,
    Routes.SCRATCHLIST,
    Routes.NEW_SESSION,
)

/**
 * True when this page is drawn beside the session sidebar (>=840dp, hub-scoped page).
 *
 * [sidebarHidden] is the chat page's own `sidebar=hidden` (web
 * `shouldShowSessionSidebar`): a deep link that asked for the rail to be folded
 * away keeps it folded, so the page takes the whole row instead. The session
 * list itself (`/sessions`) always shows its rail — there the list *is* the
 * page.
 */
fun keepsWideWorkspaceSidebar(
    screenWidthDp: Int,
    route: String?,
    sidebarHidden: Boolean = false,
): Boolean = !sidebarHidden && livesInWideWorkspace(screenWidthDp, route)

/**
 * True when this page's own route folded the session rail away (web
 * `shouldShowSessionSidebar`, P6z).
 *
 * Not only the chat: the web keeps the fold as layout state, so a child page of
 * the session — its files, one file, its terminal — and the new-session form all
 * render without the rail once the reader folded it, and the URL keeps saying so
 * (`router.tsx` rewrites the search). Here every session page carries the
 * `sidebar=hidden` search itself, so the fold is this route's own reading of it.
 * The session list is the exception the web spells out: there the list *is* the
 * rail, and a hidden search cannot fold it away from under the page.
 */
fun foldsWideWorkspaceSidebar(route: String?, sidebarHidden: Boolean): Boolean =
    sidebarHidden && route != null && route != Routes.HOME && route in wideWorkspaceSidebarRoutes

/**
 * True when this page is drawn in the wide workspace at all (>=840dp, hub-scoped
 * page) — the arrangement, not the rail: a chat whose URL folded the rail away
 * still gets the three-pane layout, it just starts without its rail, so the
 * files column can open beside it (web `router.tsx` hides the `<nav>` and keeps
 * the panel `<aside>`).
 */
fun livesInWideWorkspace(screenWidthDp: Int, route: String?): Boolean =
    isWideWorkspace(screenWidthDp) && route != null && route in wideWorkspaceSidebarRoutes

// ------------------------------------------------ session routes (P6y) --

/** Which page of a session a native `chat/…` route names (the `Routes` spellings). */
enum class WideSessionPage { CHAT, FILES, FILE, TERMINAL }

/**
 * A native session route taken apart: the session, the page, and the search the
 * route carried. This is the app-side reading of the routes `Routes` builds and
 * of the deep links [app.hapi.protocol.markdown.HrefPolicy] resolves onto them —
 * one parse, so the wide layout can ask "is this the column's page?" without
 * every caller knowing the route grammar.
 */
data class WideSessionRoute(
    val sessionId: String,
    val page: WideSessionPage,
    /** `sidebar=hidden` — the reader folded the session rail away (web `sessionNavigation`). */
    val sidebarHidden: Boolean = false,
    /** `chat/<id>/file`'s `path`, still base64url: `Routes.decodeFilePath` reads it. */
    val encodedPath: String? = null,
    /** `chat/<id>/file`'s diff side; null when the link did not say. */
    val staged: Boolean? = null,
)

/** [route] as a session page, or null when it names no session page of this app. */
fun parseWideSessionRoute(route: String): WideSessionRoute? {
    val withoutFragment = route.substringBefore('#')
    val path = withoutFragment.substringBefore('?')
    val query = withoutFragment.substringAfter('?', "")
    val segments = path.split('/')
    if (segments.isEmpty() || segments[0] != "chat" || segments.size > 3) return null
    val sessionId = segments.getOrNull(1)?.takeIf { it.isNotEmpty() } ?: return null
    val page = when (segments.getOrNull(2)) {
        null -> WideSessionPage.CHAT
        "files" -> WideSessionPage.FILES
        "file" -> WideSessionPage.FILE
        "terminal" -> WideSessionPage.TERMINAL
        else -> return null
    }
    val params = query.split('&')
        .filter { it.isNotEmpty() }
        .associate { pair ->
            val equals = pair.indexOf('=')
            if (equals < 0) pair to "" else pair.substring(0, equals) to pair.substring(equals + 1)
        }
    return WideSessionRoute(
        sessionId = sessionId,
        page = page,
        sidebarHidden = params["sidebar"] == app.hapi.protocol.markdown.SIDEBAR_HIDDEN,
        encodedPath = params["path"]?.takeIf { it.isNotEmpty() },
        staged = params["staged"]?.toBooleanStrictOrNull(),
    )
}

/** Where a route goes while the wide workspace is up. */
sealed interface WideRouteDestination {
    /**
     * The third column: web `SessionDetailRoute` renders `files` ⇄ `file` in the
     * same panel `<aside>`, so a link to either keeps the chat where it is.
     */
    data class Column(val route: WideSessionRoute) : WideRouteDestination

    /** The page itself: a phone-sized window has no columns, and other pages keep their own. */
    data class Page(val route: String) : WideRouteDestination
}

/**
 * Where a link to [target] goes: `/files` and `/file` land in the third column
 * when it has room (`>=1200dp`, [isWideFilesPanelAvailable]) and as a full page
 * on any narrower window — one rule for the phone stack and the wide workspace.
 */
fun wideRouteDestination(wideFilesPanel: Boolean, target: String): WideRouteDestination {
    if (!wideFilesPanel) return WideRouteDestination.Page(target)
    val parsed = parseWideSessionRoute(target) ?: return WideRouteDestination.Page(target)
    return when (parsed.page) {
        WideSessionPage.FILES, WideSessionPage.FILE -> WideRouteDestination.Column(parsed)
        WideSessionPage.CHAT, WideSessionPage.TERMINAL -> WideRouteDestination.Page(target)
    }
}

/** The wide workspace's sidebar show/hide controls (web: the rail's own toggle). */
const val WIDE_SIDEBAR_HIDE_TAG = "wide-sidebar-hide"
const val WIDE_SIDEBAR_SHOW_TAG = "wide-sidebar-show"

const val WIDE_SIDEBAR_TAG = "wide-session-sidebar"
const val WIDE_FILES_PANEL_TAG = "wide-files-panel"
const val WIDE_FILES_PANEL_VIEWER_TAG = "wide-files-panel-viewer"
const val WIDE_SIDEBAR_RESIZER_TAG = "wide-sidebar-resizer"
const val WIDE_FILES_PANEL_RESIZER_TAG = "wide-files-panel-resizer"

/** The file open in the wide workspace's third column (`null` shows the browser). */
data class WideFilesPanelPreview(val sessionId: String, val path: String, val staged: Boolean?)

/**
 * The column's open file across a process recreation. The web has no such state
 * to save — there the file *is* the route (`files` ⇄ `file`, one `<aside>`) — so
 * here the (hub-independent) triple is written plainly: the session, the path,
 * and which side of the diff was open, if any. `staged` is tri-state, hence the
 * third string. No file saves as nothing at all (a `listSaver` keeps an empty
 * list as "not saved"), which is the same column the state starts in: the
 * browser, with nothing open.
 */
val WideFilesPanelPreviewSaver: Saver<WideFilesPanelPreview?, Any> = listSaver(
    save = { preview ->
        if (preview == null) {
            emptyList()
        } else {
            listOf(preview.sessionId, preview.path, preview.staged?.toString() ?: "none")
        }
    },
    restore = { saved ->
        if (saved.size < 3) {
            null
        } else {
            WideFilesPanelPreview(
                sessionId = saved[0],
                path = saved[1],
                staged = saved[2].toBooleanStrictOrNull(),
            )
        }
    },
)

/**
 * True when this hub has something to browse: a machine that announced a
 * workspace root. Web `HomePage`/`SessionsIndexPage` offer "Browse directories"
 * under exactly that condition; the phone list, the wide sidebar, the empty
 * wide pane and the sheet's shortcut all ask it here, so the entry can never
 * appear in one place and not another.
 */
fun canBrowseDirectories(machines: List<Machine>): Boolean =
    machines.any { RemoteDirectoryPath.workspaceRoots(it).isNotEmpty() }

/** What a back press in the wide third column does. */
enum class WidePanelBack {
    /** Back to the column's own browser (the file was picked there). */
    BROWSER,

    /** Out of the column entirely, to the chat that cited the file. */
    CLOSE_PANEL,
}

/**
 * Where back goes from the file standing in the third column.
 *
 * A file picked in the column's own browser backs out to that browser, as web
 * `SessionDetailRoute`'s `file` ⇄ `files` pair does. A file the *chat* opened
 * has no browser step behind it: the reader went chat → file, so back returns
 * to the chat (and the column closes), never to a browser they never visited.
 */
fun widePanelBackFrom(fromChatReference: Boolean): WidePanelBack =
    if (fromChatReference) WidePanelBack.CLOSE_PANEL else WidePanelBack.BROWSER

/**
 * What one back press does while the wide third column is up — null when there
 * is no column, which is the press the page under it owns.
 *
 * The column is up from the moment its browser draws, not only once a file is
 * open in it (P6x): a press with nothing open in the column used to reach the
 * host, which popped the conversation the column hangs off — the reader lost
 * the session to close a panel. A press with a file open keeps the older rule
 * ([widePanelBackFrom]): back to the browser a browsed file came from, or out
 * of the column for the file the chat cited. One press, one answer — the
 * browser and the file can never both consume it.
 */
fun widePanelBackAction(
    panelSessionId: String?,
    hasPreview: Boolean,
    fromChatReference: Boolean,
): WidePanelBack? = when {
    panelSessionId == null -> null
    hasPreview -> widePanelBackFrom(fromChatReference)
    // The browser itself: nothing behind it in this column, so the press
    // closes the column and leaves the conversation where it is.
    else -> WidePanelBack.CLOSE_PANEL
}

/**
 * The third column's claim on the system back press (P6x), as one composable so
 * the rule above, the enabling condition and the two outcomes are decided in
 * one place: the handler is live exactly while the column is, and each press
 * does exactly one thing.
 */
@Composable
fun WidePanelBackHandler(
    panelSessionId: String?,
    preview: WideFilesPanelPreview?,
    fromChatReference: Boolean,
    onBackFromFile: () -> Unit,
    onClosePanel: () -> Unit,
) {
    val action = widePanelBackAction(panelSessionId, preview != null, fromChatReference)
    BackHandler(enabled = action != null) {
        // Re-read rather than trusting the composition's copy: a press that
        // arrives between a file opening and the recomposition still lands in
        // the state the screen is in.
        when (widePanelBackAction(panelSessionId, preview != null, fromChatReference)) {
            WidePanelBack.BROWSER -> onBackFromFile()
            WidePanelBack.CLOSE_PANEL -> onClosePanel()
            null -> Unit
        }
    }
}

/** A chat citation opening into the wide third column instead of a full-pane route. */
data class WideChatFileOpen(val sessionId: String, val preview: WideFilesPanelPreview)

/**
 * The `onOpenFile` decision of the chat (web `router.tsx:633-672`): with the
 * wide workspace's third column available, a citation opens *in that column*
 * — the chat stays where it is, no full-screen route is pushed — and otherwise
 * it keeps its own page. Null means "push the file route".
 */
fun wideChatFileOpen(wideFilesPanel: Boolean, sessionId: String, path: String): WideChatFileOpen? =
    if (!wideFilesPanel) null else WideChatFileOpen(sessionId, WideFilesPanelPreview(sessionId, path, null))

/**
 * The wide workspace: session sidebar, the routed page, and — when a session's
 * files are open — the files panel as a third column.
 *
 * `content` is the callers' `movableContentOf` NavHost slot: the same content
 * is called from here and from the phone stack, so switching between the two
 * arrangements moves the host instead of rebuilding it.
 *
 * [widths] carries the rails' dragged widths (web `useSidebarResize`'s state):
 * each handle moves its own rail — the sidebar's widens to the right, the files
 * panel's widens to the left — and every drawn width is re-clamped against the
 * current screen, so a stored 900dp panel never pushes the page off an 840dp row.
 *
 * [sidebarVisible] is the chat page's fold (P6y, web `sidebar=hidden`): the rail
 * is absent, not merely narrow, and the page — plus the files column when it is
 * open — takes the row. [onToggleSidebar] draws the one control that folds or
 * unfolds it, over the page, so it never takes width from either.
 */
@Composable
fun WideWorkspaceScaffold(
    screenWidthDp: Int,
    sidebar: @Composable () -> Unit,
    panel: (@Composable () -> Unit)? = null,
    content: @Composable (Modifier) -> Unit,
    widths: WidePaneWidthsState = remember { WidePaneWidthsState() },
    /**
     * Whether the session rail is drawn. False is the chat page's folded state
     * (web `sidebar=hidden`): the page takes the row, and the files column — if
     * it is open — sits beside it as the web's panel `<aside>` does.
     */
    sidebarVisible: Boolean = true,
    /**
     * The rail's fold/unfold control (web `router.tsx`'s `showSidebar` and its
     * `sidebar=hidden` effect). Null draws no control: the session list *is* the
     * rail, and the pages that own their rail have nothing to fold.
     */
    onToggleSidebar: (() -> Unit)? = null,
) {
    val resolved = reclampWidePaneWidths(
        screenWidthDp = screenWidthDp,
        sidebarDp = if (sidebarVisible) {
            widths.sidebarWidthDp ?: defaultWidePaneWidth(WidePaneSide.SIDEBAR, screenWidthDp)
        } else {
            // Nothing to draw: the budget check must not shrink the panel for a
            // rail that is folded away (the page already has that width).
            0
        },
        filesPanelDp = widths.filesPanelWidthDp ?: defaultWidePaneWidth(WidePaneSide.FILES_PANEL, screenWidthDp),
        panelShown = panel != null,
    )
    // The web names each column for a reader: `<nav aria-label="Sessions">`
    // (`a11y.nav.sessions`) and the files panel `<aside>` beside it.
    val sessionsPaneTitle = stringResource(R.string.sessions_section_sessions)
    val filesPaneTitle = stringResource(R.string.files_title)
    Row(Modifier.fillMaxSize()) {
        if (sidebarVisible) {
            Box(
                Modifier
                    .width(resolved.sidebarDp.dp)
                    .fillMaxHeight()
                    .testTag(WIDE_SIDEBAR_TAG)
                    .semantics { paneTitle = sessionsPaneTitle },
            ) {
                sidebar()
            }
            WidePaneResizer(
                side = WidePaneSide.SIDEBAR,
                widthDp = resolved.sidebarDp,
                widths = widths,
                tag = WIDE_SIDEBAR_RESIZER_TAG,
            )
        }
        // The routed page — and, while the chat is up, the rail's fold control
        // floating over its leading edge (it takes no width from the row).
        Box(Modifier.weight(1f).fillMaxHeight()) {
            content(Modifier.fillMaxSize())
            if (onToggleSidebar != null) {
                WideSidebarToggle(
                    show = !sidebarVisible,
                    onClick = onToggleSidebar,
                    modifier = Modifier
                        .align(Alignment.TopStart)
                        .padding(start = 4.dp, top = 40.dp),
                )
            }
        }
        if (panel != null) {
            WidePaneResizer(
                side = WidePaneSide.FILES_PANEL,
                widthDp = resolved.filesPanelDp,
                widths = widths,
                tag = WIDE_FILES_PANEL_RESIZER_TAG,
            )
            Box(
                Modifier
                    .width(resolved.filesPanelDp.dp)
                    .fillMaxHeight()
                    .testTag(WIDE_FILES_PANEL_TAG)
                    .semantics { paneTitle = filesPaneTitle },
            ) {
                panel()
            }
        }
    }
}

/**
 * The session rail's fold/unfold control (web `router.tsx`: the sidebar's own
 * visibility state, kept as the URL's `sidebar` search). [show] is the reveal
 * — the rail is hidden for this page — and false is the fold. Both are drawn
 * over the page, never laid out beside it, so folding the rail gives the whole
 * row to the conversation.
 */
@Composable
private fun WideSidebarToggle(show: Boolean, onClick: () -> Unit, modifier: Modifier = Modifier) {
    val tokens = MaterialTheme.hapiTokens
    val label = stringResource(if (show) R.string.wide_sidebar_show else R.string.wide_sidebar_hide)
    Box(
        contentAlignment = Alignment.Center,
        modifier = modifier
            .testTag(if (show) WIDE_SIDEBAR_SHOW_TAG else WIDE_SIDEBAR_HIDE_TAG)
            .size(28.dp)
            .clip(CircleShape)
            .background(tokens.subtleBg)
            .clickable(onClickLabel = label, onClick = onClick)
            .semantics { contentDescription = label },
    ) {
        Icon(
            imageVector = HapiIcons.Chevron,
            contentDescription = null,
            tint = MaterialTheme.hapi.hint,
            // The glyph points into the app; folding points back at the rail.
            modifier = Modifier.size(16.dp).rotate(if (show) 0f else 180f),
        )
    }
}

/**
 * One resize handle: the hairline the panes are already divided by, plus the
 * strip that takes the finger (web `useSidebarResize`'s separator, which is a
 * 4px div with a global pointermove listener).
 *
 * The drag is horizontal-only, which is the whole of the touch arbitration: a
 * vertical gesture on the handle's edge falls through to the list beside it and
 * scrolls, because a horizontal `draggable` claims nothing until the finger
 * travels sideways past the touch slop. The rail a handle grows is the one it is
 * moved away from — the sidebar sits to its left, the files panel to its right.
 *
 * For a reader, the web's separator is an ARIA window splitter
 * (`role="separator"`, `aria-orientation="vertical"`, `aria-valuenow/min/max`
 * and its own label). Compose has no separator role, so the same surface is a
 * named control that reports where the rail stands in its range
 * ([progressBarRangeInfo] + [stateDescription]) and can be moved without a
 * drag: the widen/narrow custom actions do what the web's arrow keys do,
 * [WIDE_PANE_RESIZE_STEP_DP] at a time. The actions are semantics only — the
 * horizontal `draggable` below keeps every touch.
 *
 * It is also the keyboard's, as the web's `tabIndex: 0` splitter is: [focusable]
 * puts it in the ordinary Tab order between the rail and the page (the order
 * the row is drawn in), and [Key] presses reach it only while it *is* the
 * focused node — the sidebar list beside it keeps every arrow key of its own,
 * because a press goes to the focus, not to a global listener. [widePaneWidthForKey]
 * is the whole of what a press does; the strip's outline, in the accent, says
 * the handle is the one being moved — by finger or by key.
 */
@Composable
private fun WidePaneResizer(
    side: WidePaneSide,
    widthDp: Int,
    widths: WidePaneWidthsState,
    tag: String,
) {
    val tokens = MaterialTheme.hapiTokens
    val divider = tokens.divider
    val outlineColor = tokens.link
    val density = LocalDensity.current
    val currentWidth by rememberUpdatedState(widthDp)
    // The gesture's numbers, in the handle's own frame: the width it started
    // from and how far the finger has travelled since (web seeds `startWidthRef`
    // from the rendered width, so there is no dead zone before it responds).
    var startedDp by remember { mutableStateOf(0f) }
    var travelledPx by remember { mutableStateOf(0f) }
    // The two ways this rail can be in hand — the keyboard's focus, the finger's drag — as one outline.
    var focused by remember { mutableStateOf(false) }
    var dragging by remember { mutableStateOf(false) }
    val outlined by rememberUpdatedState(widePaneResizerOutlined(focused, dragging))

    fun draggedWidth(): Int {
        val travelled = with(density) { travelledPx.toDp().value }
        val grown = if (side == WidePaneSide.FILES_PANEL) startedDp - travelled else startedDp + travelled
        return grown.toInt()
    }

    val range = widePaneMinWidth(side)..widePaneMaxWidth(side)
    val label = stringResource(
        when (side) {
            WidePaneSide.SIDEBAR -> R.string.wide_sidebar_resize_label
            WidePaneSide.FILES_PANEL -> R.string.wide_files_resize_label
        },
    )
    val widthState = stringResource(R.string.wide_pane_width_dp, widthDp)
    val widenLabel = stringResource(R.string.wide_pane_widen)
    val narrowLabel = stringResource(R.string.wide_pane_narrow)

    Box(
        Modifier
            .testTag(tag)
            .width(WIDE_PANE_RESIZER_WIDTH)
            .fillMaxHeight()
            .semantics {
                contentDescription = label
                stateDescription = widthState
                progressBarRangeInfo = ProgressBarRangeInfo(
                    current = widthDp.toFloat(),
                    range = range.first.toFloat()..range.last.toFloat(),
                )
                customActions = listOf(
                    CustomAccessibilityAction(widenLabel) {
                        widths.onDragEnd(side, widthDp + WIDE_PANE_RESIZE_STEP_DP)
                        true
                    },
                    CustomAccessibilityAction(narrowLabel) {
                        widths.onDragEnd(side, widthDp - WIDE_PANE_RESIZE_STEP_DP)
                        true
                    },
                )
            }
            // Tab stops here, between the rail and the page, as the web's splitter does; the outline
            // below is the only thing that says so, because the hairline is all the row has to spare.
            .onFocusChanged { focused = it.isFocused }
            .focusable()
            .onKeyEvent { event ->
                if (event.type != KeyEventType.KeyDown) return@onKeyEvent false
                val next = widePaneWidthForKey(side, currentWidth, event.key, event.isShiftPressed)
                    ?: return@onKeyEvent false
                widths.onDragEnd(side, next)
                true
            }
            .draggable(
                state = rememberDraggableState { delta ->
                    travelledPx += delta
                    widths.onDrag(side, draggedWidth())
                },
                orientation = Orientation.Horizontal,
                startDragImmediately = false,
                onDragStarted = {
                    travelledPx = 0f
                    startedDp = currentWidth.toFloat()
                    dragging = true
                },
                onDragStopped = {
                    dragging = false
                    widths.onDragEnd(side, draggedWidth())
                },
            )
            .drawBehind {
                val hairline = WIDE_PANE_DIVIDER_WIDTH.toPx()
                drawRect(
                    color = divider,
                    topLeft = Offset((size.width - hairline) / 2f, 0f),
                    size = Size(hairline, size.height),
                )
                // In hand: the strip is outlined in the accent, so the reader can see which rail a
                // key press is about to move (the web's `isResizing` affordance).
                if (outlined) {
                    val stroke = 2.dp.toPx()
                    drawRoundRect(
                        color = outlineColor,
                        topLeft = Offset(stroke / 2f, stroke / 2f),
                        size = Size(size.width - stroke, size.height - stroke),
                        cornerRadius = CornerRadius(stroke, stroke),
                        style = Stroke(width = stroke),
                    )
                }
            },
    )
}

/**
 * The third column's body: the session's file browser, or the file opened from
 * it. Web `SessionDetailRoute` renders `files` and `file` in the same panel
 * `<aside>`, so opening a file never leaves the three-pane arrangement.
 */
@Composable
fun WideFilesPanelBody(
    preview: WideFilesPanelPreview?,
    browser: @Composable () -> Unit,
    viewer: @Composable (WideFilesPanelPreview) -> Unit,
) {
    if (preview == null) {
        Box(Modifier.fillMaxSize()) { browser() }
    } else {
        Box(
            Modifier
                .fillMaxSize()
                .testTag(WIDE_FILES_PANEL_VIEWER_TAG),
        ) {
            viewer(preview)
        }
    }
}

/**
 * The empty right-hand pane of the wide workspace on `/sessions` (web
 * `SessionsIndexPage`, `router.tsx:505-532`): rather than leaving half the
 * screen blank beside the rail, say what the pane is for and offer the two ways
 * out of it — a new session, and the directory browser when this hub has a
 * machine to browse.
 *
 * [onBrowse] is the same gate the phone list and the wide sidebar use
 * ([canBrowseDirectories]) handed in already resolved: null draws no button,
 * exactly as the web's `/browse` link only exists on that page.
 */
@Composable
fun WideEmptySessionPane(
    onNewSession: () -> Unit,
    modifier: Modifier = Modifier,
    onBrowse: (() -> Unit)? = null,
) {
    val tokens = MaterialTheme.hapiTokens
    Box(
        modifier = modifier
            .fillMaxSize()
            .background(tokens.bg)
            .padding(24.dp)
            .testTag("wide-empty-session-pane"),
        contentAlignment = Alignment.Center,
    ) {
        Column(
            modifier = Modifier.widthIn(max = 360.dp),
            horizontalAlignment = Alignment.CenterHorizontally,
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            Box(
                modifier = Modifier
                    .size(48.dp)
                    .clip(CircleShape)
                    .background(tokens.subtleBg),
                contentAlignment = Alignment.Center,
            ) {
                Icon(
                    imageVector = HapiIcons.PlusCircle,
                    contentDescription = null,
                    tint = MaterialTheme.hapi.hint,
                    modifier = Modifier.size(24.dp),
                )
            }
            Text(
                text = stringResource(R.string.sessions_wide_empty_title),
                style = MaterialTheme.typography.titleMedium,
                fontWeight = FontWeight.SemiBold,
                color = tokens.fg,
                textAlign = TextAlign.Center,
            )
            Text(
                text = stringResource(R.string.sessions_wide_empty_body),
                style = MaterialTheme.typography.bodyMedium,
                color = MaterialTheme.hapi.hint,
                textAlign = TextAlign.Center,
            )
            // Web: the two buttons share one row, `gap-2`.
            Row(
                horizontalArrangement = Arrangement.spacedBy(8.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                HapiButton(
                    label = stringResource(R.string.sessions_wide_new_session),
                    onClick = onNewSession,
                    variant = HapiButtonVariant.Filled,
                )
                if (onBrowse != null) {
                    HapiButton(
                        label = stringResource(R.string.sessions_wide_browse),
                        onClick = onBrowse,
                        variant = HapiButtonVariant.Outline,
                    )
                }
            }
        }
    }
}
