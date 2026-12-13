package app.hapi.companion.feature.newsession

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.toggleable
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.rotate
import androidx.compose.ui.layout.Layout
import androidx.compose.ui.layout.Placeable
import androidx.compose.ui.layout.layout
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.rememberTextMeasurer
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextDecoration
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardCapitalization
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.tooling.preview.Preview
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.Constraints
import app.hapi.companion.R
import app.hapi.companion.feature.chat.blocks.PageSpinner
import app.hapi.companion.feature.directorybrowser.DirectoryBrowserPage
import app.hapi.companion.feature.sessions.SessionDirectoryGroups
import app.hapi.companion.feature.sessions.modelUnavailableReason
import app.hapi.companion.ui.components.AgentFlavorIcon
import app.hapi.companion.ui.components.HapiButton
import app.hapi.companion.ui.components.HapiButtonVariant
import app.hapi.companion.ui.components.HapiChoiceDialog
import app.hapi.companion.ui.components.HapiDropdownMenu
import app.hapi.companion.ui.components.HapiIcons
import app.hapi.companion.ui.components.HapiMenuHeading
import app.hapi.companion.ui.components.HapiMenuItem
import app.hapi.companion.ui.components.HapiPageHeader
import app.hapi.companion.ui.components.HapiPageTitleSize
import app.hapi.companion.ui.components.HapiTextField
import app.hapi.companion.ui.components.HapiTextFieldSize
import app.hapi.companion.ui.components.Text
import app.hapi.companion.ui.theme.HapiPalette
import app.hapi.companion.ui.theme.HapiTheme
import app.hapi.companion.ui.components.HapiToastWords
import app.hapi.companion.ui.components.LocalHapiToasts
import app.hapi.companion.ui.theme.hapiTokens
import app.hapi.protocol.catalog.PermissionModes
import app.hapi.protocol.wire.LocalImportFlavor


/**
 * NEW SESSION (B-M3d): machine → directory → agent/options → spawn. State
 * and behavior live in [NewSessionViewModel]; this screen renders
 * [NewSessionUiState] and forwards intents. Successful spawns surface
 * through [NewSessionViewModel.spawned] → [onCreated] (navigate-replace to
 * the chat).
 *
 * It is the web's create form (`router.tsx` `NewSessionPage`,
 * the parts under `components/NewSession/`): under the page header, one column of rows —
 * 12px in on the left and 10 on the right, a hairline under every row but
 * the last, a 12/16 medium label in the hint colour over the control — that
 * ends with Cancel and Create at the right.
 */
@Composable
fun NewSessionScreen(
    viewModel: NewSessionViewModel,
    onBack: () -> Unit,
    onCreated: (sessionId: String) -> Unit,
) {
    val state by viewModel.uiState.collectAsState()
    val directoryBrowser by viewModel.directoryBrowser.state.collectAsState()
    val codexImport by viewModel.codexImport.state.collectAsState()
    val piImport by viewModel.piImport.state.collectAsState()
    // What the history imports of Claude, Cursor, OpenCode and DSH came to is said in the app's toasts (web `addToast`).
    val toasts = LocalHapiToasts.current

    LaunchedEffect(viewModel) {
        viewModel.spawned.collect(onCreated)
    }
    LaunchedEffect(viewModel, toasts) {
        viewModel.importNotices.collect { notice -> toasts.show(HapiToastWords(title = notice.title, body = notice.body)) }
    }

    // Under the directory browser page the form is left as it was — and not there to be reached through the page:
    // Compose drops a node that a higher one covers whole, and its buttons at the end stick out from under the
    // page's footer.
    NewSessionPage(
        title = stringResource(R.string.new_session_title),
        onBack = onBack,
        modifier = if (directoryBrowser.open) Modifier.clearAndSetSemantics { } else Modifier,
    ) {
        NewSessionContent(
            state = state,
            onMachineSelected = viewModel::setMachine,
            onDirectoryChange = viewModel::setDirectory,
            onSuggestionPicked = viewModel::pickSuggestion,
            onRecentPathPicked = viewModel::pickRecentPath,
            onBrowseDirectory = viewModel::openDirectoryBrowser,
            onSessionTypeChange = viewModel::setSessionType,
            onWorktreeNameChange = viewModel::setWorktreeName,
            onAgentSelected = viewModel::setAgent,
            onRetryAgentAvailability = viewModel::retryAgentAvailability,
            onModelSelected = viewModel::setModel,
            onEffortSelected = viewModel::setEffort,
            onReasoningEffortSelected = viewModel::setModelReasoningEffort,
            onPermissionModeSelected = viewModel::setPermissionMode,
            onYoloToggle = viewModel::setYolo,
            onRetryAgyModels = viewModel::retryAgyModels,
            onRetryOpencodeModels = viewModel::retryOpencodeModels,
            onCursorBaseSelected = viewModel::setCursorBase,
            onCursorVariantSelected = viewModel::setCursorVariant,
            onCollaborationModeSelected = viewModel::setCollaborationMode,
            onCopilotAgentModeSelected = viewModel::setCopilotAgentMode,
            onServiceTierSelected = viewModel::setServiceTier,
            onCreate = viewModel::create,
            onCodexImportChoose = viewModel::openCodexImportDialog,
            onCodexImportClear = viewModel::clearCodexImportSelection,
            onPiImportChoose = viewModel::openPiImportDialog,
            onPiImportClear = viewModel::clearPiImportSelection,
            onLocalImportChoose = viewModel::openLocalImportDialog,
            onLocalImportClear = viewModel::clearLocalImportSelection,
            onCancel = onBack,
        )
    }
    // The web's Browse button goes to its `/browse` page and comes back with the folder; here that page stands over the
    // form, which stays as it was under it.
    if (directoryBrowser.open) {
        DirectoryBrowserPage(
            state = directoryBrowser,
            onBack = viewModel.directoryBrowser::close,
            onMachineSelected = viewModel.directoryBrowser::selectMachine,
            onRootSelected = viewModel.directoryBrowser::selectRoot,
            onNavigate = viewModel.directoryBrowser::navigate,
            onNavigateEntry = viewModel.directoryBrowser::navigateEntry,
            onNavigateUp = viewModel.directoryBrowser::navigateUp,
            onRefresh = viewModel.directoryBrowser::refresh,
            onIncludeHiddenChange = viewModel.directoryBrowser::setIncludeHidden,
            onStart = viewModel::startFromBrowsedDirectory,
        )
    }
    if (codexImport.open) {
        CodexSessionSyncDialog(
            state = codexImport,
            onDismiss = viewModel.codexImport::close,
            onToggleSession = viewModel.codexImport::toggleSession,
            onSelectAll = viewModel.codexImport::selectAll,
            onClearSelection = viewModel.codexImport::clearSelection,
            onWorkdirFilterChange = viewModel.codexImport::setWorkdirFilter,
            onSearchQueryChange = viewModel.codexImport::setSearchQuery,
            onConfirm = viewModel.codexImport::confirm,
            onArchive = viewModel.codexImport::archive,
            onRestart = viewModel.codexImport::restart,
        )
    }
    // Duplicate-merge confirm: armed only after a bulk import whose
    // duplicate detection found groups; independent of the import dialog.
    if (codexImport.duplicateMergeConfirmOpen) {
        DuplicateMergeConfirmDialog(
            isPending = codexImport.mergingDuplicates,
            error = codexImport.duplicateMergeError,
            onConfirm = viewModel::mergeDuplicateCodexSessions,
            onDismiss = viewModel::closeDuplicateMergeDialog,
        )
    }
    if (piImport.open) {
        PiSessionImportDialog(
            state = piImport,
            onDismiss = viewModel.piImport::close,
            onToggleSession = viewModel.piImport::toggleSession,
            onSelectAll = viewModel.piImport::selectAll,
            onClearSelection = viewModel.piImport::clearSelection,
            onDirectoryFilterChange = viewModel.piImport::setDirectoryFilter,
            onSearchQueryChange = viewModel.piImport::setSearchQuery,
            onConfirm = viewModel.piImport::confirm,
        )
    }
    // The one history-import dialog of Claude, Cursor, OpenCode and DSH (web `LocalSessionImportDialog`).
    val localDialog = state.localImport.dialog
    val localWords = state.localImport.words
    if (localDialog != null && localWords != null) {
        val controller = viewModel.localImports[LocalImportFlavor.of(state.form.agent)]
        if (controller != null) {
            LocalSessionImportDialog(
                dialog = localDialog,
                words = localWords,
                onDismiss = controller::close,
                onToggle = controller::toggle,
                onSelectAll = controller::selectAll,
                onClearSelection = controller::clearSelection,
                onDirectoryChange = controller::setDirectory,
                onQueryChange = controller::setQuery,
                onConfirm = controller::confirm,
            )
        }
    }
}

/**
 * The create form's page (web `NewSessionPage`): the header — 56px, a 32px
 * round back button with a 20px chevron in the hint colour, the title at 16/24
 * semibold 8px after it, a hairline under — over the form's own column, which
 * scrolls and keeps above the keyboard. The system bars are padded past here,
 * as every page pads its own (`settings` does the same).
 */
@Composable
internal fun NewSessionPage(
    title: String,
    onBack: () -> Unit,
    modifier: Modifier = Modifier,
    content: @Composable () -> Unit,
) {
    val tokens = MaterialTheme.hapiTokens
    Column(modifier.fillMaxSize().background(tokens.bg).navigationBarsPadding()) {
        HapiPageHeader(title, onBack, titleSize = HapiPageTitleSize.Medium, tag = "new-session-header")
        Box(
            Modifier
                .fillMaxWidth()
                .weight(1f)
                .imePadding()
                .verticalScroll(rememberScrollState()),
        ) {
            content()
        }
    }
}

/**
 * The form itself (web `NewSession`: `flex flex-col divide-y`): its rows, in
 * the web's order, the last of which carries the buttons. The web's import
 * strips for Claude, Cursor, OpenCode and DSH are not here: the app has no
 * such import to offer.
 */
@Composable
internal fun NewSessionContent(
    state: NewSessionUiState,
    modifier: Modifier = Modifier,
    onMachineSelected: (String) -> Unit,
    onDirectoryChange: (String) -> Unit,
    onSuggestionPicked: (String) -> Unit,
    onRecentPathPicked: (String) -> Unit,
    onBrowseDirectory: () -> Unit = {},
    onSessionTypeChange: (String) -> Unit,
    onWorktreeNameChange: (String) -> Unit,
    onAgentSelected: (String) -> Unit,
    onRetryAgentAvailability: () -> Unit = {},
    onModelSelected: (String) -> Unit,
    onEffortSelected: (String) -> Unit,
    onReasoningEffortSelected: (String) -> Unit,
    onPermissionModeSelected: (String) -> Unit,
    onYoloToggle: (Boolean) -> Unit,
    onRetryAgyModels: () -> Unit = {},
    onRetryOpencodeModels: () -> Unit = {},
    onCursorBaseSelected: (String) -> Unit = {},
    onCursorVariantSelected: (String) -> Unit = {},
    onCollaborationModeSelected: (String) -> Unit,
    onCopilotAgentModeSelected: (String) -> Unit,
    onServiceTierSelected: (String) -> Unit,
    onCreate: () -> Unit,
    onCodexImportChoose: () -> Unit = {},
    onCodexImportClear: () -> Unit = {},
    onPiImportChoose: () -> Unit = {},
    onPiImportClear: () -> Unit = {},
    onLocalImportChoose: () -> Unit = {},
    onLocalImportClear: () -> Unit = {},
    /** The web's Cancel: back to the list. */
    onCancel: () -> Unit = {},
) {
    val form = state.form
    val locked = state.formLocked
    val tokens = MaterialTheme.hapiTokens
    val context = LocalContext.current
    Column(modifier.fillMaxWidth()) {
        MachineRow(state, onMachineSelected)
        state.runnerSpawnError?.let { error ->
            NoteRow {
                Text(stringResource(R.string.new_session_runner_spawn_error, error), style = MaterialTheme.typography.bodySmall, color = HapiPalette.red600)
            }
        }
        DirectoryRow(state, onDirectoryChange, onSuggestionPicked, onRecentPathPicked, onBrowseDirectory)
        SessionTypeRow(state, onSessionTypeChange, onWorktreeNameChange)

        // The agents, then one line about them at most (web: still checking, the check failed, or none installed).
        AgentRow(state, onAgentSelected)
        val small = MaterialTheme.typography.bodySmall
        when {
            state.agentAvailabilityLoading -> NoteRow(modifier = Modifier.testTag("new-session-agent-note")) {
                Text(stringResource(R.string.new_session_agent_availability_loading), style = small, color = tokens.hint)
            }
            state.agentAvailabilityError != null -> {
                val error = state.agentAvailabilityError
                NoteRow(modifier = Modifier.testTag("new-session-agent-note")) {
                    Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.SpaceBetween) {
                        Text(error.orEmpty(), style = small, color = HapiPalette.red600, modifier = Modifier.weight(1f))
                        // `underline`: a 16px word after the sentence's box (`gap-3`: its 12px of start padding, which
                        // count — the first build left them out of the reported width, and Retry stood 12px off the
                        // screen's edge, 2026-12-04 13:14); the 2px more it takes to touch are not the row's (it lays out 16 tall).
                        Text(
                            text = stringResource(R.string.new_session_retry),
                            style = small,
                            color = HapiPalette.red600,
                            textDecoration = TextDecoration.Underline,
                            modifier = Modifier
                                .layout { measurable, constraints ->
                                    val word = measurable.measure(constraints)
                                    val extra = (word.height - 16.dp.roundToPx()) / 2
                                    layout(word.width, word.height - 2 * extra) { word.place(0, -extra) }
                                }
                                .clickable(enabled = !locked, onClick = onRetryAgentAvailability)
                                .padding(start = 12.dp, top = 2.dp, bottom = 2.dp),
                        )
                    }
                }
            }
            state.noAgentsAvailable -> NoteRow(modifier = Modifier.testTag("new-session-agent-note")) {
                Text(stringResource(R.string.new_session_error_no_available_agents), style = small, color = HapiPalette.red600)
            }
        }

        if (form.agent == "codex") {
            CodexImportSection(
                state = state.codexImport,
                isDisabled = locked,
                onChooseHistory = onCodexImportChoose,
                onClear = onCodexImportClear,
            )
        }
        if (form.agent == "pi") {
            PiImportActions(
                state = state.piImport,
                isDisabled = locked,
                onChooseHistory = onPiImportChoose,
                onClear = onPiImportClear,
            )
        }
        // Claude, Cursor, OpenCode and DSH: the one generic strip, each in its own words.
        if (LocalImportFlavor.of(form.agent) != null) {
            state.localImport.words?.let { words ->
                LocalImportActions(
                    section = state.localImport,
                    words = words,
                    isDisabled = locked,
                    onChooseHistory = onLocalImportChoose,
                    onClear = onLocalImportClear,
                )
            }
        }

        val pickersEnabled = !state.isSpawning
        when (form.agent) {
            "agy" -> if (state.agy != AgyUi.Hidden) AgyRow(state.agy, pickersEnabled, onModelSelected, onRetryAgyModels)
            "opencode" -> if (state.opencode != OpencodeUi.Hidden) OpencodeRow(state.opencode, pickersEnabled, onModelSelected, onRetryOpencodeModels)
            "cursor" -> CursorRows(state.cursor, pickersEnabled, onModelSelected, onCursorBaseSelected, onCursorVariantSelected)
            else -> state.modelOptions?.let { options ->
                // The chosen model cannot be used now (web `chosenModelOutOfReach`): said under the select, before
                // whatever else the model row has to say.
                val outOfReach = state.modelOutOfReach?.let { reason ->
                    stringResource(R.string.new_session_model_out_of_reach, modelUnavailableReason(context, reason))
                }
                // A failed list locks the select of every agent but dsh and Claude (web `NewSession`: their
                // selects are disabled only while the list loads). For those two the page says the list could
                // not be read, and the pick can still be changed — back to Default — which is what the hub asks
                // for when it refuses a create on a model of the catalog it could not place.
                val failedListLocks = state.modelsError != null && form.agent != "claude" && form.agent != "dsh"
                SelectRow(
                    label = stringResource(R.string.new_session_model),
                    options = options,
                    selected = form.model,
                    enabled = !locked && !state.modelsLoading && !failedListLocks,
                    onSelect = onModelSelected,
                    error = outOfReach ?: state.modelsError,
                    modifier = Modifier.testTag("new-session-model"),
                )
            }
        }
        // The web has one effort field for every flavor, `(optional)`; the app keeps its two lists under that one label.
        state.effortOptions?.let { options ->
            SelectRow(
                label = stringResource(R.string.new_session_effort),
                options = options,
                selected = form.effort,
                enabled = !locked,
                onSelect = onEffortSelected,
                optional = true,
                modifier = Modifier.testTag("new-session-effort"),
            )
        }
        state.reasoningEffortOptions?.let { options ->
            SelectRow(
                label = stringResource(R.string.new_session_effort),
                options = options,
                selected = form.modelReasoningEffort,
                enabled = !locked && !state.modelsLoading,
                onSelect = onReasoningEffortSelected,
                optional = true,
                modifier = Modifier.testTag("new-session-reasoning-effort"),
            )
        }
        when (val permission = state.permission) {
            is PermissionUi.NativeSelect -> SelectRow(
                label = stringResource(R.string.new_session_permission_mode),
                options = permission.options,
                selected = form.permissionMode,
                enabled = !locked,
                onSelect = onPermissionModeSelected,
                note = permission.hint,
                modifier = Modifier.testTag("new-session-permission"),
            )
            is PermissionUi.YoloToggle -> YoloRow(state, onYoloToggle)
            PermissionUi.Managed -> FormRow(modifier = Modifier.testTag("new-session-permission")) {
                FieldLabel(stringResource(R.string.new_session_permission_mode))
                Column(verticalArrangement = Arrangement.spacedBy(2.dp)) {
                    Text(stringResource(R.string.new_session_permission_managed), style = MaterialTheme.typography.bodyMedium, color = tokens.fg)
                    Text(stringResource(R.string.new_session_permission_managed_desc), style = small, color = tokens.hint)
                }
            }
        }
        if (state.showCollaborationMode) {
            SelectRow(
                label = stringResource(R.string.new_session_collaboration_mode),
                options = state.collaborationModeOptions,
                selected = form.collaborationMode,
                enabled = !locked,
                onSelect = onCollaborationModeSelected,
                optional = true,
                modifier = Modifier.testTag("new-session-collaboration"),
            )
        }
        if (state.showCopilotAgentMode) {
            SelectRow(
                label = stringResource(R.string.new_session_copilot_agent_mode),
                options = state.copilotAgentModeOptions,
                selected = form.copilotAgentMode,
                enabled = !locked,
                onSelect = onCopilotAgentModeSelected,
            )
        }
        if (state.showFastMode) {
            SelectRow(
                label = stringResource(R.string.new_session_fast_mode),
                options = listOf(
                    OptionItem("standard", stringResource(R.string.new_session_fast_mode_standard)),
                    OptionItem("fast", stringResource(R.string.new_session_fast_mode_fast)),
                ),
                selected = form.serviceTier,
                enabled = !locked,
                onSelect = onServiceTierSelected,
                optional = true,
            )
        }
        state.spawnError?.let { error ->
            NoteRow { Text(error, style = MaterialTheme.typography.bodyMedium, color = HapiPalette.red600) }
        }
        ActionRow(state, onCreate, onCancel)
    }
}

// ----------------------------------------------------------------- the frame --

/**
 * One row of the form — a child of the web's `divide-y` column: 12px in on the
 * left and 10 on the right (`px-3`, cut to `pr-[10px]`), [top] and [bottom] of
 * padding round its parts, [gap] between them, and a hairline under it unless
 * it is the last (`divider`).
 */
@Composable
internal fun FormRow(
    modifier: Modifier = Modifier,
    top: Dp = 12.dp,
    bottom: Dp = 12.dp,
    gap: Dp = 6.dp,
    divider: Boolean = true,
    content: @Composable ColumnScope.() -> Unit,
) {
    val tokens = MaterialTheme.hapiTokens
    Column(modifier.fillMaxWidth()) {
        Column(
            Modifier.fillMaxWidth().padding(start = 12.dp, end = 10.dp, top = top, bottom = bottom),
            verticalArrangement = Arrangement.spacedBy(gap),
            content = content,
        )
        if (divider) HorizontalDivider(thickness = 1.dp, color = tokens.divider)
    }
}

/** A row that is one line the page has to say (`px-3 py-2`: 8 above and under a 12px line). */
@Composable
private fun NoteRow(modifier: Modifier = Modifier, content: @Composable ColumnScope.() -> Unit) =
    FormRow(modifier = modifier, top = 8.dp, bottom = 8.dp, content = content)

/** The label over a control: `text-xs font-medium text-[var(--app-hint)]`, with `(optional)` in the normal weight after it where the web has it. */
@Composable
private fun FieldLabel(text: String, modifier: Modifier = Modifier, optional: String? = null) {
    val style = MaterialTheme.typography.bodySmall.copy(fontWeight = FontWeight.Medium)
    val color = MaterialTheme.hapiTokens.hint
    if (optional == null) {
        Text(text = text, modifier = modifier, style = style, color = color)
    } else {
        Text(
            text = buildAnnotatedString {
                append(text)
                append(' ')
                withStyle(SpanStyle(fontWeight = FontWeight.Normal)) {
                    append('(')
                    append(optional)
                    append(')')
                }
            },
            modifier = modifier,
            style = style,
            color = color,
        )
    }
}

/**
 * The web's select as the page shows it closed (`SelectControl`: `appearance-none pr-10` with a 16px chevron
 * 12px from the end, `text-sm`, a hairline round the page's colour, at half strength while disabled): 38px
 * tall — [cornerRadius] 8 and the text 12px in, or the machine's own 6 and 8. What it shows is the chosen
 * row's label, else the first row's (as a native select does), else [fallback].
 */
@Composable
private fun SelectField(
    text: String,
    enabled: Boolean,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
    cornerRadius: Dp = 8.dp,
    paddingStart: Dp = 12.dp,
) {
    val tokens = MaterialTheme.hapiTokens
    val shape = RoundedCornerShape(cornerRadius)
    Box(
        modifier
            .fillMaxWidth()
            .height(38.dp)
            .alpha(if (enabled) 1f else 0.5f)
            .clip(shape)
            .background(tokens.bg, shape)
            .border(1.dp, tokens.border, shape)
            .clickable(enabled = enabled, role = Role.DropdownList, onClick = onClick),
    ) {
        Box(
            Modifier.fillMaxSize().padding(start = paddingStart + 1.dp, end = 41.dp),
            contentAlignment = Alignment.CenterStart,
        ) {
            Text(text = text, style = MaterialTheme.typography.bodyMedium, color = tokens.fg, maxLines = 1, overflow = TextOverflow.Ellipsis)
        }
        Icon(
            imageVector = HapiIcons.ChevronDown,
            contentDescription = null,
            tint = tokens.fg,
            modifier = Modifier.align(Alignment.CenterEnd).padding(end = 12.dp).size(16.dp).testTag("new-session-chevron"),
        )
    }
}

/** A select with its rows: the field, and under it — centered, 4px below, as a view menu — the rows with a mark by the chosen one. */
@Composable
private fun FormSelect(
    options: List<OptionItem>,
    selected: String,
    enabled: Boolean,
    onSelect: (String) -> Unit,
    modifier: Modifier = Modifier,
    fallback: String = "",
    cornerRadius: Dp = 8.dp,
    paddingStart: Dp = 12.dp,
) {
    var expanded by remember { mutableStateOf(false) }
    val context = LocalContext.current
    val text = (options.firstOrNull { it.value == selected } ?: options.firstOrNull())?.label ?: fallback
    Box(modifier) {
        SelectField(
            text = text,
            enabled = enabled,
            onClick = { expanded = true },
            cornerRadius = cornerRadius,
            paddingStart = paddingStart,
            modifier = Modifier.testTag("new-session-select"),
        )
        // P7c: the rows come up as a centred dialog — the form's own pickers
        // are the same choice list as every other picker in the app.
        if (expanded && enabled) {
            HapiChoiceDialog(onDismissRequest = { expanded = false }, tag = "new-session-select-menu") {
                options.forEachIndexed { index, option ->
                    // A list the hub's catalog answered names each model's gateway (web `<optgroup>`): the name heads its rows.
                    val group = option.group
                    if (group != null && group != options.getOrNull(index - 1)?.group) {
                        HapiMenuHeading(group)
                    }
                    // A row that cannot be picked says why in its label, as the web's `label (reason)`.
                    val reason = if (option.enabled) null else modelUnavailableReason(context, option.unavailableReason)
                    HapiMenuItem(
                        text = { Text(if (reason != null) "${option.label} ($reason)" else option.label) },
                        onClick = {
                            expanded = false
                            onSelect(option.value)
                        },
                        checked = option.value == selected,
                        enabled = option.enabled,
                    )
                }
            }
        }
    }
}

/** A row with a label over a select (web `ModelSelector`, `EffortField`, `PermissionField`…), and what it has to say under it. */
@Composable
private fun SelectRow(
    label: String,
    options: List<OptionItem>,
    selected: String,
    enabled: Boolean,
    onSelect: (String) -> Unit,
    modifier: Modifier = Modifier,
    optional: Boolean = false,
    error: String? = null,
    note: String? = null,
) = FormRow(modifier = modifier) {
    FieldLabel(label, Modifier.testTag("new-session-label"), if (optional) stringResource(R.string.new_session_model_optional) else null)
    FormSelect(options = options, selected = selected, enabled = enabled, onSelect = onSelect)
    error?.let { Text(it, style = MaterialTheme.typography.bodySmall, color = HapiPalette.red600) }
    note?.let { Text(it, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.hapiTokens.hint) }
}

/**
 * A small button of the form on the subtle ground inside a hairline, `text-xs`
 * in the page's colour (`rounded-md border border-[var(--app-border)]
 * bg-[var(--app-subtle-bg)]`): 30px with `py-1.5` (a strip's Choose history),
 * 38px with `py-2` (Browse), at half strength while disabled.
 */
@Composable
internal fun SubtleButton(
    label: String,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
    enabled: Boolean = true,
    height: Dp = 30.dp,
    leading: (@Composable () -> Unit)? = null,
) {
    val tokens = MaterialTheme.hapiTokens
    val shape = RoundedCornerShape(6.dp)
    Row(
        modifier
            .height(height)
            .alpha(if (enabled) 1f else 0.5f)
            .clip(shape)
            .background(tokens.subtleBg, shape)
            .border(1.dp, tokens.border, shape)
            .clickable(enabled = enabled, role = Role.Button, onClick = onClick)
            .semantics(mergeDescendants = true) {}
            // The hairline is part of the height: 1px of it, then the padding.
            .padding(horizontal = 9.dp, vertical = (height - 18.dp) / 2),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(4.dp),
    ) {
        leading?.invoke()
        Text(text = label, style = MaterialTheme.typography.bodySmall, color = tokens.fg, maxLines = 1)
    }
}

/** A word in a box of its own, as the model pickers' Retry (`self-start rounded border px-2 py-1 text-xs` in the link colour: 26px). */
@Composable
private fun OutlineWordButton(label: String, onClick: () -> Unit, enabled: Boolean) {
    val tokens = MaterialTheme.hapiTokens
    val shape = RoundedCornerShape(4.dp)
    Box(
        Modifier
            .alpha(if (enabled) 1f else 0.5f)
            .clip(shape)
            .border(1.dp, tokens.divider, shape)
            .clickable(enabled = enabled, role = Role.Button, onClick = onClick)
            .semantics(mergeDescendants = true) {}
            .padding(horizontal = 9.dp, vertical = 5.dp),
    ) {
        Text(text = label, style = MaterialTheme.typography.bodySmall, color = tokens.link)
    }
}

/**
 * The page's radio as Chrome draws it (`<input type="radio">` at 16px text,
 * `accent-[var(--app-link)]`): 13px, a 1px ring — the accent when chosen, a
 * mid grey when not — round a dot of the accent, on the canvas in a light
 * theme and on Chrome's own dark grey in a dark one.
 */
@Composable
private fun WebRadio(selected: Boolean, modifier: Modifier = Modifier) {
    val tokens = MaterialTheme.hapiTokens
    val dark = tokens.isDark
    Box(
        modifier
            .testTag("new-session-radio")
            .size(13.dp)
            .border(1.dp, if (selected) tokens.link else if (dark) Color(0xFF858585) else Color(0xFF767676), CircleShape)
            .background(if (dark) Color(0xFF3B3B3B) else tokens.bg, CircleShape),
        contentAlignment = Alignment.Center,
    ) {
        if (selected) Box(Modifier.size(7.8.dp).background(tokens.link, CircleShape))
    }
}

// ------------------------------------------------------------------ the rows --

/** The machine (`MachineSelector`): the web's option label, and a row under the selector while the runner's last spawn failed. */
@Composable
private fun MachineRow(state: NewSessionUiState, onMachineSelected: (String) -> Unit) {
    val updateRequired = stringResource(R.string.new_session_runner_update_required)
    FormRow(modifier = Modifier.testTag("new-session-machine")) {
        FieldLabel(stringResource(R.string.new_session_machine))
        FormSelect(
            options = state.machines.map { machine ->
                OptionItem(machine.id, if (machine.needsUpdate) "${machine.label} · $updateRequired" else machine.label)
            },
            selected = state.form.machineId.orEmpty(),
            enabled = !state.formLocked && state.machines.isNotEmpty(),
            onSelect = onMachineSelected,
            fallback = stringResource(if (state.machinesLoading) R.string.new_session_machines_loading else R.string.new_session_no_machines),
            cornerRadius = 6.dp,
            paddingStart = 8.dp,
        )
    }
}

/** The directory (`DirectorySection`): the input with Browse at its end, the recent paths as chips, and what became of the path. */
@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun DirectoryRow(
    state: NewSessionUiState,
    onDirectoryChange: (String) -> Unit,
    onSuggestionPicked: (String) -> Unit,
    onRecentPathPicked: (String) -> Unit,
    onBrowseDirectory: () -> Unit,
) {
    val tokens = MaterialTheme.hapiTokens
    val enabled = !state.formLocked
    val directoryLabel = stringResource(R.string.new_session_directory)
    val directory = rememberTypedText(state.form.directory, onDirectoryChange)
    FormRow(modifier = Modifier.testTag("new-session-directory")) {
        FieldLabel(directoryLabel)
        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            BoxWithConstraints(Modifier.weight(1f)) {
                // `w-full rounded-md border p-2 text-sm`: 38px; the focus is a 2px ring in the link colour round the hairline.
                HapiTextField(
                    value = directory.text,
                    onValueChange = directory::typed,
                    enabled = enabled,
                    placeholder = stringResource(R.string.new_session_directory_placeholder),
                    label = directoryLabel,
                    tag = "new-session-directory-field",
                    onDone = {},
                    onEscape = {},
                    modifier = Modifier.fillMaxWidth(),
                    size = HapiTextFieldSize.Roomy,
                    focusRing = true,
                    ringKeepsBorder = true,
                    cornerRadius = 6.dp,
                    keyboardOptions = FORM_TEXT,
                )
                // The page's autocomplete: a floating panel under the field, its rows `px-3 py-2 text-sm` medium.
                if (state.suggestions.isNotEmpty()) {
                    HapiDropdownMenu(expanded = true, onDismissRequest = {}, modifier = Modifier.width(maxWidth)) {
                        state.suggestions.forEach { suggestion ->
                            Text(
                                text = suggestion,
                                style = MaterialTheme.typography.bodyMedium.copy(fontWeight = FontWeight.Medium),
                                color = tokens.fg,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .clickable { onSuggestionPicked(suggestion) }
                                    .padding(horizontal = 12.dp, vertical = 8.dp),
                            )
                        }
                    }
                }
            }
            SubtleButton(
                label = stringResource(R.string.new_session_browse),
                onClick = onBrowseDirectory,
                enabled = enabled,
                height = 38.dp,
                leading = { Icon(imageVector = HapiIcons.Folder, contentDescription = null, tint = tokens.fg, modifier = Modifier.size(14.dp)) },
                modifier = Modifier.testTag("new-session-browse"),
            )
        }
        if (state.recentPaths.isNotEmpty()) {
            // `mt-1`, the caption, then the chips 4px under it (`gap-1` all round the page's caption).
            Column(Modifier.fillMaxWidth().padding(top = 4.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                Text(stringResource(R.string.new_session_recent_paths), style = MaterialTheme.typography.bodySmall, color = tokens.hint)
                FlowRow(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(4.dp)) {
                    state.recentPaths.forEach { path ->
                        RecentPathChip(
                            text = SessionDirectoryGroups.pathDisplayName(path),
                            enabled = enabled,
                            onClick = { onRecentPathPicked(path) },
                        )
                    }
                }
            }
        }
        state.directoryStatus?.let { status ->
            Box(Modifier.fillMaxWidth().padding(top = 4.dp)) { DirectoryStatus(status) }
        }
    }
}

/** A recent path (`rounded bg-[var(--app-subtle-bg)] px-2 py-1 text-xs truncate max-w-[200px]`): 24px, shown as its last two segments. */
@Composable
private fun RecentPathChip(text: String, enabled: Boolean, onClick: () -> Unit) {
    val tokens = MaterialTheme.hapiTokens
    val shape = RoundedCornerShape(4.dp)
    Box(
        Modifier
            .height(24.dp)
            .widthIn(max = 200.dp)
            .alpha(if (enabled) 1f else 0.5f)
            .clip(shape)
            .background(tokens.subtleBg, shape)
            .clickable(enabled = enabled, onClick = onClick)
            .semantics(mergeDescendants = true) {}
            .padding(horizontal = 8.dp),
        contentAlignment = Alignment.Center,
    ) {
        Text(text = text, style = MaterialTheme.typography.bodySmall, color = tokens.fg, maxLines = 1, softWrap = false, overflow = TextOverflow.Ellipsis)
    }
}

/**
 * What became of the path (`mt-1 rounded-md px-2 py-1 text-xs`): red on the
 * web's `red-50` (`red-900` at a fifth in a dark theme) when it cannot be used,
 * the hint colour on a tenth of amber when the session will have to create it.
 */
@Composable
private fun DirectoryStatus(status: DirectoryStatusUi, modifier: Modifier = Modifier) {
    val tokens = MaterialTheme.hapiTokens
    val dark = tokens.isDark
    val shape = RoundedCornerShape(6.dp)
    Box(
        modifier
            .fillMaxWidth()
            .clip(shape)
            .background(
                if (status.isError) {
                    if (dark) HapiPalette.red900.copy(alpha = 0.2f) else HapiPalette.red50
                } else {
                    HapiPalette.amber500.copy(alpha = 0.1f)
                },
                shape,
            )
            .testTag("new-session-directory-status")
            .padding(horizontal = 8.dp, vertical = 4.dp),
    ) {
        Text(
            text = status.message,
            style = MaterialTheme.typography.bodySmall,
            color = when {
                !status.isError -> tokens.hint
                dark -> HapiPalette.red400
                else -> HapiPalette.red600
            },
        )
    }
}

/** The session type (`SessionTypeSelector`): Simple, then Worktree — its name's field once it is chosen. */
@Composable
private fun SessionTypeRow(
    state: NewSessionUiState,
    onSessionTypeChange: (String) -> Unit,
    onWorktreeNameChange: (String) -> Unit,
) {
    val tokens = MaterialTheme.hapiTokens
    val enabled = !state.formLocked
    val worktree = state.form.sessionType == SESSION_TYPE_WORKTREE
    val worktreeNameLabel = stringResource(R.string.new_session_worktree_name)
    val worktreeName = rememberTypedText(state.form.worktreeName, onWorktreeNameChange)
    FormRow(modifier = Modifier.testTag("new-session-type")) {
        FieldLabel(stringResource(R.string.new_session_type))
        // `flex items-center gap-2 cursor-pointer min-h-[34px]`: the radio, the name, then its description, each 8px on.
        Row(
            Modifier
                .fillMaxWidth()
                .heightIn(min = 34.dp)
                .selectable(selected = !worktree, enabled = enabled, role = Role.RadioButton, onClick = { onSessionTypeChange(SESSION_TYPE_SIMPLE) })
                .semantics(mergeDescendants = true) {},
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            WebRadio(selected = !worktree)
            Text(stringResource(R.string.new_session_type_simple), style = MaterialTheme.typography.bodyMedium, color = tokens.fg)
            Text(stringResource(R.string.new_session_type_simple_desc), style = MaterialTheme.typography.bodySmall, color = tokens.hint)
        }
        if (worktree) {
            Row(
                Modifier.fillMaxWidth().heightIn(min = 34.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Box(
                    Modifier
                        .selectable(selected = true, enabled = enabled, role = Role.RadioButton, onClick = {})
                        .semantics(mergeDescendants = true) {},
                ) {
                    WebRadio(selected = true)
                }
                // `w-full rounded-md border px-2 py-1 text-sm`: 30px, its focus a 2px ring round the hairline.
                Column(Modifier.weight(1f)) {
                    HapiTextField(
                        value = worktreeName.text,
                        onValueChange = worktreeName::typed,
                        enabled = enabled,
                        placeholder = stringResource(R.string.new_session_worktree_name_placeholder),
                        label = worktreeNameLabel,
                        tag = "new-session-worktree-name",
                        onDone = {},
                        onEscape = {},
                        modifier = Modifier.fillMaxWidth(),
                        size = HapiTextFieldSize.Compact,
                        focusRing = true,
                        ringKeepsBorder = true,
                        cornerRadius = 6.dp,
                        keyboardOptions = FORM_TEXT,
                    )
                    // The app's own check of the name (the runner slugs it): said under the field.
                    state.worktreeNameError?.let { error ->
                        Text(error, style = MaterialTheme.typography.bodySmall, color = HapiPalette.red600, modifier = Modifier.padding(top = 4.dp))
                    }
                }
            }
        } else {
            // The name stands for the row: a touch anywhere on it picks Worktree, as one anywhere on Simple's row picks Simple.
            Row(
                Modifier
                    .fillMaxWidth()
                    .heightIn(min = 34.dp)
                    .selectable(selected = false, enabled = enabled, role = Role.RadioButton, onClick = { onSessionTypeChange(SESSION_TYPE_WORKTREE) })
                    .semantics(mergeDescendants = true) {},
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                WebRadio(selected = false)
                // The name and its description on one line, each vertically centred (`ml-2` between them). They are
                // two flex items that give way in proportion to how long they are (`flex-shrink: 1`): measured as
                // they would each be on one line, the line is shared in that proportion — so in Chinese the
                // three-character name is broken over two lines beside a description of two, as on the web.
                val nameText = stringResource(R.string.new_session_type_worktree)
                val descriptionText = stringResource(R.string.new_session_type_worktree_desc)
                val nameStyle = MaterialTheme.typography.bodyMedium
                val descriptionStyle = MaterialTheme.typography.bodySmall
                val measurer = rememberTextMeasurer()
                val density = LocalDensity.current
                BoxWithConstraints(Modifier.weight(1f)) {
                    val room = maxWidth
                    // Both give way in proportion to how long they are, the name no further than its least
                    // unbreakable piece (a word stays whole; a Chinese name may be broken between its characters).
                    val (namePx, descriptionPx) = remember(nameText, descriptionText, nameStyle, descriptionStyle, room, density) {
                        with(density) {
                            val base = measurer.measure(AnnotatedString(nameText), nameStyle).size.width
                            val description = measurer.measure(AnnotatedString(descriptionText), descriptionStyle).size.width
                            val pieces = if (nameText.any { it.code > 0x2E7F }) nameText.map { it.toString() } else nameText.split(' ')
                        val least = pieces.maxOf { measurer.measure(AnnotatedString(it), nameStyle).size.width }
                            val gap = 8.dp.roundToPx()
                            val available = room.roundToPx() - gap
                            val name = if (base + description <= available) {
                                base
                            } else {
                                maxOf(least, base - base * (base + description - available) / (base + description))
                            }
                            name to (available - name + gap)
                        }
                    }
                    Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                        Text(nameText, style = nameStyle, color = tokens.fg, modifier = Modifier.width(with(density) { namePx.toDp() }))
                        Text(
                            text = descriptionText,
                            style = descriptionStyle,
                            color = tokens.hint,
                            modifier = Modifier.width(with(density) { descriptionPx.toDp() }).padding(start = 8.dp),
                        )
                    }
                }
            }
        }
    }
}

/**
 * What a text field of the form shows while it is typed into. The form keeps
 * its values in the view model and they come back through its flows — a hop
 * later than the keystroke — and a text field bound to a value that lags is
 * reset to the older one on the recompositions in between: letters typed fast
 * were dropped or set down after what followed them ("/data/github/missing-repo"
 * came out as "/data/githu/missing-repob"; 2026-12-04, on the emulator, with
 * the signed build). So the field keeps its own copy, set as each key lands,
 * and takes the form's value only when the form changed it from elsewhere (a
 * path picked, a draft restored, a history's directory): the form's echo of
 * what was typed is not that (the search field of the list does the same).
 */
private class TypedText(initial: String, private val onValueChange: (String) -> Unit) {
    var text by mutableStateOf(initial)
        private set

    /** What was typed and the form has not echoed yet, oldest first. */
    private val unanswered = ArrayDeque<String>()

    fun typed(value: String) {
        text = value
        unanswered.addLast(value)
        onValueChange(value)
    }

    /** The form's value as it came back. */
    fun answered(formValue: String) {
        val echo = unanswered.indexOf(formValue)
        if (echo >= 0) {
            repeat(echo + 1) { unanswered.removeFirst() }
            return
        }
        unanswered.clear()
        if (formValue != text) text = formValue
    }
}

@Composable
private fun rememberTypedText(formValue: String, onValueChange: (String) -> Unit): TypedText {
    // The copy outlives the composable's recompositions; a new callback of a later one is the one called.
    val latest = rememberUpdatedState(onValueChange)
    val typed = remember { TypedText(formValue) { latest.value(it) } }
    LaunchedEffect(formValue) { typed.answered(formValue) }
    return typed
}

/** A path or a branch name is typed as it is: no capitals of the keyboard's own, nothing "corrected" (the web's input has neither). */
private val FORM_TEXT = KeyboardOptions(capitalization = KeyboardCapitalization.None, autoCorrectEnabled = false, imeAction = ImeAction.Done)

/**
 * The agents (`AgentSelector`): one radio per installed agent — its icon and
 * its name — 12px apart on a line and 8 between lines; the ones the machine
 * does not have stay behind **More Agents** and, shown, are at 70% with why.
 */
@Composable
private fun AgentRow(state: NewSessionUiState, onAgentSelected: (String) -> Unit) {
    var showUnavailable by rememberSaveable { mutableStateOf(false) }
    val enabled = !state.formLocked
    FormRow(modifier = Modifier.testTag("new-session-agent")) {
        FieldLabel(stringResource(R.string.new_session_agent))
        AgentLines {
            state.agents.forEach { agent ->
                AgentOption(
                    value = agent.value,
                    label = agent.label,
                    reason = null,
                    selected = state.form.agent == agent.value,
                    enabled = enabled,
                    onClick = { onAgentSelected(agent.value) },
                )
            }
            val others = state.unavailableAgents
            if (others.isNotEmpty()) {
                MoreAgentsButton(
                    expanded = showUnavailable,
                    enabled = enabled,
                    onClick = { showUnavailable = !showUnavailable },
                )
            }
            if (showUnavailable) {
                others.forEach { agent ->
                    AgentOption(
                        value = agent.value,
                        label = agent.label,
                        reason = stringResource(
                            if (agent.invalidConfiguration) R.string.new_session_agent_reason_invalid_configuration else R.string.new_session_agent_reason_not_found,
                        ),
                        selected = false,
                        enabled = false,
                        onClick = {},
                    )
                }
            }
        }
    }
}

/**
 * The agents' lines, as CSS `flex-wrap` lays them out: every item at the
 * width it asks for on a line of its own — it is not squeezed into what is
 * left of a line, as Compose's `FlowRow` squeezes it — a new line when the
 * next one does not fit, 12px between the items of a line and 8 between the
 * lines; and every item of a line is centred in it, as the web's stretched
 * one (`align-items: stretch`) has its content.
 */
@Composable
private fun AgentLines(modifier: Modifier = Modifier, content: @Composable () -> Unit) {
    Layout(content = content, modifier = modifier) { measurables, constraints ->
        val across = 12.dp.roundToPx()
        val down = 8.dp.roundToPx()
        val width = constraints.maxWidth
        val asked = measurables.map { it.measure(Constraints(maxWidth = width)) }
        val lines = mutableListOf<MutableList<Int>>()
        var line = mutableListOf<Int>()
        var used = 0
        for (index in asked.indices) {
            val itemWidth = asked[index].width
            if (line.isNotEmpty() && used + across + itemWidth > width) {
                lines += line
                line = mutableListOf()
                used = 0
            }
            line += index
            used += (if (line.size > 1) across else 0) + itemWidth
        }
        lines += line
        // Where every item goes: at its line's start, and centred in the line (each item is measured once, as
        // Compose's layout has it — it is put where a stretched one would have its content).
        val places = ArrayList<Triple<Placeable, Int, Int>>(asked.size)
        var top = 0
        for (item in lines) {
            // Nothing to lay out (the check still running, or failed): an empty line is no line.
            val height = item.maxOfOrNull { asked[it].height } ?: continue
            var start = 0
            for (index in item) {
                val placeable = asked[index]
                places += Triple(placeable, start, top + (height - placeable.height) / 2)
                start += placeable.width + across
            }
            top += height + down
        }
        layout(width, (top - down).coerceAtLeast(0)) {
            places.forEach { (placeable, x, y) -> placeable.placeRelative(x, y) }
        }
    }
}

/** One agent: `flex items-center gap-1.5` — the radio, a 16px icon, the name at 14/20 and, when it cannot be chosen, `(why)` at 12/16. */
@Composable
private fun AgentOption(
    value: String,
    label: String,
    reason: String?,
    selected: Boolean,
    enabled: Boolean,
    onClick: () -> Unit,
) {
    val tokens = MaterialTheme.hapiTokens
    Row(
        Modifier
            .alpha(if (reason == null) 1f else 0.7f)
            .selectable(selected = selected, enabled = enabled && reason == null, role = Role.RadioButton, onClick = onClick)
            .semantics(mergeDescendants = true) {},
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        WebRadio(selected = selected)
        AgentFlavorIcon(flavor = value, modifier = Modifier.size(16.dp))
        Text(text = label, style = MaterialTheme.typography.bodyMedium, color = tokens.fg)
        if (reason != null) Text(text = "($reason)", style = MaterialTheme.typography.bodySmall, color = tokens.hint)
    }
}

/** **More Agents** / **Hide other Agents** (`rounded-md border px-2 py-1 text-xs` in the link colour, a 14px chevron that turns over when open: 26px). */
@Composable
private fun MoreAgentsButton(expanded: Boolean, enabled: Boolean, onClick: () -> Unit) {
    val tokens = MaterialTheme.hapiTokens
    val shape = RoundedCornerShape(6.dp)
    Row(
        Modifier
            .testTag("new-session-more-agents")
            .height(26.dp)
            .alpha(if (enabled) 1f else 0.5f)
            .clip(shape)
            .border(1.dp, tokens.border, shape)
            .clickable(enabled = enabled, role = Role.Button, onClick = onClick)
            .semantics(mergeDescendants = true) {}
            .padding(horizontal = 9.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(4.dp),
    ) {
        Icon(
            imageVector = HapiIcons.ChevronDown,
            contentDescription = null,
            tint = tokens.link,
            modifier = Modifier.size(14.dp).rotate(if (expanded) 180f else 0f),
        )
        Text(
            text = stringResource(if (expanded) R.string.new_session_hide_other_agents else R.string.new_session_more_agents),
            style = MaterialTheme.typography.bodySmall,
            color = tokens.link,
        )
    }
}

// ---------------------------------------------------------- the model pickers --

/** Antigravity's models (web `AgyModelSelector`): asked for, refused, none, or the list. */
@Composable
private fun AgyRow(
    agy: AgyUi,
    enabled: Boolean,
    onModelSelected: (String) -> Unit,
    onRetry: () -> Unit,
) {
    val tokens = MaterialTheme.hapiTokens
    val small = MaterialTheme.typography.bodySmall
    val authRequired = stringResource(R.string.new_session_agy_auth_required)
    val authHint = stringResource(R.string.new_session_agy_auth_hint)
    val fetching = stringResource(R.string.new_session_agy_fetching_models)
    FormRow(gap = 8.dp, modifier = Modifier.testTag("new-session-model")) {
        FieldLabel(stringResource(R.string.new_session_model), optional = stringResource(R.string.new_session_model_optional))
        when (agy) {
            AgyUi.Hidden -> Unit
            AgyUi.Loading -> Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                // `h-3 w-3`: a 12px spinner.
                PageSpinner(tint = tokens.link, modifier = Modifier.size(12.dp))
                Text(text = fetching, style = small, color = tokens.hint)
            }
            is AgyUi.Error -> {
                Text(text = "$authRequired: ${agy.message}", style = small, color = HapiPalette.red600)
                Text(text = authHint, style = small, color = tokens.hint)
                OutlineWordButton(label = if (agy.fetching) fetching else stringResource(R.string.new_session_retry), onClick = onRetry, enabled = !agy.fetching)
            }
            AgyUi.NoModels -> Text(stringResource(R.string.new_session_agy_no_models), style = small, color = tokens.hint)
            is AgyUi.Ready -> {
                agy.warning?.let { warning ->
                    // A usable list over a sign-in check that failed (`text-amber-600`).
                    Text(text = "$authRequired: $warning", style = small, color = HapiPalette.amber600)
                    Text(text = authHint, style = small, color = tokens.hint)
                    OutlineWordButton(label = if (agy.fetching) fetching else stringResource(R.string.new_session_retry), onClick = onRetry, enabled = !agy.fetching)
                }
                FormSelect(options = agy.options, selected = agy.selected, enabled = enabled, onSelect = onModelSelected)
            }
        }
    }
}

/** OpenCode's models for the directory (web `OpencodeModelSelector`): four pulsing rows while it asks, the failure with Retry, nothing found, or the list. */
@Composable
private fun OpencodeRow(
    opencode: OpencodeUi,
    enabled: Boolean,
    onModelSelected: (String) -> Unit,
    onRetry: () -> Unit,
) {
    val tokens = MaterialTheme.hapiTokens
    val small = MaterialTheme.typography.bodySmall
    FormRow(gap = 8.dp, modifier = Modifier.testTag("new-session-model")) {
        FieldLabel(stringResource(R.string.new_session_model), optional = stringResource(R.string.new_session_model_optional))
        when (opencode) {
            OpencodeUi.Hidden -> Unit
            OpencodeUi.Loading -> {
                Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    PageSpinner(tint = tokens.link, modifier = Modifier.size(12.dp))
                    Text(stringResource(R.string.new_session_opencode_loading), style = small, color = tokens.hint)
                }
                // `h-7 w-full animate-pulse rounded bg-[var(--app-secondary-bg)]`, 6px apart.
                Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                    repeat(4) {
                        Box(Modifier.fillMaxWidth().height(28.dp).clip(RoundedCornerShape(4.dp)).background(tokens.secondaryBg))
                    }
                }
            }
            is OpencodeUi.Error -> {
                Text(text = opencode.message, style = small, color = HapiPalette.red600)
                OutlineWordButton(label = stringResource(R.string.new_session_retry), onClick = onRetry, enabled = true)
            }
            OpencodeUi.Empty -> Text(stringResource(R.string.new_session_opencode_empty), style = small, color = tokens.hint)
            is OpencodeUi.Ready -> FormSelect(options = opencode.options, selected = opencode.selected, enabled = enabled, onSelect = onModelSelected)
        }
    }
}

/** Cursor's models (web `ModelSelector` twice — base, then variant — and the line that says there are none yet). */
@Composable
private fun CursorRows(
    cursor: CursorUi,
    enabled: Boolean,
    onModelSelected: (String) -> Unit,
    onBaseSelected: (String) -> Unit,
    onVariantSelected: (String) -> Unit,
) {
    val tokens = MaterialTheme.hapiTokens
    when (cursor) {
        CursorUi.Hidden -> Unit
        CursorUi.Loading -> SelectRow(
            label = stringResource(R.string.new_session_model),
            options = emptyList(),
            selected = "",
            enabled = false,
            onSelect = onModelSelected,
            modifier = Modifier.testTag("new-session-model"),
        )
        is CursorUi.Error -> SelectRow(
            label = stringResource(R.string.new_session_model),
            options = emptyList(),
            selected = "",
            enabled = false,
            onSelect = onModelSelected,
            error = cursor.message,
            modifier = Modifier.testTag("new-session-model"),
        )
        is CursorUi.Ready -> {
            SelectRow(
                label = stringResource(R.string.new_session_model),
                options = cursor.modelOptions,
                selected = cursor.selectedModel,
                enabled = enabled,
                onSelect = if (cursor.mode == CursorModels.PickerMode.DUAL) onBaseSelected else onModelSelected,
                modifier = Modifier.testTag("new-session-model"),
            )
            if (cursor.showVariantPicker) {
                SelectRow(
                    label = stringResource(R.string.new_session_variant),
                    options = cursor.variantOptions,
                    selected = cursor.selectedVariant,
                    enabled = enabled,
                    onSelect = onVariantSelected,
                )
            }
            if (cursor.unavailable) {
                // `px-3 pb-3 text-xs text-[var(--app-hint)]`: the line right under the select, 12px above the next.
                FormRow(top = 0.dp) {
                    Text(stringResource(R.string.new_session_cursor_unavailable), style = MaterialTheme.typography.bodySmall, color = tokens.hint)
                }
            }
        }
    }
}

// ----------------------------------------------------------------- permission --

/** The YOLO preference of the flavors with no mode of their own (web `YoloToggle`): what it does, and a 36×20 switch. */
@Composable
private fun YoloRow(state: NewSessionUiState, onYoloToggle: (Boolean) -> Unit) {
    val toggle = state.permission as PermissionUi.YoloToggle
    val tokens = MaterialTheme.hapiTokens
    FormRow(modifier = Modifier.testTag("new-session-permission")) {
        FieldLabel(stringResource(R.string.new_session_yolo))
        Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.SpaceBetween) {
            Column(Modifier.weight(1f)) {
                Text(stringResource(R.string.new_session_yolo_title), style = MaterialTheme.typography.bodyMedium, color = tokens.fg)
                Text(stringResource(R.string.new_session_yolo_desc), style = MaterialTheme.typography.bodySmall, color = tokens.hint)
                toggle.nativeModeLabel?.let { mode ->
                    Text(stringResource(R.string.new_session_yolo_maps_to, mode), style = MaterialTheme.typography.bodySmall, color = tokens.hint)
                }
            }
            // `h-5 w-9`: the track the border colour when off and the accent when on; a 16px thumb of the canvas colour, 2px in, 16px of travel.
            val on = state.form.yolo
            Box(
                Modifier
                    .padding(start = 12.dp)
                    .size(36.dp, 20.dp)
                    .alpha(if (state.formLocked) 0.5f else 1f)
                    .testTag("new-session-toggle")
                    .clip(CircleShape)
                    .background(if (on) tokens.link else tokens.border)
                    .toggleable(value = on, enabled = !state.formLocked, role = Role.Switch, onValueChange = onYoloToggle),
            ) {
                Box(
                    Modifier
                        .align(Alignment.CenterStart)
                        .padding(start = 2.dp)
                        .offset(x = if (on) 16.dp else 0.dp)
                        .size(16.dp)
                        .clip(CircleShape)
                        .background(tokens.bg),
                )
            }
        }
    }
}

// ------------------------------------------------------------------- the end --

/** **Cancel** and **Create** at the end of the row (`ActionButtons`): the secondary and the filled button, 8px apart. */
@Composable
private fun ActionRow(state: NewSessionUiState, onCreate: () -> Unit, onCancel: () -> Unit) {
    val tokens = MaterialTheme.hapiTokens
    FormRow(divider = false, bottom = 16.dp, gap = 8.dp, modifier = Modifier.testTag("new-session-actions")) {
        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp, Alignment.End)) {
            HapiButton(
                label = stringResource(R.string.settings_cancel),
                onClick = onCancel,
                enabled = !state.formLocked,
                variant = HapiButtonVariant.Secondary,
            )
            HapiButton(
                label = stringResource(
                    when {
                        state.isSpawning -> R.string.new_session_creating
                        state.confirmCreateDirectory -> R.string.new_session_create_and_make_directory
                        else -> R.string.new_session_create
                    },
                ),
                onClick = onCreate,
                enabled = state.canCreate,
                // `Spinner size="sm"` in the button's own text colour, 8px before the word.
                leading = if (state.isSpawning) ({ PageSpinner(tint = tokens.buttonText, modifier = Modifier.size(16.dp)) }) else null,
            )
        }
    }
}

// ---------------------------------------------------------------- preview --

private fun previewState(form: NewSessionForm): NewSessionUiState = NewSessionUiState(
    form = form,
    machines = listOf(MachineOptionUi("m1", "devbox (linux) · CLI 0.42.0"), MachineOptionUi("m2", "mac-mini (darwin) · CLI 0.42.0")),
    machinesLoading = false,
    runnerSpawnError = null,
    suggestions = listOf("/data/github/hapi", "/data/github/hub"),
    recentPaths = listOf("/data/github/hapi", "/home/dev/scratch"),
    directoryStatus = DirectoryStatusUi(NewSessionViewModel.MSG_DIRECTORY_MISSING, isError = false),
    agents = listOf(OptionItem("claude", "Claude"), OptionItem("codex", "Codex"), OptionItem("grok", "Grok Build")),
    agentAvailabilityLoading = false,
    agentAvailabilityError = null,
    unavailableAgents = listOf(
        UnavailableAgentUi("agy", "Antigravity"),
        UnavailableAgentUi("berry", "Berry Agent"),
        UnavailableAgentUi("cursor", "Cursor", invalidConfiguration = true),
    ),
    modelOptions = NewSessionCatalogs.CLAUDE_MODELS,
    modelsLoading = false,
    modelsError = null,
    effortOptions = NewSessionCatalogs.CLAUDE_EFFORTS,
    reasoningEffortOptions = null,
    permission = PermissionUi.NativeSelect(PermissionModes.forFlavor("claude").map { OptionItem(it.wireId, it.label) }),
    grokAutoUnavailable = false,
    showCollaborationMode = false,
    collaborationModeOptions = emptyList(),
    showFastMode = false,
    showCopilotAgentMode = false,
    copilotAgentModeOptions = emptyList(),
    worktreeNameError = null,
    isSpawning = false,
    spawnError = null,
    canCreate = true,
    confirmCreateDirectory = false,
)

@Preview(showBackground = true, heightDp = 915)
@Composable
private fun NewSessionPreviewClaude() {
    HapiTheme {
        NewSessionPage(title = "Create Session", onBack = {}) {
            NewSessionContent(
                state = previewState(NewSessionForm(machineId = "m1", directory = "/data/github/hap", agent = "claude")),
                onMachineSelected = {},
                onDirectoryChange = {},
                onSuggestionPicked = {},
                onRecentPathPicked = {},
                onSessionTypeChange = {},
                onWorktreeNameChange = {},
                onAgentSelected = {},
                onModelSelected = {},
                onEffortSelected = {},
                onReasoningEffortSelected = {},
                onPermissionModeSelected = {},
                onYoloToggle = {},
                onCollaborationModeSelected = {},
                onCopilotAgentModeSelected = {},
                onServiceTierSelected = {},
                onCreate = {},
                onCancel = {},
            )
        }
    }
}

@Preview(showBackground = true, heightDp = 915)
@Composable
private fun NewSessionPreviewCodexWorktree() {
    HapiTheme {
        NewSessionPage(title = "Create Session", onBack = {}) {
            NewSessionContent(
                state = previewState(
                    NewSessionForm(
                        machineId = "m1",
                        directory = "/data/github/hapi",
                        agent = "codex",
                        sessionType = SESSION_TYPE_WORKTREE,
                        worktreeName = "feature-x",
                    ),
                ).copy(
                    modelOptions = listOf(OptionItem("auto", "Default"), OptionItem("gpt-5.2-codex", "GPT-5.2 Codex")),
                    effortOptions = null,
                    reasoningEffortOptions = NewSessionCatalogs.CODEX_REASONING_EFFORTS,
                    permission = PermissionUi.NativeSelect(
                        listOf(
                            OptionItem("default", "Default"),
                            OptionItem("read-only", "Read Only"),
                            OptionItem("yolo", "Yolo"),
                        ),
                    ),
                    showCollaborationMode = true,
                    collaborationModeOptions = listOf(OptionItem("default", "Default"), OptionItem("plan", "Plan")),
                    showFastMode = true,
                    directoryStatus = null,
                ),
                onMachineSelected = {},
                onDirectoryChange = {},
                onSuggestionPicked = {},
                onRecentPathPicked = {},
                onSessionTypeChange = {},
                onWorktreeNameChange = {},
                onAgentSelected = {},
                onModelSelected = {},
                onEffortSelected = {},
                onReasoningEffortSelected = {},
                onPermissionModeSelected = {},
                onYoloToggle = {},
                onCollaborationModeSelected = {},
                onCopilotAgentModeSelected = {},
                onServiceTierSelected = {},
                onCreate = {},
                onCancel = {},
            )
        }
    }
}
