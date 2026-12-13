package app.hapi.companion.feature.home

import android.net.Uri
import androidx.activity.compose.BackHandler
import androidx.compose.animation.AnimatedContent
import androidx.compose.animation.core.tween
import androidx.compose.animation.slideInHorizontally
import androidx.compose.animation.slideOutHorizontally
import androidx.compose.animation.togetherWith
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.isImeVisible
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.LocalContentColor
import androidx.compose.material3.MaterialTheme
import app.hapi.companion.ui.components.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.rotate
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.StrokeJoin
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.platform.LocalSoftwareKeyboardController
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.TextRange
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.TextFieldValue
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import app.hapi.companion.R
import app.hapi.companion.feature.sessions.FueFeature
import app.hapi.companion.feature.sessions.FueStatus
import app.hapi.companion.feature.sessions.status
import app.hapi.companion.feature.sessions.HomeConnectionStatus
import app.hapi.companion.feature.sessions.SessionSearchMatchMode
import app.hapi.companion.feature.sessions.SessionSearchMode
import app.hapi.companion.ui.components.FueCalloutPopup
import app.hapi.companion.ui.components.FueCalloutTexts
import app.hapi.companion.ui.components.FueDot
import app.hapi.companion.ui.components.HapiChoiceDialog
import app.hapi.companion.ui.components.HapiDropdownMenu
import app.hapi.companion.ui.components.HapiMotion
import app.hapi.companion.ui.components.HapiIcons
import app.hapi.companion.ui.components.HapiMenuItem
import app.hapi.companion.ui.components.HapiMenuHeading
import app.hapi.companion.ui.components.HapiMenuSeparator
import app.hapi.companion.ui.components.shape
import app.hapi.companion.ui.components.spec
import app.hapi.companion.ui.components.webIcon
import app.hapi.companion.ui.theme.hapi
import app.hapi.companion.ui.theme.hapiTokens

@OptIn(ExperimentalLayoutApi::class)
@Composable
internal fun HomeTopBar(
    activeHubUrl: String,
    pairedHubs: List<String>,
    hasActiveFilters: Boolean,
    /** Delayed transient SSE status, shown quietly under the title; null while connected. */
    connectionStatus: HomeConnectionStatus? = null,
    searchExpanded: Boolean,
    searchQuery: String,
    onOpenSearch: () -> Unit,
    onSearchQueryChange: (String) -> Unit,
    /** Which pool the query searches (web's scope toggle); null-safe default keeps old callers. */
    searchMode: SessionSearchMode = SessionSearchMode.METADATA,
    onSearchModeChange: (SessionSearchMode) -> Unit = {},
    /**
     * How the metadata search treats a matching row (web's `searchMatchMode`):
     * the rows its words name, or every row but them. The leading menu beside
     * the scope endcap offers the two; it shows only while the metadata scope
     * is in effect, as on web, and hides when [onSearchMatchModeChange] is null.
     */
    searchMatchMode: SessionSearchMatchMode = SessionSearchMatchMode.DEFAULT,
    onSearchMatchModeChange: ((SessionSearchMatchMode) -> Unit)? = null,
    /** Whether the content scope exists here at all (null gateway hides the toggle). */
    contentSearchAvailable: Boolean = false,
    onCloseSearch: () -> Unit,
    onOpenFilters: () -> Unit,
    onSwitchHub: (String) -> Unit,
    onPairAnotherHub: () -> Unit,
    onOpenSettings: (() -> Unit)?,
    onSignOut: () -> Unit,
    /** Starts a session from the header, as the web's `+` does; null hides it. */
    onNewSession: (() -> Unit)? = null,
    /** Opens the New Bot dialog from the header when the hub supports bots; null hides it. */
    onNewBot: (() -> Unit)? = null,
    /** The web header's summary line: machine name and its session count; null hides it. */
    machine: Pair<String, Int>? = null,
    /**
     * The sort and filter menu (the web's `SessionListViewMenu`), drawn under
     * the button while [viewMenuOpen]. Null keeps the button only calling
     * [onOpenFilters].
     */
    viewMenu: (@Composable () -> Unit)? = null,
    viewMenuOpen: Boolean = false,
    onViewMenuDismiss: (() -> Unit)? = null,
    /**
     * The web's last header button, "Mark all as read (n)", which it shows
     * only while something is unread: the count and what the button does.
     */
    markAllRead: Pair<Int, () -> Unit>? = null,
    /**
     * The header's folder button (web `browse.nav`, rank 8): opens the
     * workspace directory browser. Null hides it until a route exists for it.
     */
    onBrowse: (() -> Unit)? = null,
    /**
     * First-sighting badges (web `useFue`, `Fue.tsx`): the session-list
     * affordances the operator has still to be introduced to, the one they are
     * being introduced to at this moment (its dot has stopped pulsing and its
     * explainer is showing), and the two things to tell the store. Nothing of
     * this shows for an acknowledged feature.
     */
    fueAcknowledged: Set<FueFeature> = emptySet(),
    fueEngaging: FueFeature? = null,
    onFueEngage: (FueFeature) -> Unit = {},
    onFueAcknowledge: (FueFeature) -> Unit = {},
) {
    val keyboard = LocalSoftwareKeyboardController.current
    val focusManager = LocalFocusManager.current
    val hideKeyboard: () -> Unit = {
        focusManager.clearFocus()
        keyboard?.hide()
    }
    val closeSearch = {
        hideKeyboard()
        onCloseSearch()
    }
    val imeVisible = WindowInsets.isImeVisible
    BackHandler(enabled = searchExpanded) {
        if (imeVisible) hideKeyboard() else closeSearch()
    }

    // The page is edge-to-edge, so the header keeps clear of the status bar
    // itself, search field and button row alike (the bar a `TopAppBar` pads by).
    AnimatedContent(
        targetState = searchExpanded,
        modifier = Modifier.fillMaxWidth().statusBarsPadding(),
        transitionSpec = {
            val spec = tween<androidx.compose.ui.unit.IntOffset>(220, easing = HapiMotion.PageEasing)
            if (targetState) {
                slideInHorizontally(spec) { it / 3 } togetherWith slideOutHorizontally(spec) { -it / 3 }
            } else {
                slideInHorizontally(spec) { -it / 3 } togetherWith slideOutHorizontally(spec) { it / 3 }
            }
        },
        label = "home-search",
    ) { searching ->
        if (searching) {
            HomeSearchField(
                query = searchQuery,
                onQueryChange = onSearchQueryChange,
                onSearch = hideKeyboard,
                onClose = closeSearch,
                searchMode = searchMode,
                onSearchModeChange = onSearchModeChange,
                searchMatchMode = searchMatchMode,
                onSearchMatchModeChange = onSearchMatchModeChange,
                contentSearchAvailable = contentSearchAvailable,
                fueAcknowledged = fueAcknowledged,
                fueEngaging = fueEngaging,
                onFueEngage = onFueEngage,
                onFueAcknowledge = onFueAcknowledge,
            )
        } else {
            // The web header (`SessionList.tsx`): a row of glyph buttons — search
            // at 40px, then sort & filter, new session and the overflow menu at
            // 36/32px — over a line naming the machine and counting its sessions.
            // No page title and no floating button.
            Column(Modifier.fillMaxWidth()) {
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .height(48.dp)
                        // web: 16px before the first glyph, 8px after the last.
                        .padding(start = 16.dp, end = 8.dp, top = 4.dp, bottom = 4.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(4.dp),
                ) {
                    HeaderGlyph(
                        onClick = onOpenSearch,
                        size = 40.dp,
                        glyph = {
                            // web `SearchIcon`: a 20px stroked magnifier. While a
                            // content-scoped query is in effect, the glyph keeps the
                            // scope (the bubble) so the applying chip stays readable
                            // once the field collapses (web `:1290–1310`).
                            Icon(
                                if (contentSearchAvailable && searchMode == SessionSearchMode.CONTENT && searchQuery.isNotEmpty()) {
                                    HapiIcons.ScopeContent
                                } else {
                                    HapiIcons.Search
                                },
                                contentDescription = stringResource(R.string.sessions_search_open),
                                modifier = Modifier.size(20.dp),
                            )
                        },
                    )
                    val filterState = stringResource(
                        if (hasActiveFilters) R.string.sessions_filters_active else R.string.sessions_filter_all,
                    )
                    // Web `useFue('session-list-view-menu')`: while the operator has
                    // never opened this menu, the trigger carries the badge — and only
                    // while nothing is filtered, because the "filters are on" dot owns
                    // that corner (`!customized && fue.status !== 'acknowledged'`).
                    val menuFue = FueFeature.SESSION_LIST_VIEW_MENU.status(fueAcknowledged, fueEngaging)
                    val menuFueUnseen = menuFue != FueStatus.ACKNOWLEDGED
                    val filterButton: @Composable () -> Unit = {
                        // Web's trigger: the link color, and a 6px dot of it 4px in
                        // from the top-right corner, while any choice differs from its default.
                        val link = MaterialTheme.hapiTokens.link
                        HeaderGlyph(
                            onClick = {
                                if (menuFueUnseen) onFueEngage(FueFeature.SESSION_LIST_VIEW_MENU)
                                onOpenFilters()
                            },
                            size = 36.dp,
                            tint = if (hasActiveFilters) link else MaterialTheme.hapi.hint,
                            dot = hasActiveFilters,
                            fue = menuFueUnseen && !hasActiveFilters,
                            fuePulsing = menuFue == FueStatus.UNSEEN,
                            modifier = Modifier.testTag("home-filter-button").semantics { stateDescription = filterState },
                            glyph = {
                                // web `SortFilterIcon`: three lines and an arrow.
                                Icon(
                                    HapiIcons.SortFilter,
                                    contentDescription = stringResource(R.string.sessions_filters),
                                    modifier = Modifier.size(20.dp),
                                )
                            },
                        )
                    }
                    if (viewMenu == null) {
                        filterButton()
                    } else {
                        Box {
                            filterButton()
                            // P7c: the sort & filter menu comes up as a centred
                            // dialog, not a popup 4px under the button (`mt-1`). A
                            // twelve-row menu under a 36dp glyph hangs off the
                            // header's corner and its last rows fall under the
                            // navigation bar; the dialog is where the rest of the
                            // app's choices are made, and the same rows — same
                            // wording, same checks — are what it shows.
                            if (viewMenuOpen) {
                                HapiChoiceDialog(
                                    onDismissRequest = { onViewMenuDismiss?.invoke() },
                                    tag = "session-view-menu",
                                ) { viewMenu() }
                            }
                        }
                    }
                    onNewSession?.let { open ->
                        HeaderGlyph(
                            onClick = open,
                            size = 36.dp,
                            // web: `text-[var(--app-link)]`.
                            tint = MaterialTheme.hapiTokens.link,
                            glyph = {
                                Icon(
                                    HapiIcons.Plus,
                                    contentDescription = stringResource(R.string.new_session_fab),
                                    modifier = Modifier.size(20.dp),
                                )
                            },
                        )
                    }
                    onNewBot?.let { open ->
                        HeaderGlyph(
                            onClick = open,
                            size = 36.dp,
                            tint = MaterialTheme.hapiTokens.link,
                            modifier = Modifier.testTag("home-new-bot-button"),
                            glyph = {
                                Icon(
                                    HapiIcons.Bulb,
                                    contentDescription = stringResource(R.string.bots_new),
                                    modifier = Modifier.size(20.dp),
                                )
                            },
                        )
                    }
                    HubMenu(activeHubUrl, pairedHubs, onSwitchHub, onPairAnotherHub, onOpenSettings, onSignOut)
                    // web: `h-9 w-9` in the hint color, its 20px `MarkAllReadIcon`.
                    markAllRead?.let { (unread, mark) ->
                        HeaderGlyph(
                            onClick = mark,
                            size = 36.dp,
                            modifier = Modifier.testTag("home-mark-all-button"),
                            glyph = {
                                Icon(
                                    HapiIcons.MarkAllRead,
                                    contentDescription = stringResource(R.string.sessions_mark_all_read, unread),
                                    modifier = Modifier.size(20.dp),
                                )
                            },
                        )
                    }
                    // web's browse (`browse.nav`, keep 8 — the row's last
                    // glyph): a 20px open folder in the hint color.
                    onBrowse?.let { browse ->
                        HeaderGlyph(
                            onClick = browse,
                            size = 36.dp,
                            modifier = Modifier.testTag("home-browse-button"),
                            glyph = {
                                Icon(
                                    FolderOpen,
                                    contentDescription = stringResource(R.string.home_browse),
                                    modifier = Modifier.size(20.dp),
                                )
                            },
                        )
                    }
                }
                when {
                    // A reconnect never shifts the list: the status takes the
                    // summary line's place while it shows.
                    connectionStatus != null -> Text(
                        stringResource(
                            when (connectionStatus) {
                                HomeConnectionStatus.Connecting -> R.string.sessions_status_connecting
                                HomeConnectionStatus.Reconnecting -> R.string.sessions_status_reconnecting
                                HomeConnectionStatus.Paused -> R.string.sessions_status_paused
                            },
                        ),
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                        maxLines = 1,
                        modifier = Modifier
                            .padding(start = 16.dp, end = 16.dp, bottom = 8.dp)
                            .testTag("home-connection-status"),
                    )
                    // The web's `MachineSummaryRow`: the machine's name, then `(n)`.
                    machine != null -> Row(
                        modifier = Modifier.padding(start = 16.dp, end = 16.dp, bottom = 8.dp),
                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                    ) {
                        Text(
                            machine.first,
                            style = MaterialTheme.typography.bodySmall,
                            color = MaterialTheme.colorScheme.onSurface,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                            modifier = Modifier.weight(1f, fill = false),
                        )
                        Text(
                            "(${machine.second})",
                            style = MaterialTheme.typography.bodySmall,
                            color = MaterialTheme.hapi.hint,
                        )
                    }
                }
            }
        }
    }
}

/**
 * One header glyph button: a [size]-wide circle with the glyph centered in
 * [tint] (the hint color, like most of the web's toolbar glyphs), Material's
 * minimum touch target still applied. [dot] is the web's marker for a control
 * whose choice differs from its default: a 6px dot of the link color, 4px in
 * from the top-right corner, with the glyph in the link color too.
 */
@Composable
private fun HeaderGlyph(
    onClick: () -> Unit,
    size: Dp,
    glyph: @Composable () -> Unit,
    modifier: Modifier = Modifier,
    tint: Color = MaterialTheme.hapi.hint,
    dot: Boolean = false,
    /** The first-sighting badge (web `FueDot`); it yields the corner to [dot]. */
    fue: Boolean = false,
    fuePulsing: Boolean = true,
) {
    // The caller's semantics (a state description, say) belong to the clickable
    // node itself, which merges the glyph's description.
    Box(Modifier.size(size)) {
        Box(
            modifier = Modifier
                .size(size)
                .then(modifier)
                .clip(CircleShape)
                .clickable(onClick = onClick),
            contentAlignment = Alignment.Center,
        ) {
            CompositionLocalProvider(LocalContentColor provides tint) { glyph() }
        }
        if (dot) {
            Box(
                Modifier
                    .align(Alignment.TopEnd)
                    .padding(4.dp)
                    // After the padding: the tagged box is the dot itself, 6px.
                    .testTag("hapi-header-dot")
                    .size(6.dp)
                    .background(MaterialTheme.hapiTokens.link, CircleShape),
            )
        } else if (fue) {
            FueDot(
                label = stringResource(R.string.fue_new_feature_dot),
                pulsing = fuePulsing,
                modifier = Modifier.align(Alignment.TopEnd).padding(2.dp),
            )
        }
    }
}

@Composable
private fun HomeSearchField(
    query: String,
    onQueryChange: (String) -> Unit,
    onSearch: () -> Unit,
    onClose: () -> Unit,
    searchMode: SessionSearchMode = SessionSearchMode.METADATA,
    onSearchModeChange: (SessionSearchMode) -> Unit = {},
    searchMatchMode: SessionSearchMatchMode = SessionSearchMatchMode.DEFAULT,
    onSearchMatchModeChange: ((SessionSearchMatchMode) -> Unit)? = null,
    contentSearchAvailable: Boolean = false,
    /** Web `useFue('session-list-search-scope')`: the endcap's badge and its one explainer. */
    fueAcknowledged: Set<FueFeature> = emptySet(),
    fueEngaging: FueFeature? = null,
    onFueEngage: (FueFeature) -> Unit = {},
    onFueAcknowledge: (FueFeature) -> Unit = {},
) {
    val focusRequester = remember { FocusRequester() }
    val keyboard = LocalSoftwareKeyboardController.current
    val hint = stringResource(
        if (searchMode == SessionSearchMode.CONTENT) R.string.sessions_search_content_hint else R.string.sessions_search_hint,
    )

    // The field keeps its own text and caret, and is handed back exactly what it reported, the
    // same frame. `query` is the ViewModel's copy, which comes back through a StateFlow some
    // frames later; given to the field as its `value`, it is still the text before the last
    // keystroke on the recompositions in between, and the field is reset to it: letters typed
    // faster than the round trip were dropped or set down before what was there ("expl" came
    // out as "xple"; 2026-12-03, on the emulator, with a debug build and a letter every half
    // second). It is adopted only when it is not the echo of a report of ours: the search
    // closed, the query cleared.
    var field by remember { mutableStateOf(TextFieldValue(query, TextRange(query.length))) }
    val pendingEmits = remember { ArrayDeque<String>() }
    LaunchedEffect(query) {
        val index = pendingEmits.indexOf(query)
        if (index >= 0) {
            repeat(index + 1) { pendingEmits.removeFirst() }
            return@LaunchedEffect
        }
        pendingEmits.clear()
        if (query != field.text) {
            field = TextFieldValue(query, TextRange(query.length))
        }
    }

    LaunchedEffect(Unit) {
        focusRequester.requestFocus()
        keyboard?.show()
    }

    Row(Modifier.fillMaxWidth().heightIn(min = 48.dp), verticalAlignment = Alignment.CenterVertically) {
        if (contentSearchAvailable) {
            SearchScopeLeadingButton(
                searchMode = searchMode,
                onSearchModeChange = onSearchModeChange,
                fueAcknowledged = fueAcknowledged,
                fueEngaging = fueEngaging,
                onFueEngage = onFueEngage,
                onFueAcknowledge = onFueAcknowledge,
            )
        } else {
            Icon(
                HapiIcons.Search,
                contentDescription = null,
                tint = MaterialTheme.colorScheme.onSurfaceVariant,
                modifier = Modifier.padding(start = 4.dp, end = 12.dp).size(20.dp),
            )
        }
        // The include/exclude choice (web `renderSearchMatchMode`) belongs to
        // the metadata scope: a content search's rows come from the hub, and
        // the web hides the control there too.
        if (onSearchMatchModeChange != null && searchMode == SessionSearchMode.METADATA) {
            SearchMatchModeButton(searchMatchMode, onSearchMatchModeChange)
        }
        BasicTextField(
            value = field,
            onValueChange = { next ->
                val changed = next.text != field.text
                field = next
                if (changed) {
                    pendingEmits.addLast(next.text)
                    onQueryChange(next.text)
                }
            },
            singleLine = true,
            textStyle = MaterialTheme.typography.bodyLarge.copy(color = MaterialTheme.colorScheme.onSurface),
            cursorBrush = SolidColor(MaterialTheme.colorScheme.primary),
            keyboardOptions = KeyboardOptions(imeAction = ImeAction.Search),
            keyboardActions = KeyboardActions(onSearch = { onSearch() }),
            modifier = Modifier.weight(1f).heightIn(min = 48.dp).focusRequester(focusRequester)
                .semantics { contentDescription = hint }.testTag("home-search-input"),
            decorationBox = { input ->
                Box(contentAlignment = Alignment.CenterStart) {
                    if (field.text.isEmpty()) {
                        Text(
                            hint,
                            style = MaterialTheme.typography.bodyLarge,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                    }
                    input()
                }
            },
        )
        IconButton(onClick = onClose, modifier = Modifier.size(48.dp)) {
            // web `XIcon`, 20px.
            Icon(HapiIcons.X, stringResource(R.string.sessions_search_close), modifier = Modifier.size(20.dp))
        }
    }
}

/**
 * The search field's scope endcap (web `renderSearchScope`, `SessionList.tsx`):
 * a 48×48 tap target — the same as the clear button beside it — that swaps
 * the pool the query runs against. The glyph names the pool in effect; the
 * whole button's description says what searching that pool covers and that
 * tapping it switches to the other one. Content mode is highlighted: the
 * link color on the subtle fill, like the web's pressed-in look.
 */
@Composable
private fun SearchScopeLeadingButton(
    searchMode: SessionSearchMode,
    onSearchModeChange: (SessionSearchMode) -> Unit,
    fueAcknowledged: Set<FueFeature> = emptySet(),
    fueEngaging: FueFeature? = null,
    onFueEngage: (FueFeature) -> Unit = {},
    onFueAcknowledge: (FueFeature) -> Unit = {},
) {
    val other = if (searchMode == SessionSearchMode.CONTENT) SessionSearchMode.METADATA else SessionSearchMode.CONTENT
    val otherName = stringResource(
        if (other == SessionSearchMode.CONTENT) R.string.sessions_search_scope_content else R.string.sessions_search_scope_metadata,
    )
    val scopeDescription = stringResource(
        if (searchMode == SessionSearchMode.CONTENT) {
            R.string.sessions_search_scope_content_desc
        } else {
            R.string.sessions_search_scope_metadata_desc
        },
    )
    val switchLabel = stringResource(R.string.sessions_search_scope_switch, otherName)
    val content = scopeDescription + ". " + switchLabel
    val tokens = MaterialTheme.hapiTokens
    val contentMode = searchMode == SessionSearchMode.CONTENT
    // Web `useFue('session-list-search-scope')`: the badge until the endcap is
    // first tapped, the explainer from that tap until it is dismissed.
    val scopeFue = FueFeature.SESSION_LIST_SEARCH_SCOPE.status(fueAcknowledged, fueEngaging)
    val fueUnseen = scopeFue != FueStatus.ACKNOWLEDGED
    val callout = if (scopeFue == FueStatus.ENGAGING) {
        FueCalloutTexts(
            title = stringResource(R.string.sessions_search_scope_fue_title),
            body = stringResource(R.string.sessions_search_scope_fue_body),
            dismissLabel = stringResource(R.string.fue_got_it),
            closeLabel = stringResource(R.string.fue_close_aria_label),
            onDismiss = { onFueAcknowledge(FueFeature.SESSION_LIST_SEARCH_SCOPE) },
        )
    } else {
        null
    }
    val button: @Composable () -> Unit = {
        Box {
            IconButton(
                onClick = {
                    if (fueUnseen) onFueEngage(FueFeature.SESSION_LIST_SEARCH_SCOPE)
                    onSearchModeChange(other)
                },
                modifier = Modifier
                    .size(48.dp)
                    .then(
                        // Content mode: the web's pressed-in look — the link color on
                        // the subtle fill (`bg-subtle text-link`).
                        if (contentMode) Modifier.background(tokens.subtleBg) else Modifier,
                    )
                    .testTag("home-search-scope")
                    .semantics {
                        // The whole scope hint, as the web's single aria-label: what
                        // this pool covers, then that tapping switches to the other.
                        this.contentDescription = content
                        selected = contentMode
                    },
            ) {
                Icon(
                    if (contentMode) HapiIcons.ScopeContent else HapiIcons.ScopeMetadata,
                    contentDescription = null,
                    tint = if (contentMode) tokens.link else MaterialTheme.hapi.hint,
                    modifier = Modifier.size(20.dp),
                )
            }
            if (fueUnseen) {
                FueDot(
                    label = stringResource(R.string.fue_new_feature_dot),
                    pulsing = scopeFue == FueStatus.UNSEEN,
                    modifier = Modifier.align(Alignment.TopEnd).padding(6.dp),
                )
            }
        }
    }
    if (callout != null) {
        FueCalloutPopup(texts = callout, tag = "fue-callout-search-scope", content = button)
    } else {
        button()
    }
}

/**
 * The search's include/exclude choice (web `renderSearchMatchMode`,
 * `SessionList.tsx`): the word of the mode in effect beside a chevron, in the
 * hint color — the link color, with a tinted fill, while the query excludes
 * its matches (the web's pressed-in look) — opening the two choices as a menu.
 * [SessionSearchMatchMode.EXCLUDE] inverts only the metadata match; the
 * request and the rows are otherwise the list's own.
 */
@Composable
private fun SearchMatchModeButton(
    mode: SessionSearchMatchMode,
    onSelect: (SessionSearchMatchMode) -> Unit,
) {
    var open by rememberSaveable { mutableStateOf(false) }
    val tokens = MaterialTheme.hapiTokens
    val excluding = mode == SessionSearchMatchMode.EXCLUDE
    val label = stringResource(
        if (excluding) R.string.sessions_search_scope_exclude else R.string.sessions_search_scope_default,
    )
    val hint = stringResource(R.string.sessions_search_scope_toggle)
    Box {
        Row(
            modifier = Modifier
                .heightIn(min = 48.dp)
                .clip(RoundedCornerShape(8.dp))
                .then(if (excluding) Modifier.background(tokens.subtleBg) else Modifier)
                .clickable { open = true }
                .padding(horizontal = 6.dp)
                .testTag("home-search-match-mode")
                .semantics {
                    contentDescription = "$hint. $label"
                    selected = excluding
                },
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(1.dp),
        ) {
            Text(
                text = label,
                style = MaterialTheme.typography.labelMedium,
                color = if (excluding) tokens.link else MaterialTheme.hapi.hint,
                maxLines = 1,
            )
            Icon(
                HapiIcons.ChevronDown,
                contentDescription = null,
                tint = if (excluding) tokens.link else MaterialTheme.hapi.hint,
                modifier = Modifier.size(14.dp).rotate(if (open) 180f else 0f),
            )
        }
        // P7c: two choices, centred — the same dialog idiom as the sort menu
        // beside it, not a popup under a 22dp chevron.
        if (open) {
            HapiChoiceDialog(onDismissRequest = { open = false }, tag = "home-search-match-menu") {
                HapiMenuItem(
                    text = { Text(stringResource(R.string.sessions_search_scope_default)) },
                    checked = mode == SessionSearchMatchMode.DEFAULT,
                    onClick = {
                        open = false
                        onSelect(SessionSearchMatchMode.DEFAULT)
                    },
                    modifier = Modifier.testTag("home-search-match-default"),
                )
                HapiMenuItem(
                    text = { Text(stringResource(R.string.sessions_search_scope_exclude)) },
                    checked = excluding,
                    onClick = {
                        open = false
                        onSelect(SessionSearchMatchMode.EXCLUDE)
                    },
                    modifier = Modifier.testTag("home-search-match-exclude"),
                )
            }
        }
    }
}

@Composable
private fun HubMenu(
    activeHubUrl: String,
    pairedHubs: List<String>,
    onSwitchHub: (String) -> Unit,
    onPairAnotherHub: () -> Unit,
    onOpenSettings: (() -> Unit)?,
    onSignOut: () -> Unit,
) {
    var menuOpen by rememberSaveable(activeHubUrl) { mutableStateOf(false) }
    Box {
        // The web's last header button: a gear, 20px in a 32px button.
        HeaderGlyph(
            onClick = { menuOpen = true },
            size = 32.dp,
            modifier = Modifier.testTag("home-hub-button").semantics { stateDescription = activeHubUrl },
            glyph = {
                Icon(
                    HapiIcons.Settings,
                    contentDescription = stringResource(R.string.home_hub_menu),
                    modifier = Modifier.size(20.dp),
                )
            },
        )
        // P7c: a centred dialog, not a popup under the gear — the same switch,
        // with the hubs as rows down the middle of the screen.
        if (menuOpen) {
            HapiChoiceDialog(onDismissRequest = { menuOpen = false }, tag = "home-hub-menu") {
                HapiMenuHeading(stringResource(R.string.home_switch_hub))
                pairedHubs.forEach { hub ->
                    HapiMenuItem(
                        // One line, like every row of the web's menus; a long address is cut with an ellipsis.
                        text = { Text(Uri.parse(hub).authority ?: hub, maxLines = 1, overflow = TextOverflow.Ellipsis) },
                        checked = hub == activeHubUrl,
                        modifier = Modifier.semantics { selected = hub == activeHubUrl },
                        onClick = {
                            menuOpen = false
                            if (hub != activeHubUrl) onSwitchHub(hub)
                        },
                    )
                }
                HapiMenuItem(
                    text = { Text(stringResource(R.string.home_pair_another)) },
                    leadingIcon = { Icon(HapiIcons.Plus, contentDescription = null) },
                    onClick = { menuOpen = false; onPairAnotherHub() },
                )
                HapiMenuSeparator()
                if (onOpenSettings != null) {
                    HapiMenuItem(
                        text = { Text(stringResource(R.string.home_settings)) },
                        leadingIcon = { Icon(HapiIcons.Settings, contentDescription = null) },
                        onClick = { menuOpen = false; onOpenSettings() },
                    )
                }
                HapiMenuItem(
                    text = { Text(stringResource(R.string.home_sign_out)) },
                    destructive = true,
                    onClick = { menuOpen = false; onSignOut() },
                )
            }
        }
    }
}

/**
 * The web's `FolderOpenIcon` (`router.tsx`): one stroked path of an open
 * folder — a filled-less box whose flap is up — built here rather than in
 * `HapiIcons` because the parity test's registry is the web's component
 * set, and this glyph lives only in the router.
 */
private val FolderOpen: ImageVector by lazy {
    webIcon(
        spec(
            "FolderOpen", stroke = 2f, cap = StrokeCap.Round, join = StrokeJoin.Round,
            shapes = arrayOf(
                shape("M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"),
            ),
        ),
    )
}
