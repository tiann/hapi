package app.hapi.companion.feature.chat

import android.net.Uri
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material.icons.filled.Close
import androidx.compose.material.icons.filled.KeyboardArrowDown
import androidx.compose.material3.*
import app.hapi.companion.ui.components.Text
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Modifier
import androidx.compose.ui.Alignment
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalSoftwareKeyboardController
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.rememberTextMeasurer
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.navigation.NavType
import androidx.navigation.compose.*
import androidx.navigation.navArgument
import app.hapi.companion.ui.components.HapiIcons
import app.hapi.companion.ui.components.HapiMotion
import app.hapi.companion.ui.components.rememberReducedMotion
import app.hapi.companion.R
import app.hapi.companion.ui.components.FullTextAction
import app.hapi.companion.ui.components.LocalHapiToasts
import app.hapi.companion.feature.sessions.ChatOpenTarget
import app.hapi.data.api.ModelCatalogApi
import app.hapi.companion.feature.sessions.FuePrefs
import app.hapi.companion.feature.sessions.LocalSessionActionFailures
import app.hapi.companion.feature.sessions.SessionActionFailure
import app.hapi.companion.feature.chat.blocks.*
import app.hapi.companion.feature.chat.composer.DictationController
import app.hapi.companion.feature.chat.voice.VoiceAssistantController
import app.hapi.companion.feature.settings.ChatShortcuts
import app.hapi.companion.feature.settings.VoiceInputMode
import app.hapi.companion.feature.share.ShareSeedConsumer
import app.hapi.companion.ui.markdown.LocalMarkdownLinkHandler
import app.hapi.companion.ui.markdown.LocalMarkdownRenderCache
import app.hapi.companion.ui.theme.LocalHapiTypeStyles
import app.hapi.companion.ui.theme.ReadingColumn
import app.hapi.companion.feature.sessions.SessionExportSupport
import app.hapi.companion.ui.theme.HapiTypography
import app.hapi.companion.ui.theme.NeutralChatSurfaces
import app.hapi.companion.ui.theme.hapi
import app.hapi.companion.ui.theme.hapiTokens
import app.hapi.protocol.chat.*
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

/** Session lifetime surrounds native navigation. The holder stops the pipe on exit,
 * not when a recycled row, a covered destination, or an activity leaves composition. */
@Composable
internal fun ChatHost(
    viewModel: ChatViewModel,
    media: ChatMedia,
    onBack: () -> Unit,
    onNavigateToSession: (String) -> Unit,
    dictation: DictationController?,
    onOpenFiles: () -> Unit,
    /**
     * A workspace file the conversation points at. The host never decides where
     * it opens: on the wide workspace the caller puts it in the third column
     * (`wideFilesSessionId` + `widePreview`, web `router.tsx:633-672`), and
     * otherwise pushes its own file page — so the chat is left standing either
     * way.
     */
    onOpenFile: (String, Int?) -> Unit,
    onOpenSession: (String, ChatOpenTarget?) -> Unit,
    onOpenScratchlist: (() -> Unit)?,
    /** null ⇒ no export entry in the chat overflow menu (tests / previews). */
    sessionExport: SessionExportSupport? = null,
    onOpenTerminal: (() -> Unit)?,
    /** Agent PTY panel VM; null in tests/previews without a hub graph. */
    agentTerminal: app.hapi.companion.feature.agentterminal.AgentTerminalViewModel? = null,
    voiceAssistant: VoiceAssistantController? = null,
    voiceInputMode: VoiceInputMode = VoiceInputMode.DICTATION,
    chatShortcuts: ChatShortcuts = ChatShortcuts.DEFAULT,
    /**
     * The hub's model catalog (web `onShowMoreModels` + `ModelCatalogDialog`): the session's model rows
     * lead into a tick list that writes the catalog in place; null ⇒ no "Show more models…" row.
     */
    modelCatalogApi: ModelCatalogApi? = null,
    /**
     * The hub has no such session (web: the list, replacing the page). The
     * chat's own back when null; the host pops to the list.
     */
    onSessionNotFound: (() -> Unit)? = null,
    /**
     * A markdown link to another page of this app (web SPA path →
     * [app.hapi.protocol.markdown.HrefDecision.Navigate]): its native route,
     * which the caller's nav controller pushes. Empty — tests and previews
     * without one — leaves those links inert.
     */
    onOpenSpaRoute: (String) -> Unit = {},
    /**
     * First-sighting acknowledgements (web `useFue`): the composer's badges and
     * the rename dialog's title-lock badge. Null — tests and previews — draws
     * none of them.
     */
    fuePrefs: FuePrefs? = null,
) {
    val navigation = rememberNavController()
    val entry by navigation.currentBackStackEntryAsState()
    val reading = rememberTranscriptReadingState(viewModel.sessionId)
    val transcriptList = rememberLazyListState()
    val keyboard = LocalSoftwareKeyboardController.current
    val state by viewModel.uiState.collectAsState()
    val location by viewModel.locateTarget.collectAsState()
    val reset by viewModel.inspection.reset.collectAsState()
    var handledReset by rememberSaveable(viewModel.sessionId) { mutableLongStateOf(0L) }
    val latestDictation by rememberUpdatedState(dictation)
    val latestKeyboard by rememberUpdatedState(keyboard)
    val latestBack by rememberUpdatedState(onBack)
    val latestNavigate by rememberUpdatedState(onNavigateToSession)
    val latestOpenSession by rememberUpdatedState(onOpenSession)
    val latestOpenSpaRoute by rememberUpdatedState(onOpenSpaRoute)
    val context = LocalContext.current
    // Said into the app's toasts (web `ToastProvider`: the strip is the app's, drawn once over
    // every page — `AppToasts`), so what is said here is up wherever the user goes next, for its time.
    val toasts = LocalHapiToasts.current
    val failures = LocalSessionActionFailures.current

    val missingLocation = location as? LocateTarget.Missing
    LaunchedEffect(viewModel, missingLocation) {
        val missing = missingLocation ?: return@LaunchedEffect
        if (viewModel.locateTarget.value != missing) return@LaunchedEffect
        if (missing.messageUnavailable) toasts.showNotice(context.getString(R.string.chat_search_target_unavailable))
        viewModel.consumeLocateTarget(missing.version)
    }

    // Keep session events alive while any inspector is covering the conversation.
    LaunchedEffect(viewModel, context) {
        viewModel.events.collect { event ->
            when (event) {
                is ChatEvent.SessionSuperseded -> latestNavigate(event.sessionId)
                ChatEvent.SessionDeleted -> latestBack()
                is ChatEvent.Notice -> when (val notice = event.notice) {
                    // Web `reportSessionActionFailure`: the primary operation failure stays distinct from a Bot toast.
                    is ChatNotice.ArchiveRefused -> failures.report(
                        SessionActionFailure.Archive(viewModel.sessionId, notice.message, notice.neverAnswered),
                    )
                    is ChatNotice.ReopenRefused -> failures.report(
                        SessionActionFailure.Reopen(viewModel.sessionId, notice.message, notice.neverAnswered),
                    )
                    else -> chatNoticeToast(context, notice)?.let { toasts.show(it) }
                }
            }
        }
    }

    // Share-into-app: seed the composer once this session is live
    // and an armed share names it (see ShareSeedConsumer for the gating).
    ShareSeedConsumer(viewModel, toasts)

    fun pauseReading() {
        reading.followsTail = false
        viewModel.beginInspection()
        latestDictation?.cancel()
        latestKeyboard?.hide()
    }
    val actions = remember(viewModel, navigation, reading) {
        object : ChatInspectionActions {
            override fun openTool(id: String) {
                pauseReading()
                viewModel.ensureFullMessageForBlock(id)
                viewModel.inspection.retainTool(id)
                val process = viewModel.inspection.tool(id)?.value?.let(::opensToolProcess) == true
                navigation.navigate("${if (process) "process" else "tool"}/${Uri.encode(id)}")
            }
            override fun openGroup(id: String) {
                pauseReading()
                viewModel.inspection.retainGroup(id)
                navigation.navigate("group/${Uri.encode(id)}")
            }
            override fun openMessage(id: String) {
                pauseReading()
                viewModel.ensureFullMessageForBlock(id)
                viewModel.inspection.retainMessage(id)
                navigation.navigate("message/${Uri.encode(id)}")
            }
        }
    }
    DisposableEffect(viewModel) {
        viewModel.start()
        // The notice of a stop is this conversation's, and up until it is closed: leaving takes it
        // down. The rest of what was said here stays up for its time, as the web's toasts do.
        onDispose {
            viewModel.setTranscriptVisible(false)
            toasts.dismiss(STOP_NOTICE_TOAST)
        }
    }
    LaunchedEffect(entry?.destination?.route) {
        if (entry?.destination?.route == "thread") viewModel.inspection.clearSelections()
    }
    LaunchedEffect(reset) {
        // Consume each epoch reset once. Recreation must not dismiss a new
        // inspector merely because this session had an earlier reset.
        if (reset > handledReset) navigation.popBackStack("thread", false)
        handledReset = reset
    }
    val interactions = remember(state.flavor, state.permissionOverrides, viewModel) {
        ChatInteractions(
            flavor = state.flavor,
            permissionOverrides = state.permissionOverrides,
            resolvePermission = viewModel::resolvePermission,
            retryFailedMessage = viewModel::retryFailedMessage,
            ensureFullMessage = viewModel::ensureFullMessageForBlock,
        )
    }
    val openFile: (String, Int?) -> Unit = { path, line -> pauseReading(); onOpenFile(path, line) }
    CompositionLocalProvider(
        LocalChatInspection provides actions,
        LocalChatInteractions provides interactions,
        LocalChatMedia provides media,
        LocalMarkdownRenderCache provides viewModel.markdownCache,
        LocalMarkdownLinkHandler provides rememberChatLinkHandler(
            onOpenFile = openFile,
            onOpenSession = { pauseReading(); latestOpenSession(it, null) },
            onOpenSpaRoute = { target -> pauseReading(); latestOpenSpaRoute(target) },
        ),
    ) {
        NeutralChatSurfaces {
            Box(Modifier.fillMaxSize()) {
                // P6f: a chat pushed over the thread follows the device's
                // reduced-motion setting as the pages above it do.
                val reduced = rememberReducedMotion()
                NavHost(
                    navigation,
                    startDestination = "thread",
                    enterTransition = { HapiMotion.pushEnter(reduced) },
                    exitTransition = { HapiMotion.pushExit(reduced) },
                    popEnterTransition = { HapiMotion.popEnter(reduced) },
                    popExitTransition = { HapiMotion.popExit(reduced) },
                ) {
                    composable("thread") {
                        ChatScreen(
                            viewModel, media, onBack, toasts = toasts,
                            dictation = dictation,
                            voiceAssistant = voiceAssistant,
                            voiceInputMode = voiceInputMode,
                            chatShortcuts = chatShortcuts,
                            onOpenFiles = { pauseReading(); onOpenFiles() }, onOpenFile = openFile,
                            onOpenSession = { sessionId, target -> pauseReading(); latestOpenSession(sessionId, target) },
                            onOpenSpaRoute = { target -> pauseReading(); latestOpenSpaRoute(target) },
                            fuePrefs = fuePrefs,
                            onOpenScratchlist = onOpenScratchlist?.let { open -> { pauseReading(); open() } },
                            sessionExport = sessionExport,
                            onOpenTerminal = onOpenTerminal?.let { open -> { pauseReading(); open() } },
                            agentTerminal = agentTerminal,
                            transcriptList = transcriptList, readingState = reading,
                            onSessionNotFound = onSessionNotFound ?: onBack,
                            modelCatalogApi = modelCatalogApi,
                        )
                    }
                    for (kind in listOf("group", "tool", "process", "message")) {
                        composable("$kind/{id}", arguments = listOf(navArgument("id") { type = NavType.StringType })) { destination ->
                            val id = destination.arguments?.getString("id").orEmpty()
                            val revision by viewModel.inspection.revision.collectAsState()
                            val back = { navigation.popBackStack(); Unit }
                            val close = { navigation.popBackStack("thread", false); Unit }
                            when (kind) {
                                "group" -> {
                                    val group = remember(id, revision) { viewModel.inspection.group(id) }
                                    if (group == null) MissingInspection(back, close)
                                    else ToolGroupBrowser(group, state.basePath, actions::openTool, back, close)
                                }
                                "message" -> {
                                    val message = remember(id, revision) { viewModel.inspection.message(id) }
                                    // Translated prompts open on what the user typed (the bubble default).
                                    if (message == null) MissingInspection(back, close)
                                    else MessageReader(message.value.translatedFrom ?: message.value.text, message.stale, back, close)
                                }
                                else -> {
                                    val tool = remember(id, revision) { viewModel.inspection.tool(id) }
                                    // Web `useExpandTruncatedMessages`: the row may still be a
                                    // truncated copy, and its page says so while the rest is read.
                                    val loadingFull = remember(id, revision) { viewModel.blockTextPendingFull(id) }
                                    if (tool == null) MissingInspection(back, close)
                                    else ToolReader(tool, kind == "process", state.basePath, loadingFull, openFile, back, close)
                                }
                            }
                        }
                    }
                }
            }
        }
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun InspectionScaffold(
    title: String, back: () -> Unit, close: () -> Unit,
    actions: @Composable RowScope.() -> Unit = {},
    bottomBar: @Composable () -> Unit = {},
    content: @Composable (PaddingValues) -> Unit,
) {
    Scaffold(
        topBar = {
            TopAppBar(
                title = { Text(title, maxLines = 1, overflow = androidx.compose.ui.text.style.TextOverflow.Ellipsis) },
                navigationIcon = { IconButton(onClick = back) { Icon(Icons.AutoMirrored.Filled.ArrowBack, stringResource(R.string.chat_back)) } },
                actions = {
                    actions()
                    IconButton(onClick = close, modifier = Modifier.testTag("inspection-close")) {
                        Icon(Icons.Default.Close, stringResource(R.string.chat_close_reader))
                    }
                },
            )
        }, bottomBar = bottomBar, content = content,
    )
}

@Composable
private fun InspectionNotice(stale: Boolean, incomplete: Boolean = false) {
    if (stale || incomplete) Text(
        stringResource(if (stale) R.string.chat_snapshot_notice else R.string.chat_group_history_notice),
        style = LocalHapiTypeStyles.current.caption, color = MaterialTheme.colorScheme.onSurfaceVariant,
        modifier = Modifier.padding(vertical = 8.dp).testTag("inspection-notice"),
    )
}

@Composable
private fun MissingInspection(back: () -> Unit, close: () -> Unit) {
    InspectionScaffold(stringResource(R.string.chat_tool_details), back, close) { padding ->
        Text(stringResource(R.string.chat_content_unavailable), modifier = Modifier.padding(padding).padding(16.dp))
    }
}

@Composable
internal fun ToolGroupBrowser(
    inspected: Inspected<ToolGroupBlock>, basePath: String?, select: (String) -> Unit,
    back: () -> Unit, close: () -> Unit,
) {
    val group = inspected.value
    val list = rememberLazyListState(initialFirstVisibleItemIndex = (group.tools.size - 1).coerceAtLeast(0))
    val scope = rememberCoroutineScope()
    val resources = LocalContext.current.resources
    LaunchedEffect(Unit) {
        if (group.tools.isNotEmpty()) list.scrollToItem(group.tools.lastIndex)
    }
    InspectionScaffold(stringResource(R.string.chat_group_tools_many, group.summary.totalTools), back, close,
        actions = {
            IconButton(onClick = { scope.launch { if (group.tools.isNotEmpty()) list.scrollToItem(group.tools.lastIndex) } },
                modifier = Modifier.testTag("inspection-latest-tool")) {
                Icon(Icons.Default.KeyboardArrowDown, stringResource(R.string.chat_latest_tool))
            }
        },
    ) { padding ->
        ReadingColumn(Modifier.padding(padding).fillMaxSize()) {
            Column(Modifier.fillMaxSize()) {
                InspectionNotice(inspected.stale, group.needsOlderHistory)
                LazyColumn(
                    state = list,
                    modifier = Modifier.weight(1f).fillMaxWidth().testTag("inspection-tools"),
                ) {
                    val categories = groupCategorySummary(group.summary, resources)
                    if (categories.isNotEmpty()) item("categories", contentType = "categories") {
                        Text(
                            categories, style = HapiTypography.rowSubtitle, color = MaterialTheme.hapi.textSecondary,
                            modifier = Modifier.padding(top = 8.dp, bottom = 12.dp),
                        )
                    }
                    itemsIndexed(group.tools, key = { _, block -> block.id }, contentType = { _, _ -> "tool-summary" }) { index, block ->
                        val presentation = remember(block.tool.name, block.tool.input, block.tool.description, basePath, resources) {
                            toolSummaryPresentation(block.tool, basePath, resources)
                        }
                        // One continuous card: rounded only at the list ends, inset hairlines between calls.
                        val first = index == 0
                        val last = index == group.tools.lastIndex
                        val shape = RoundedCornerShape(
                            topStart = if (first) 12.dp else 0.dp, topEnd = if (first) 12.dp else 0.dp,
                            bottomStart = if (last) 12.dp else 0.dp, bottomEnd = if (last) 12.dp else 0.dp,
                        )
                        Column(
                            Modifier.clip(shape).background(MaterialTheme.hapi.cardSurface)
                                .testTag("inspection-tool-${block.id}"),
                        ) {
                            if (!first) HorizontalDivider(color = MaterialTheme.hapi.divider, modifier = Modifier.padding(start = 38.dp))
                            ToolSummaryRow(presentation, block.tool.state) { select(block.id) }
                        }
                    }
                }
            }
        }
    }
}

@Composable
internal fun MessageReader(text: String, stale: Boolean, back: () -> Unit, close: () -> Unit) {
    var starts by rememberSaveable { mutableStateOf(listOf(0)) }
    val start = starts.last().coerceAtMost(text.length)
    val page = remember(text, start) { readTextPage(text, start) }
    val scroll = rememberScrollState()
    LaunchedEffect(start) { scroll.scrollTo(0) }
    InspectionScaffold(stringResource(R.string.chat_full_message), back, close,
        actions = { FullTextAction(text, compact = true) },
        bottomBar = {
            ReadingColumn(Modifier.navigationBarsPadding()) {
                Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
                    TextButton(onClick = { starts = starts.dropLast(1) }, enabled = starts.size > 1,
                        modifier = Modifier.weight(1f).testTag("reader-previous")) { Text(stringResource(R.string.chat_previous_part)) }
                    TextButton(onClick = {}, enabled = false, modifier = Modifier.weight(1f)) { Text(stringResource(R.string.chat_part_number, starts.size)) }
                    TextButton(onClick = { starts = starts + page.end }, enabled = page.end < text.length,
                        modifier = Modifier.weight(1f).testTag("reader-next")) { Text(stringResource(R.string.chat_next_part)) }
                }
            }
        },
    ) { padding ->
        ReadingColumn(Modifier.padding(padding).fillMaxSize().verticalScroll(scroll)) {
            Column(Modifier.padding(vertical = 16.dp)) {
                InspectionNotice(stale)
                SelectionContainer { Text(page.text, style = LocalHapiTypeStyles.current.body, modifier = Modifier.testTag("reader-text")) }
            }
        }
    }
}

@Composable
private fun ToolReader(
    inspected: Inspected<ToolCallBlock>, process: Boolean, basePath: String?, loadingFullText: Boolean,
    openFile: (String, Int?) -> Unit, back: () -> Unit, close: () -> Unit,
) {
    val block = inspected.value
    val tool = block.tool
    val path = getInputStringAny(tool.input, listOf("file_path", "path", "notebook_path"))
    val name = toolPresentationName(tool.name)
    val interactions = LocalChatInteractions.current
    val resources = LocalContext.current.resources
    val presentation = remember(tool.name, tool.input, tool.description, basePath, resources) {
        toolSummaryPresentation(tool, basePath, resources)
    }
    // Web `trace.tsx` `getTraceChildren`: a subagent's own calls, listed under one
    // summary line. The page for the process lists them in full already.
    val traceChildren = remember(block, process) { if (process) null else toolTraceChildren(block) }
    val openTool = LocalChatInspection.current
    InspectionScaffold(stringResource(if (process) R.string.chat_agent_process else R.string.chat_tool_details), back, close) { padding ->
        ReadingColumn(Modifier.padding(padding)) {
            LazyColumn(
                Modifier.fillMaxSize().testTag("inspection-detail"),
                contentPadding = PaddingValues(top = 16.dp, bottom = 24.dp),
                verticalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                item("notice") { InspectionNotice(inspected.stale) }
                // Web `ToolDetailDialogContent`'s `loadingFullContent` row: the row on
                // screen is a truncated copy, and the rest of it is being read.
                if (loadingFullText) item("loading-full-text") { LoadingFullTextNotice() }
                item("body") {
                    Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
                        ToolInspectorHeader(presentation, tool.name, tool, path?.let { displayToolPath(it, basePath) })
                        if (path != null && name in setOf("Edit", "MultiEdit", "Write", "NotebookEdit")) {
                            OutlinedButton(
                                onClick = { openFile(path, null) },
                                shape = RoundedCornerShape(10.dp),
                                border = BorderStroke(1.dp, MaterialTheme.hapi.divider),
                            ) {
                                Icon(HapiIcons.File, contentDescription = null, modifier = Modifier.size(16.dp))
                                Text(stringResource(R.string.chat_view_current_file), modifier = Modifier.padding(start = 6.dp))
                            }
                        }
                        ToolCallBody(tool, basePath)
                        if (traceChildren != null) ToolTraceSection(block, traceChildren, basePath) { id -> openTool?.openTool(id) }
                        val permission = tool.permission
                        if (process && !inspected.stale && permission?.status == "pending" && interactions != null) {
                            PendingPermissionFooter(tool, permission.id, interactions.flavor,
                                interactions.permissionOverrides[permission.id], interactions.resolvePermission)
                        }
                    }
                }
                if (process) items(block.children, key = { it.id }, contentType = { it.kind }) { child ->
                    CompositionLocalProvider(LocalChatInteractions provides interactions.takeUnless { inspected.stale }) {
                        ChatBlockCard(child, basePath)
                    }
                }
            }
        }
    }
}

/**
 * Web `ToolDetailDialogContent`'s `loadingFullContent` row (`role="status"`,
 * `aria-live="polite"`): the row this page was opened from is a truncated
 * copy, and its page is reading the rest of it.
 */
@Composable
private fun LoadingFullTextNotice() {
    val hint = MaterialTheme.hapi.hint
    Row(
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(8.dp),
        modifier = Modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(8.dp))
            .background(MaterialTheme.hapiTokens.subtleBg)
            .padding(horizontal = 10.dp, vertical = 6.dp)
            .testTag("inspection-loading-full-text")
            .semantics(mergeDescendants = true) { liveRegion = LiveRegionMode.Polite },
    ) {
        CircularProgressIndicator(color = hint, trackColor = hint.copy(alpha = 0.25f), strokeWidth = 1.5.dp, modifier = Modifier.size(12.dp))
        Text(stringResource(R.string.chat_tool_loading_full_text), style = HapiTypography.caption, color = hint)
    }
}

/**
 * Web `trace.tsx` `TraceSection`: the calls a subagent made, under one line
 * that says how many there were and what the run cost — its tokens and its
 * time, where the result carries them. Open while the call has not finished (a
 * failed or waiting one says what went wrong there), closed once it has. A row
 * opens that call's own page, as the tools of a group do.
 */
@Composable
private fun ToolTraceSection(
    block: ToolCallBlock,
    children: List<ToolCallBlock>,
    basePath: String?,
    onOpen: (String) -> Unit,
) {
    val summary = remember(block.tool.result, children.size) { toolTraceSummary(block, children.size) }
    val callsSuffix = stringResource(R.string.chat_tool_trace_calls)
    val summaryText = remember(summary, callsSuffix) { traceSummaryText(summary, callsSuffix) }
    var open by rememberSaveable(block.id) {
        mutableStateOf(block.tool.name == "CodexAgent" || block.tool.state != ToolState.COMPLETED)
    }
    val hint = MaterialTheme.hapi.hint
    val resources = LocalContext.current.resources
    val foldState = stringResource(if (open) R.string.chat_reasoning_state_expanded else R.string.chat_reasoning_state_collapsed)
    Column(Modifier.fillMaxWidth().testTag("tool-trace"), verticalArrangement = Arrangement.spacedBy(4.dp)) {
        Row(
            verticalAlignment = Alignment.CenterVertically,
            modifier = Modifier
                .fillMaxWidth()
                .clickable(role = Role.Button) { open = !open }
                .semantics { stateDescription = foldState }
                .heightIn(min = 32.dp)
                .testTag("tool-trace-toggle"),
        ) {
            Text(
                text = if (open) "▾" else "▸",
                style = HapiTypography.caption,
                color = hint,
                modifier = Modifier.width(12.dp),
            )
            Text(
                text = stringResource(R.string.chat_tool_trace),
                style = MaterialTheme.typography.bodySmall.copy(fontWeight = FontWeight.Medium),
                color = hint,
            )
            Text(
                text = "($summaryText)",
                style = HapiTypography.code.copy(fontSize = 12.sp, lineHeight = 16.sp),
                color = hint.copy(alpha = 0.7f),
                maxLines = 1,
                overflow = androidx.compose.ui.text.style.TextOverflow.Ellipsis,
                modifier = Modifier.padding(start = 6.dp).testTag("tool-trace-summary"),
            )
        }
        if (open) {
            Column(
                Modifier.padding(start = 12.dp),
                verticalArrangement = Arrangement.spacedBy(4.dp),
            ) {
                children.forEach { child ->
                    val label = remember(child.tool.name, child.tool.input, child.tool.description, basePath, resources) {
                        val presentation = toolSummaryPresentation(child.tool, basePath, resources)
                        taskChildLabel(presentation.title, presentation.subtitle)
                    }
                    Row(
                        verticalAlignment = Alignment.CenterVertically,
                        modifier = Modifier
                            .fillMaxWidth()
                            .clickable(role = Role.Button) { onOpen(child.id) }
                            .heightIn(min = 32.dp)
                            .testTag("tool-trace-row-${child.id}"),
                    ) {
                        Box(Modifier.size(16.dp), contentAlignment = Alignment.Center) { ToolStatusIndicator(child.tool.state) }
                        Text(
                            text = label,
                            style = HapiTypography.code.copy(fontSize = 12.sp, lineHeight = 16.sp),
                            color = hint,
                            maxLines = 2,
                            modifier = Modifier.padding(start = 8.dp),
                        )
                    }
                }
            }
        }
    }
}

/**
 * Inspector header (iOS `ToolDetailView`): symbol + friendly title with the
 * raw tool name beneath, a labelled status, the timing grid, and a selectable
 * workspace path.
 */
@Composable
private fun ToolInspectorHeader(presentation: ToolCardPresentation, rawName: String, tool: ChatToolCall, path: String?) {
    val state = tool.state
    val secondary = MaterialTheme.hapi.textSecondary
    Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
        Row(verticalAlignment = Alignment.Top) {
            Icon(
                imageVector = presentation.icon, contentDescription = null, tint = secondary,
                modifier = Modifier.padding(top = 3.dp, end = 10.dp).size(20.dp),
            )
            Column(Modifier.weight(1f)) {
                SelectionContainer {
                    Text(presentation.title, style = MaterialTheme.typography.titleMedium.copy(letterSpacing = 0.sp))
                }
                if (rawName != presentation.title) {
                    Text(rawName, style = HapiTypography.caption.copy(fontFamily = HapiTypography.monoFamily), color = secondary)
                }
            }
        }
        Row(
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(6.dp),
            modifier = Modifier.padding(start = 30.dp),
        ) {
            ToolStatusIndicator(state)
            if (state == ToolState.COMPLETED || state == ToolState.RUNNING) {
                Text(
                    stringResource(if (state == ToolState.RUNNING) R.string.chat_tool_status_running else R.string.chat_tool_status_done),
                    style = HapiTypography.rowSubtitle, color = secondary,
                )
            }
        }
        ToolInspectorTiming(tool)
        if (path != null) {
            SelectionContainer(Modifier.padding(start = 30.dp)) {
                Text(path, style = HapiTypography.caption.copy(fontFamily = HapiTypography.monoFamily), color = secondary)
            }
        }
    }
}

/**
 * Web `ToolTimingDetails` (`ToolCard.tsx`:171-203): Started and Finished as
 * labels over one shared column of values, then how long the call took. A
 * running tool has no Finished line and keeps counting; a call whose clocks
 * disagree has no Duration rather than a wrong one.
 */
@Composable
private fun ToolInspectorTiming(tool: ChatToolCall) {
    var now by remember(tool.id, tool.state) { mutableLongStateOf(System.currentTimeMillis()) }
    LaunchedEffect(tool.id, tool.state) {
        while (tool.state == ToolState.RUNNING) {
            delay(1_000)
            now = System.currentTimeMillis()
        }
    }
    val timing = toolTimingRows(tool, now)
    if (timing.isEmpty) return
    val hint = MaterialTheme.hapi.hint
    val startedLabel = stringResource(R.string.tool_started_at)
    val completedLabel = stringResource(R.string.tool_completed_at)
    val durationLabel = stringResource(R.string.tool_duration)
    val started = timing.startedAt?.let { rememberMessageTimestamp(it) }
    val completed = timing.completedAt?.let { rememberMessageTimestamp(it) }
    val rows = listOfNotNull(
        started?.let { startedLabel to it },
        completed?.let { completedLabel to it },
        timing.durationMs?.let { durationLabel to formatToolDuration(it) },
    )
    val labelStyle = MaterialTheme.typography.labelSmall.copy(fontWeight = FontWeight.Medium)
    val valueStyle = HapiTypography.caption.copy(fontFamily = HapiTypography.monoFamily)
    // Web `grid-cols-[max-content_1fr]`: one label column as wide as its longest word.
    val measurer = rememberTextMeasurer()
    val density = LocalDensity.current
    val labelWidth = remember(rows, labelStyle, density) {
        rows.maxOfOrNull { (label, _) ->
            with(density) { measurer.measure(AnnotatedString(label), labelStyle).size.width.toDp() }
        } ?: 0.dp
    }
    Column(
        modifier = Modifier.padding(start = 30.dp).testTag("tool-inspector-timing"),
        verticalArrangement = Arrangement.spacedBy(4.dp),
    ) {
        rows.forEach { (label, value) ->
            Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                Text(label, style = labelStyle, color = hint, modifier = Modifier.width(labelWidth))
                Text(value, style = valueStyle, color = hint, modifier = Modifier.padding(start = 12.dp))
            }
        }
    }
}

private fun displayToolPath(path: String, basePath: String?): String {
    val root = basePath?.trimEnd('/')?.takeIf { it.isNotEmpty() } ?: return path
    return if (path.startsWith("$root/")) path.removePrefix("$root/") else path
}
