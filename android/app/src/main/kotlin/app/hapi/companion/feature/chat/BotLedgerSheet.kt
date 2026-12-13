package app.hapi.companion.feature.chat

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.IntrinsicSize
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.defaultMinSize
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.ime
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyListScope
import androidx.compose.foundation.lazy.LazyListState
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.OutlinedTextFieldDefaults
import androidx.compose.material3.Surface
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateMapOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.pluralStringResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.paneTitle
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardCapitalization
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import app.hapi.companion.R
import app.hapi.companion.feature.sessions.ChatOpenTarget
import app.hapi.companion.ui.components.HapiButton
import app.hapi.companion.ui.components.HapiButtonSize
import app.hapi.companion.ui.components.HapiButtonVariant
import app.hapi.companion.ui.components.HapiIcons
import app.hapi.companion.ui.components.Text
import app.hapi.companion.ui.theme.HapiPalette
import app.hapi.companion.ui.theme.hapi
import app.hapi.companion.ui.theme.hapiTokens
import app.hapi.protocol.wire.BOT_ITEM_COMMENT_MAX_LENGTH
import app.hapi.protocol.wire.BOT_ITEM_DETAIL_MAX_LENGTH
import app.hapi.protocol.wire.BOT_ITEM_TITLE_MAX_LENGTH
import app.hapi.protocol.wire.BotDisplayStatus
import app.hapi.protocol.wire.BotItem
import app.hapi.protocol.wire.BotItemDraftError
import app.hapi.protocol.wire.BotItemEvent
import app.hapi.protocol.wire.BotItemTab
import app.hapi.protocol.wire.BotStatusKey
import app.hapi.protocol.wire.BotStatusTone
import app.hapi.protocol.wire.BotSummary
import app.hapi.protocol.wire.BotWorker
import app.hapi.protocol.wire.BotWorkerActivity
import app.hapi.protocol.wire.NeedsYouEntry
import app.hapi.protocol.wire.OptionalField
import app.hapi.protocol.wire.UpdateBotItemRequest
import app.hapi.protocol.wire.botDisplayStatus
import app.hapi.protocol.wire.botWorkerActivity
import app.hapi.protocol.wire.isBotItemSnoozed
import app.hapi.protocol.wire.snoozeOneHourFrom
import app.hapi.protocol.wire.splitBotItems
import app.hapi.protocol.wire.tomorrowNineAm
import app.hapi.protocol.wire.validateBotItemComment
import app.hapi.protocol.wire.validateBotItemDetail
import app.hapi.protocol.wire.validateBotItemTitle
import java.text.DateFormat
import java.util.Date
import java.util.Locale
import kotlin.coroutines.cancellation.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

/** Phone bar below the chat header (`web/src/components/Bots/BotLedgerBar.tsx`). */
@Composable
fun BotLedgerBar(
    bot: BotSummary,
    active: Boolean,
    onToggle: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val tokens = MaterialTheme.hapiTokens
    val needs = bot.counts.needsYou
    val desc = stringResource(if (active) R.string.bots_ledger_close else R.string.bots_ledger_open)

    Column(modifier = modifier.fillMaxWidth()) {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .background(tokens.bg)
                .clickable(onClick = onToggle)
                .semantics { contentDescription = desc }
                .padding(horizontal = 12.dp, vertical = 6.dp)
                .testTag("bot-ledger-bar"),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Icon(
                imageVector = HapiIcons.Bulb,
                contentDescription = null,
                tint = MaterialTheme.hapi.hint,
                modifier = Modifier.size(16.dp),
            )
            Text(
                text = stringResource(R.string.bots_ledger_title),
                fontSize = 12.sp,
                fontWeight = FontWeight.Medium,
                color = tokens.fg,
                modifier = Modifier.weight(1f),
            )
            if (needs > 0) {
                val badgeText = if (needs > 99) "99+" else needs.toString()
                val badgeDesc = stringResource(R.string.bots_needs_you_badge, needs)
                Box(
                    modifier = Modifier
                        .defaultMinSize(minWidth = 18.dp, minHeight = 16.dp)
                        .clip(CircleShape)
                        .background(HapiPalette.red600)
                        .padding(horizontal = 5.dp)
                        .semantics { contentDescription = badgeDesc }
                        .testTag("bot-ledger-bar-badge"),
                    contentAlignment = Alignment.Center,
                ) {
                    Text(text = badgeText, fontSize = 11.sp, fontWeight = FontWeight.SemiBold, color = Color.White)
                }
            }
            Icon(
                imageVector = if (active) HapiIcons.ChevronDown else HapiIcons.Chevron,
                contentDescription = null,
                tint = MaterialTheme.hapi.hint,
                modifier = Modifier.size(14.dp),
            )
        }
        HorizontalDivider(color = tokens.divider)
    }
}

/** Modal on phones, otherwise a non-modal panel alongside the chat. */
@Composable
fun BotLedgerSheet(
    viewModel: BotLedgerViewModel,
    ledgerTick: Long,
    onDismiss: () -> Unit,
    onOpenSession: (String, ChatOpenTarget?) -> Unit,
    onBotGone: () -> Unit,
    docked: Boolean = false,
    modifier: Modifier = Modifier,
) {
    val state by viewModel.state.collectAsState()
    val actionScope = rememberCoroutineScope()

    LaunchedEffect(viewModel, ledgerTick) {
        // A changed ledger reads the snapshot again and refetches the open items' logs the event named.
        viewModel.onLedgerTick(showLoading = state.bot == null && state.loading)
    }

    LaunchedEffect(viewModel, state.notFound) {
        if (state.notFound) {
            onBotGone()
            onDismiss()
        }
    }

    BotLedgerPresentation(docked = docked, onDismiss = onDismiss, modifier = modifier) {
        BotLedgerSheetContent(
            state = state,
            onDismiss = onDismiss,
            onOpenSession = { sid, target ->
                onDismiss()
                onOpenSession(sid, target)
            },
            onRetry = { viewModel.refresh(showLoading = true) },
            onSelectTab = viewModel::setTab,
            onTogglePaused = viewModel::togglePaused,
            onArchiveBot = {
                viewModel.archiveBot()
                onDismiss()
            },
            onSetAddingItem = viewModel::setAddingItem,
            onSetDraft = viewModel::setDraft,
            onCreateItem = viewModel::createItem,
            onPatchItem = viewModel::patchItem,
            onCommentItem = viewModel::commentItem,
            onExpandItem = viewModel::loadItemEvents,
            onDismissActionError = viewModel::dismissActionError,
            actionScope = actionScope,
        )
    }
}

@Composable
internal fun BotLedgerSheetContent(
    state: BotLedgerUiState,
    onDismiss: () -> Unit,
    onOpenSession: (String, ChatOpenTarget?) -> Unit,
    onRetry: () -> Unit,
    onSelectTab: (BotItemTab) -> Unit,
    onTogglePaused: () -> Unit,
    onArchiveBot: suspend () -> Unit,
    onSetAddingItem: (Boolean) -> Unit,
    onSetDraft: (String, String) -> Unit,
    onCreateItem: suspend (String, String?) -> Unit,
    onPatchItem: suspend (String, UpdateBotItemRequest) -> Boolean,
    onCommentItem: suspend (String, String) -> String?,
    onExpandItem: (String) -> Unit,
    onDismissActionError: () -> Unit,
    modifier: Modifier = Modifier,
    actionScope: CoroutineScope = rememberCoroutineScope(),
) {
    val tokens = MaterialTheme.hapiTokens
    val scope = actionScope
    val bot = state.bot
    val split = remember(state.items, state.needsYou) { splitBotItems(state.items, state.needsYou) }
    val workerNames = remember(state.workers) { state.workers.associate { it.sessionId to it.name } }
    val hasSnapshot = state.hasLoadedSnapshot || state.items.isNotEmpty() ||
        state.needsYou.isNotEmpty() || state.workers.isNotEmpty()
    val showBody = hasSnapshot || (!state.loading && !state.loadFailed)

    var archiveConfirmOpen by rememberSaveable { mutableStateOf(false) }
    var archiveError by rememberSaveable { mutableStateOf<String?>(null) }
    var createError by rememberSaveable { mutableStateOf<String?>(null) }
    var purposeExpanded by rememberSaveable { mutableStateOf(false) }
    var workersExpanded by rememberSaveable { mutableStateOf(false) }
    val needsList = rememberLazyListState()
    val progressList = rememberLazyListState()
    val doneList = rememberLazyListState()
    val workerList = rememberLazyListState()
    val failedComments = remember { mutableStateMapOf<String, FailedLedgerComment>() }
    val patchAttempts = remember { mutableStateMapOf<String, LedgerItemAction>() }
    val commentFailFallback = stringResource(R.string.bots_ledger_comment_failed)
    val createFailFallback = stringResource(R.string.bots_ledger_item_action_failed)

    fun sessionLabel(sessionId: String): String {
        if (bot != null && sessionId == bot.homeChatSessionId) return bot.name
        return workerNames[sessionId]?.takeIf { it.isNotBlank() } ?: sessionId.take(8)
    }

    // A mutation must not be owned by a lazy row. An optimistic status change
    // can move the item to a different tab before the request returns.
    fun submitPatch(itemId: String, action: LedgerItemAction) {
        if (itemId in state.busyItems || itemId in state.pendingComments) return
        patchAttempts[itemId] = action
        scope.launch {
            if (onPatchItem(itemId, action.request())) patchAttempts.remove(itemId)
        }
    }

    fun submitComment(itemId: String, text: String) {
        if (itemId in state.pendingComments || itemId in state.busyItems) return
        failedComments.remove(itemId)
        scope.launch {
            onCommentItem(itemId, text)?.let { error ->
                failedComments[itemId] = FailedLedgerComment(text, error.ifBlank { commentFailFallback })
            }
        }
    }

    fun setDraft(id: String, text: String) {
        failedComments.remove(id)
        if (id == BotLedgerViewModel.NEW_ITEM_TITLE_DRAFT_ID || id == BotLedgerViewModel.NEW_ITEM_DETAIL_DRAFT_ID) {
            createError = null
        }
        onSetDraft(id, text)
    }

    fun setAddingItem(adding: Boolean) {
        createError = null
        onSetAddingItem(adding)
    }

    fun createItem(title: String, detail: String?) {
        createError = null
        scope.launch {
            try {
                onCreateItem(title, detail)
                onSetAddingItem(false)
            } catch (c: CancellationException) {
                throw c
            } catch (e: Exception) {
                createError = e.message?.takeIf { it.isNotBlank() } ?: createFailFallback
            }
        }
    }

    Surface(
        modifier = modifier.fillMaxSize().testTag("bot-ledger-sheet"),
        color = tokens.bg,
        contentColor = tokens.fg,
    ) {
        BoxWithConstraints(Modifier.fillMaxSize()) {
            // These are the remaining *safe* constraints after the window handles
            // bars/cutout/IME. When short, keep secondary chrome with the scrollable body.
            val density = LocalDensity.current
            val fontScale = density.fontScale
            val compact = maxHeight < 360.dp * fontScale
            val pauseInMenu = compact || maxWidth < 300.dp * fontScale
            // Even on a tall phone, editing gets the full space above the keyboard:
            // keep worker controls reachable at the end of the scroll, not pinned over the form.
            val inlineWorkers = WindowInsets.ime.getBottom(density) > 0 || maxHeight < 500.dp * fontScale
            val workerMaxHeight = minOf(200.dp, maxHeight * 0.25f)
            val feedbackMaxHeight = minOf(144.dp, maxHeight * 0.25f)
            val listState = when (state.activeTab) {
                BotItemTab.NEEDS_YOU -> needsList
                BotItemTab.IN_PROGRESS -> progressList
                BotItemTab.DONE -> doneList
            }
            val failedActionId = state.actionError?.itemId
            val failedAction = failedActionId?.let { patchAttempts[it] }
            val retryAction: (() -> Unit)? = if (failedActionId != null && failedAction != null) {
                { submitPatch(failedActionId, failedAction) }
            } else {
                null
            }
            val dismissAction = {
                failedActionId?.let { patchAttempts.remove(it) }
                onDismissActionError()
            }
            val hasFeedback = state.loading || state.loadFailed || state.pauseError != null || state.actionError != null

            Column(Modifier.fillMaxSize()) {
                LedgerHeader(
                    bot = bot,
                    compact = compact,
                    pauseInMenu = pauseInMenu,
                    pauseBusy = state.pauseBusy,
                    archiveBusy = state.archiveBusy,
                    onDismiss = onDismiss,
                    onTogglePaused = onTogglePaused,
                    onArchive = {
                        archiveError = null
                        archiveConfirmOpen = true
                    },
                )
                HorizontalDivider(color = tokens.divider)
                if (showBody) {
                    LedgerTabs(state.activeTab, state.needsYou.size, split.inProgress.size, split.done.size, onSelectTab)
                    HorizontalDivider(color = tokens.divider)
                    if (!compact && hasFeedback) {
                        LedgerFeedback(
                            state, onRetry, onTogglePaused, retryAction, dismissAction,
                            modifier = Modifier
                                .heightIn(max = feedbackMaxHeight)
                                .verticalScroll(rememberScrollState())
                                .padding(horizontal = 16.dp, vertical = 6.dp),
                        )
                    }
                }
                LazyColumn(
                    modifier = Modifier.weight(1f).fillMaxWidth().testTag("bot-ledger-body"),
                    state = listState,
                    contentPadding = PaddingValues(horizontal = 16.dp, vertical = 12.dp),
                    verticalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    if (!showBody) {
                        item(key = "initial-state") {
                            LedgerInitialState(
                                loading = state.loading,
                                error = state.loadError,
                                onRetry = onRetry,
                                modifier = Modifier.heightIn(min = if (compact) 0.dp else 180.dp),
                            )
                        }
                    } else {
                        if (compact && hasFeedback) {
                            item(key = "ledger-feedback") {
                                LedgerFeedback(state, onRetry, onTogglePaused, retryAction, dismissAction)
                            }
                        }
                        val purpose = bot?.purpose.orEmpty().trim()
                        if (purpose.isNotEmpty()) {
                            item(key = "bot-purpose") {
                                LedgerPurpose(purpose, purposeExpanded) { purposeExpanded = !purposeExpanded }
                            }
                        }
                        if (bot?.state == "paused") {
                            item(key = "paused-hint") {
                                Text(
                                    text = stringResource(R.string.bots_ledger_pause_hint),
                                    style = MaterialTheme.typography.bodySmall,
                                    color = MaterialTheme.hapi.hint,
                                )
                            }
                        }
                        when (state.activeTab) {
                            BotItemTab.NEEDS_YOU -> needsYouItems(
                                entries = state.needsYou,
                                items = state.items,
                                botName = bot?.name.orEmpty(),
                                drafts = state.drafts,
                                pendingComments = state.pendingComments,
                                busyItems = state.busyItems,
                                failedComments = failedComments,
                                sessionLabel = ::sessionLabel,
                                onOpenSession = onOpenSession,
                                onSetDraft = ::setDraft,
                                onComment = ::submitComment,
                                onPatchItem = ::submitPatch,
                            )
                            BotItemTab.IN_PROGRESS, BotItemTab.DONE -> ledgerItems(
                                items = if (state.activeTab == BotItemTab.DONE) split.done else split.inProgress,
                                state = state,
                                createError = createError,
                                failedComments = failedComments,
                                sessionLabel = ::sessionLabel,
                                onOpenSession = onOpenSession,
                                onAddingChange = ::setAddingItem,
                                onSetDraft = ::setDraft,
                                onCreateItem = ::createItem,
                                onPatchItem = ::submitPatch,
                                onCommentItem = ::submitComment,
                                onExpandItem = onExpandItem,
                            )
                        }
                        if (inlineWorkers) {
                            item(key = "workers") {
                                BotWorkersFooter(
                                    state.workers, workersExpanded, { workersExpanded = !workersExpanded },
                                    workerMaxHeight, workerList, ::sessionLabel, onOpenSession,
                                )
                            }
                        }
                    }
                }
                if (showBody && !inlineWorkers) {
                    BotWorkersFooter(
                        state.workers, workersExpanded, { workersExpanded = !workersExpanded },
                        workerMaxHeight, workerList, ::sessionLabel, onOpenSession,
                    )
                }
            }
        }
    }

    if (archiveConfirmOpen && bot != null) {
        val failText = stringResource(R.string.bots_ledger_archive_failed)
        AlertDialog(
            modifier = Modifier.testTag("bot-ledger-archive-dialog"),
            containerColor = tokens.dialogBg,
            onDismissRequest = { if (!state.archiveBusy) archiveConfirmOpen = false },
            title = { Text(stringResource(R.string.bots_row_archive_title, bot.name)) },
            text = {
                Column(
                    modifier = Modifier.heightIn(max = 220.dp).verticalScroll(rememberScrollState()),
                    verticalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    Text(stringResource(R.string.bots_ledger_archive_desc))
                    archiveError?.let { LedgerErrorText(it) }
                }
            },
            confirmButton = {
                TextButton(
                    modifier = Modifier.heightIn(min = 48.dp).testTag("bot-ledger-archive-confirm"),
                    colors = ButtonDefaults.textButtonColors(contentColor = ledgerErrorColor()),
                    enabled = !state.archiveBusy,
                    onClick = {
                        archiveError = null
                        scope.launch {
                            try {
                                onArchiveBot()
                                archiveConfirmOpen = false
                            } catch (c: CancellationException) {
                                throw c
                            } catch (e: Exception) {
                                archiveError = e.message?.takeIf { it.isNotBlank() } ?: failText
                            }
                        }
                    },
                ) { Text(stringResource(R.string.bots_ledger_archive_confirm)) }
            },
            dismissButton = {
                TextButton(
                    modifier = Modifier.heightIn(min = 48.dp),
                    enabled = !state.archiveBusy,
                    onClick = { archiveConfirmOpen = false },
                ) { Text(stringResource(R.string.home_cancel)) }
            },
        )
    }
}

@Composable
private fun LedgerHeader(
    bot: BotSummary?,
    compact: Boolean,
    pauseInMenu: Boolean,
    pauseBusy: Boolean,
    archiveBusy: Boolean,
    onDismiss: () -> Unit,
    onTogglePaused: () -> Unit,
    onArchive: () -> Unit,
) {
    val tokens = MaterialTheme.hapiTokens
    val pausable = bot?.state == "active" || bot?.state == "paused"
    val archivable = bot != null && bot.state != "creating" && bot.state != "archived"
    val isPaused = bot?.state == "paused"
    val pauseLabel = stringResource(if (isPaused) R.string.bots_ledger_resume else R.string.bots_ledger_pause)
    var menuOpen by remember { mutableStateOf(false) }

    Column(Modifier.fillMaxWidth().padding(top = if (compact) 0.dp else 4.dp)) {
        Row(
            modifier = Modifier.fillMaxWidth().padding(start = 16.dp, end = 8.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Column(Modifier.weight(1f).padding(vertical = if (compact) 4.dp else 0.dp)) {
                Text(
                    text = stringResource(R.string.bots_ledger_title),
                    style = if (compact) MaterialTheme.typography.titleMedium else MaterialTheme.typography.titleLarge,
                    fontWeight = FontWeight.SemiBold,
                    modifier = Modifier.semantics { heading() },
                )
                if (compact && bot != null) LedgerIdentity(bot, compact = true)
            }
            if (archivable || (pauseInMenu && pausable)) {
                Box {
                    IconButton(
                        onClick = { menuOpen = true },
                        modifier = Modifier.size(48.dp).testTag("bot-ledger-more-button"),
                    ) {
                        Icon(HapiIcons.MoreVertical, stringResource(R.string.session_more_actions), tint = tokens.fg, modifier = Modifier.size(21.dp))
                    }
                    DropdownMenu(
                        expanded = menuOpen,
                        onDismissRequest = { menuOpen = false },
                    ) {
                        if (pauseInMenu && pausable) {
                            DropdownMenuItem(
                                text = { Text(pauseLabel) },
                                enabled = !pauseBusy && !archiveBusy,
                                onClick = { menuOpen = false; onTogglePaused() },
                                modifier = Modifier.testTag("bot-ledger-pause-button"),
                            )
                        }
                        if (archivable) {
                            DropdownMenuItem(
                                text = { Text(stringResource(R.string.bots_ledger_archive), color = ledgerErrorColor()) },
                                leadingIcon = { Icon(HapiIcons.Archive, null, tint = ledgerErrorColor(), modifier = Modifier.size(20.dp)) },
                                enabled = !archiveBusy,
                                onClick = { menuOpen = false; onArchive() },
                                modifier = Modifier.testTag("bot-ledger-archive-button"),
                            )
                        }
                    }
                }
            }
            IconButton(
                onClick = onDismiss,
                modifier = Modifier.size(48.dp).testTag("bot-ledger-close-button"),
            ) {
                Icon(HapiIcons.X, stringResource(R.string.bots_ledger_close), tint = tokens.fg, modifier = Modifier.size(22.dp))
            }
        }
        if (!compact && bot != null) {
            Row(
                modifier = Modifier.fillMaxWidth().padding(start = 16.dp, end = 12.dp, bottom = 8.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Column(Modifier.weight(1f)) { LedgerIdentity(bot, compact = false) }
                if (pausable && !pauseInMenu) {
                    HapiButton(
                        label = pauseLabel,
                        onClick = onTogglePaused,
                        enabled = !pauseBusy && !archiveBusy,
                        variant = if (isPaused) HapiButtonVariant.Filled else HapiButtonVariant.Outline,
                        size = HapiButtonSize.Small,
                        modifier = Modifier.heightIn(min = 48.dp).testTag("bot-ledger-pause-button"),
                    )
                }
            }
        }
    }
}

@Composable
private fun LedgerIdentity(bot: BotSummary, compact: Boolean) {
    val tokens = MaterialTheme.hapiTokens
    Text(
        text = bot.name,
        style = if (compact) MaterialTheme.typography.bodySmall else MaterialTheme.typography.bodyMedium,
        fontWeight = FontWeight.Medium,
        color = tokens.fg,
        maxLines = if (compact) 1 else 2,
        overflow = TextOverflow.Ellipsis,
    )
    val status = botDisplayStatus(bot)
    val label = status?.let(::ledgerStatusLabelRes) ?: if (bot.state == "archived") R.string.bots_status_archived else return
    val color = when (status?.tone) {
        BotStatusTone.WARNING -> tokens.badgeWarningText
        BotStatusTone.DANGER -> ledgerErrorColor()
        else -> if (status?.key == BotStatusKey.RUNNING) tokens.badgeSuccessText else MaterialTheme.hapi.hint
    }
    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
        Box(Modifier.size(6.dp).background(color, CircleShape))
        Text(
            text = stringResource(label),
            style = MaterialTheme.typography.bodySmall,
            color = color,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
        )
        // Web puts the failure reason beside the state (`bot.state === 'failed'`): the hub's own words.
        if (bot.state == "failed") {
            bot.lastError?.takeIf { it.isNotBlank() }?.let { reason ->
                Text(
                    text = "· $reason",
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.hapi.hint,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.testTag("bot-ledger-last-error"),
                )
            }
        }
    }
}

@Composable
private fun LedgerTabs(
    activeTab: BotItemTab,
    needsCount: Int,
    progressCount: Int,
    doneCount: Int,
    onSelectTab: (BotItemTab) -> Unit,
) {
    Row(Modifier.fillMaxWidth().height(IntrinsicSize.Min).selectableGroup()) {
        LedgerTabButton(
            label = stringResource(R.string.bots_ledger_tab_needs_you), count = needsCount,
            selected = activeTab == BotItemTab.NEEDS_YOU, badgeUrgent = needsCount > 0,
            onClick = { onSelectTab(BotItemTab.NEEDS_YOU) },
            modifier = Modifier.weight(1f).testTag("bot-tab-needs-you"),
        )
        LedgerTabButton(
            label = stringResource(R.string.bots_ledger_tab_in_progress), count = progressCount,
            selected = activeTab == BotItemTab.IN_PROGRESS, badgeUrgent = false,
            onClick = { onSelectTab(BotItemTab.IN_PROGRESS) },
            modifier = Modifier.weight(1f).testTag("bot-tab-in-progress"),
        )
        LedgerTabButton(
            label = stringResource(R.string.bots_ledger_tab_done), count = doneCount,
            selected = activeTab == BotItemTab.DONE, badgeUrgent = false,
            onClick = { onSelectTab(BotItemTab.DONE) },
            modifier = Modifier.weight(1f).testTag("bot-tab-done"),
        )
    }
}

@Composable
private fun LedgerTabButton(
    label: String,
    count: Int,
    selected: Boolean,
    badgeUrgent: Boolean,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val tokens = MaterialTheme.hapiTokens
    val countDescription = pluralStringResource(R.plurals.bots_ledger_tab_count, count, count)
    Box(
        modifier = modifier
            .fillMaxHeight()
            .heightIn(min = 48.dp)
            .selectable(selected = selected, role = Role.Tab, onClick = onClick)
            .semantics { stateDescription = countDescription },
    ) {
        Column(
            modifier = Modifier.align(Alignment.Center).padding(horizontal = 4.dp, vertical = 5.dp),
            horizontalAlignment = Alignment.CenterHorizontally,
            verticalArrangement = Arrangement.spacedBy(2.dp),
        ) {
            Text(
                text = label,
                style = MaterialTheme.typography.bodyMedium,
                fontWeight = if (selected) FontWeight.SemiBold else FontWeight.Medium,
                textAlign = TextAlign.Center,
                color = if (selected) tokens.fg else MaterialTheme.hapi.hint,
                maxLines = 2,
                overflow = TextOverflow.Ellipsis,
            )
            Box(
                modifier = Modifier
                    .background(if (badgeUrgent) ledgerErrorBackground() else tokens.subtleBg, CircleShape)
                    .padding(horizontal = 7.dp, vertical = 1.dp)
                    .clearAndSetSemantics {},
            ) {
                Text(
                    text = count.toString(), style = MaterialTheme.typography.labelSmall,
                    color = if (badgeUrgent) ledgerErrorColor() else MaterialTheme.hapi.hint,
                )
            }
        }
        if (selected) {
            Box(Modifier.align(Alignment.BottomCenter).fillMaxWidth(0.6f).height(3.dp).background(tokens.link, CircleShape))
        }
    }
}

@Composable
private fun LedgerInitialState(loading: Boolean, error: String?, onRetry: () -> Unit, modifier: Modifier = Modifier) {
    val tokens = MaterialTheme.hapiTokens
    Column(
        modifier = modifier.fillMaxWidth().padding(horizontal = 8.dp, vertical = 12.dp),
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.spacedBy(8.dp, Alignment.CenterVertically),
    ) {
        if (loading) {
            CircularProgressIndicator(modifier = Modifier.size(24.dp), color = tokens.link, strokeWidth = 2.dp)
            Text(stringResource(R.string.app_loading), color = MaterialTheme.hapi.hint)
        } else {
            val label = stringResource(R.string.bots_ledger_load_failed)
            LedgerErrorText(label, Modifier.testTag("bot-ledger-load-error"), textAlign = TextAlign.Center)
            error?.takeIf { it.isNotBlank() && it != label }?.let {
                Text(it, textAlign = TextAlign.Center, color = MaterialTheme.hapi.hint, style = MaterialTheme.typography.bodySmall)
            }
            LedgerRetry(onRetry, Modifier.testTag("bot-ledger-retry"))
        }
    }
}

@Composable
private fun LedgerFeedback(
    state: BotLedgerUiState,
    onRetry: () -> Unit,
    onRetryPause: () -> Unit,
    onRetryAction: (() -> Unit)?,
    onDismissActionError: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val tokens = MaterialTheme.hapiTokens
    Column(modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(6.dp)) {
        if (state.loading) {
            Row(
                modifier = Modifier.testTag("bot-ledger-refreshing").semantics { liveRegion = LiveRegionMode.Polite },
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                CircularProgressIndicator(Modifier.size(14.dp), color = tokens.link, strokeWidth = 2.dp)
                Text(stringResource(R.string.bots_ledger_refreshing), style = MaterialTheme.typography.bodySmall, color = MaterialTheme.hapi.hint)
            }
        }
        if (state.loadFailed) {
            LedgerNotice(
                text = stringResource(R.string.bots_ledger_refresh_failed),
                detail = state.loadError,
                onRetry = onRetry.takeUnless { state.loading },
                retryTag = "bot-ledger-retry",
                modifier = Modifier.testTag("bot-ledger-load-error"),
            )
        }
        state.pauseError?.let { error ->
            LedgerNotice(
                text = stringResource(R.string.bots_ledger_pause_failed),
                detail = error,
                onRetry = onRetryPause.takeUnless { state.pauseBusy || state.archiveBusy },
                retryTag = "bot-ledger-pause-retry",
            )
        }
        state.actionError?.let { error ->
            val msg = error.text?.takeIf { it.isNotBlank() } ?: stringResource(R.string.bots_ledger_item_action_failed)
            val label = if (error.number != null && error.title != null) {
                stringResource(R.string.bots_ledger_action_error_item, error.number, error.title, msg)
            } else {
                msg
            }
            LedgerNotice(
                text = label,
                onRetry = onRetryAction,
                onDismiss = onDismissActionError,
                retryTag = "bot-ledger-action-retry",
                modifier = Modifier.testTag("bot-ledger-action-error"),
            )
        }
    }
}

@Composable
private fun LedgerNotice(
    text: String,
    modifier: Modifier = Modifier,
    detail: String? = null,
    onRetry: (() -> Unit)? = null,
    retryTag: String? = null,
    onDismiss: (() -> Unit)? = null,
) {
    Row(
        modifier = modifier.fillMaxWidth().background(ledgerErrorBackground(), RoundedCornerShape(10.dp)).padding(start = 12.dp, end = 4.dp),
        horizontalArrangement = Arrangement.spacedBy(4.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Column(Modifier.weight(1f).padding(vertical = 8.dp)) {
            LedgerErrorText(text, maxLines = 3)
            detail?.takeIf { it.isNotBlank() && it != text }?.let { message ->
                Text(message, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.hapi.hint, maxLines = 2, overflow = TextOverflow.Ellipsis)
            }
        }
        if (onRetry != null) LedgerRetry(onRetry, retryTag?.let { Modifier.testTag(it) } ?: Modifier)
        if (onDismiss != null) {
            IconButton(onClick = onDismiss, modifier = Modifier.size(48.dp)) {
                Icon(HapiIcons.X, stringResource(R.string.button_dismiss), tint = ledgerErrorColor(), modifier = Modifier.size(18.dp))
            }
        }
    }
}

@Composable
private fun LedgerRetry(onClick: () -> Unit, modifier: Modifier = Modifier) {
    TextButton(modifier = modifier.heightIn(min = 48.dp), onClick = onClick) {
        Text(stringResource(R.string.bots_ledger_retry))
    }
}

@Composable
private fun LedgerErrorText(
    text: String,
    modifier: Modifier = Modifier,
    maxLines: Int = Int.MAX_VALUE,
    textAlign: TextAlign? = null,
) {
    Text(
        text = text,
        modifier = modifier.semantics { liveRegion = LiveRegionMode.Polite },
        style = MaterialTheme.typography.bodySmall,
        color = ledgerErrorColor(),
        maxLines = maxLines,
        overflow = TextOverflow.Ellipsis,
        textAlign = textAlign,
    )
}

@Composable
private fun ledgerErrorColor() = if (MaterialTheme.hapiTokens.isDark) HapiPalette.red400 else HapiPalette.red600

@Composable
private fun ledgerErrorBackground() = if (MaterialTheme.hapiTokens.isDark) HapiPalette.red900.copy(alpha = 0.25f) else HapiPalette.red50

@Composable
private fun LedgerPurpose(purpose: String, expanded: Boolean, onToggle: () -> Unit) {
    val tokens = MaterialTheme.hapiTokens
    var overflows by remember(purpose) { mutableStateOf(false) }
    val canToggle = expanded || overflows
    val expandedLabel = ledgerExpandedLabel(expanded)
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(10.dp))
            .background(tokens.subtleBg)
            .then(if (canToggle) Modifier.clickable(role = Role.Button, onClick = onToggle)
                .semantics { stateDescription = expandedLabel } else Modifier)
            .padding(horizontal = 12.dp, vertical = 8.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
            Text(stringResource(R.string.bots_ledger_purpose), style = MaterialTheme.typography.labelMedium, fontWeight = FontWeight.SemiBold)
            Text(
                text = purpose,
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.hapi.hint,
                maxLines = if (expanded) Int.MAX_VALUE else 2,
                overflow = TextOverflow.Ellipsis,
                onTextLayout = { if (!expanded) overflows = it.hasVisualOverflow },
            )
        }
        if (canToggle) LedgerChevron(expanded)
    }
}

@Composable
private fun ledgerExpandedLabel(expanded: Boolean) = stringResource(
    if (expanded) R.string.chat_reasoning_state_expanded else R.string.chat_reasoning_state_collapsed,
)

@Composable
private fun LedgerChevron(expanded: Boolean) {
    Icon(
        if (expanded) HapiIcons.ChevronDown else HapiIcons.Chevron,
        contentDescription = null,
        tint = MaterialTheme.hapi.hint,
        modifier = Modifier.size(18.dp),
    )
}

private fun LazyListScope.needsYouItems(
    entries: List<NeedsYouEntry>,
    items: List<BotItem>,
    botName: String,
    drafts: Map<String, String>,
    pendingComments: Set<String>,
    busyItems: Set<String>,
    failedComments: Map<String, FailedLedgerComment>,
    sessionLabel: (String) -> String,
    onOpenSession: (String, ChatOpenTarget?) -> Unit,
    onSetDraft: (String, String) -> Unit,
    onComment: (String, String) -> Unit,
    onPatchItem: (String, LedgerItemAction) -> Unit,
) {
    val requests = entries.filter { it.kind == "request" }
    val questions = entries.filter { it.kind == "question" && it.itemId != null && it.ask != null }
    if (requests.isEmpty() && questions.isEmpty()) {
        item(key = "empty-needs-you") { LedgerEmpty(R.string.bots_ledger_needs_you_empty) }
        return
    }
    if (requests.isNotEmpty()) {
        item(key = "requests-header") { LedgerSectionHeading(stringResource(R.string.bots_ledger_requests)) }
        items(requests, key = { "request-${it.sessionId}-${it.requestId}" }) { req ->
            RequestEntryCard(
                entry = req,
                sessionLabel = sessionLabel(req.sessionId.orEmpty()),
                onOpenSession = onOpenSession,
            )
        }
    }
    if (questions.isNotEmpty()) {
        val itemsById = items.associateBy { it.id }
        item(key = "questions-header") { LedgerSectionHeading(stringResource(R.string.bots_ledger_questions, botName)) }
        items(questions, key = { "question-${it.itemId}" }) { question ->
            val itemId = question.itemId ?: return@items
            QuestionCard(
                entry = question,
                item = itemsById[itemId],
                draftText = drafts[itemId].orEmpty(),
                busy = itemId in pendingComments || itemId in busyItems,
                commentError = failedComments[itemId],
                sessionLabel = sessionLabel,
                onOpenSession = onOpenSession,
                onDraftChange = { onSetDraft(itemId, it) },
                onComment = { text -> onComment(itemId, text) },
                onPatch = { action -> onPatchItem(itemId, action) },
            )
        }
    }
}

@Composable
private fun LedgerSectionHeading(text: String, modifier: Modifier = Modifier) {
    Text(
        text = text,
        modifier = modifier.semantics { heading() },
        style = MaterialTheme.typography.labelLarge,
        fontWeight = FontWeight.SemiBold,
        color = MaterialTheme.hapi.hint,
    )
}

@Composable
private fun LedgerEmpty(message: Int) {
    Text(
        text = stringResource(message),
        modifier = Modifier.fillMaxWidth().padding(vertical = 24.dp),
        textAlign = TextAlign.Center,
        style = MaterialTheme.typography.bodyMedium,
        color = MaterialTheme.hapi.hint,
    )
}

@Composable
private fun RequestEntryCard(
    entry: NeedsYouEntry,
    sessionLabel: String,
    onOpenSession: (String, ChatOpenTarget?) -> Unit,
) {
    Surface(
        shape = RoundedCornerShape(12.dp),
        color = ledgerErrorBackground(),
        border = BorderStroke(1.dp, ledgerErrorColor().copy(alpha = 0.25f)),
        modifier = Modifier.fillMaxWidth().testTag("bot-request-card"),
    ) {
        Row(
            modifier = Modifier.padding(12.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(3.dp)) {
                Text(sessionLabel, style = MaterialTheme.typography.bodyMedium, fontWeight = FontWeight.SemiBold, maxLines = 2, overflow = TextOverflow.Ellipsis)
                entry.tool?.takeIf { it.isNotBlank() }?.let { tool ->
                    Text(tool, style = MaterialTheme.typography.bodySmall, fontFamily = FontFamily.Monospace, color = MaterialTheme.hapi.hint, maxLines = 2, overflow = TextOverflow.Ellipsis)
                }
            }
            HapiButton(
                label = stringResource(R.string.bots_ledger_go_answer),
                onClick = {
                    entry.sessionId?.let { sessionId ->
                        val target = entry.requestId?.takeIf { it.isNotBlank() }?.let { ChatOpenTarget(pendingRequestId = it) }
                        onOpenSession(sessionId, target)
                    }
                },
                enabled = entry.sessionId != null,
                size = HapiButtonSize.Small,
                variant = HapiButtonVariant.Outline,
                modifier = Modifier.heightIn(min = 48.dp),
            )
        }
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun QuestionCard(
    entry: NeedsYouEntry,
    item: BotItem?,
    draftText: String,
    busy: Boolean,
    commentError: FailedLedgerComment?,
    sessionLabel: (String) -> String,
    onOpenSession: (String, ChatOpenTarget?) -> Unit,
    onDraftChange: (String) -> Unit,
    onComment: (String) -> Unit,
    onPatch: (LedgerItemAction) -> Unit,
) {
    val tokens = MaterialTheme.hapiTokens
    val ask = entry.ask ?: return
    val options = ask.options.orEmpty()
    val detail = item?.detail.orEmpty()
    var showBackground by rememberSaveable { mutableStateOf(false) }
    val snoozed = item?.let { ledgerItemIsSnoozed(it) } ?: false

    Surface(
        shape = RoundedCornerShape(12.dp),
        color = tokens.secondaryBg,
        border = BorderStroke(1.dp, tokens.border),
        modifier = Modifier.fillMaxWidth().testTag("bot-question-card"),
    ) {
        Column(modifier = Modifier.padding(12.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
            ItemMetadata(number = entry.number, status = item?.status ?: "needs_you", updatedAt = entry.updatedAt ?: 0L)
            entry.title?.takeIf { it.isNotBlank() }?.let { title ->
                Text(title, style = MaterialTheme.typography.titleMedium, fontWeight = FontWeight.SemiBold)
            }
            Text(text = ask.question, style = MaterialTheme.typography.bodyLarge, color = tokens.fg)
            if (detail.isNotBlank() || entry.workerSessionId != null) {
                FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    if (detail.isNotBlank()) {
                        LedgerLink(
                            label = stringResource(if (showBackground) R.string.bots_ledger_question_background_hide else R.string.bots_ledger_question_background),
                            onClick = { showBackground = !showBackground },
                        )
                    }
                    entry.workerSessionId?.let { wid ->
                        LedgerWorkerLink(sessionLabel(wid)) { onOpenSession(wid, null) }
                    }
                }
            }
            if (showBackground && detail.isNotBlank()) {
                Text(detail, style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.hapi.hint)
            }
            options.forEachIndexed { index, option ->
                val recommended = ask.recommended == index
                Surface(
                    onClick = { onComment(option.label) },
                    enabled = !busy,
                    shape = RoundedCornerShape(8.dp),
                    color = tokens.bg,
                    border = BorderStroke(1.dp, if (recommended) tokens.link else tokens.border),
                    modifier = Modifier.fillMaxWidth().heightIn(min = 48.dp),
                ) {
                    Column(Modifier.padding(horizontal = 12.dp, vertical = 8.dp), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                        Text(option.label, style = MaterialTheme.typography.bodyMedium)
                        if (recommended) {
                            Text(
                                text = stringResource(R.string.bots_ledger_recommended),
                                style = MaterialTheme.typography.labelSmall,
                                color = tokens.link,
                                fontWeight = FontWeight.SemiBold,
                            )
                        }
                    }
                }
            }
            BotCommentBox(
                draft = draftText,
                busy = busy,
                failed = commentError,
                onDraftChange = onDraftChange,
                onSubmit = onComment,
            )
            if (item != null) BotItemActionsRow(item, busy, snoozed, onPatch)
        }
    }
}

private fun LazyListScope.ledgerItems(
    items: List<BotItem>,
    state: BotLedgerUiState,
    createError: String?,
    failedComments: Map<String, FailedLedgerComment>,
    sessionLabel: (String) -> String,
    onOpenSession: (String, ChatOpenTarget?) -> Unit,
    onAddingChange: (Boolean) -> Unit,
    onSetDraft: (String, String) -> Unit,
    onCreateItem: (String, String?) -> Unit,
    onPatchItem: (String, LedgerItemAction) -> Unit,
    onCommentItem: (String, String) -> Unit,
    onExpandItem: (String) -> Unit,
) {
    val done = state.activeTab == BotItemTab.DONE
    if (!done) {
        item(key = "new-item-header") {
            if (state.addingItem) {
                NewBotItemForm(
                    title = state.drafts[BotLedgerViewModel.NEW_ITEM_TITLE_DRAFT_ID].orEmpty(),
                    detail = state.drafts[BotLedgerViewModel.NEW_ITEM_DETAIL_DRAFT_ID].orEmpty(),
                    creating = state.creatingItem,
                    apiError = createError,
                    onTitleChange = { onSetDraft(BotLedgerViewModel.NEW_ITEM_TITLE_DRAFT_ID, it) },
                    onDetailChange = { onSetDraft(BotLedgerViewModel.NEW_ITEM_DETAIL_DRAFT_ID, it) },
                    onSubmit = onCreateItem,
                    onCancel = { onAddingChange(false) },
                )
            } else {
                HapiButton(
                    label = stringResource(R.string.bots_ledger_new_item),
                    onClick = { onAddingChange(true) },
                    size = HapiButtonSize.Small,
                    variant = HapiButtonVariant.Outline,
                    modifier = Modifier.heightIn(min = 48.dp).testTag("bot-new-item-button"),
                )
            }
        }
    }
    if (items.isEmpty()) {
        item(key = "empty-items") {
            LedgerEmpty(if (done) R.string.bots_ledger_items_empty_done else R.string.bots_ledger_items_empty_in_progress)
        }
    } else {
        items(items, key = { "item-${it.id}" }) { item ->
            BotItemCardView(
                item = item,
                eventsUi = state.eventsByItem[item.id],
                draftText = state.drafts[item.id].orEmpty(),
                busy = item.id in state.pendingComments || item.id in state.busyItems,
                commentError = failedComments[item.id],
                sessionLabel = sessionLabel,
                onOpenSession = onOpenSession,
                onExpand = { onExpandItem(item.id) },
                onDraftChange = { onSetDraft(item.id, it) },
                onComment = { text -> onCommentItem(item.id, text) },
                onPatch = { action -> onPatchItem(item.id, action) },
            )
        }
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun NewBotItemForm(
    title: String,
    detail: String,
    creating: Boolean,
    apiError: String?,
    onTitleChange: (String) -> Unit,
    onDetailChange: (String) -> Unit,
    onSubmit: (String, String?) -> Unit,
    onCancel: () -> Unit,
) {
    val tokens = MaterialTheme.hapiTokens
    var errorRes by rememberSaveable { mutableStateOf<BotItemDraftError?>(null) }
    val resolvedError = apiError ?: when (errorRes) {
        BotItemDraftError.TITLE_REQUIRED -> stringResource(R.string.bots_ledger_error_title_required)
        BotItemDraftError.TITLE_TOO_LONG -> pluralStringResource(R.plurals.bots_ledger_error_title_too_long, BOT_ITEM_TITLE_MAX_LENGTH, BOT_ITEM_TITLE_MAX_LENGTH)
        BotItemDraftError.DETAIL_TOO_LONG -> pluralStringResource(R.plurals.bots_ledger_error_detail_too_long, BOT_ITEM_DETAIL_MAX_LENGTH, BOT_ITEM_DETAIL_MAX_LENGTH)
        else -> null
    }

    Surface(
        shape = RoundedCornerShape(12.dp),
        color = tokens.secondaryBg,
        border = BorderStroke(1.dp, tokens.border),
        modifier = Modifier.fillMaxWidth().testTag("bot-new-item-form"),
    ) {
        Column(modifier = Modifier.padding(12.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
            LedgerSectionHeading(stringResource(R.string.bots_ledger_new_item))
            LedgerTextField(
                value = title,
                onValueChange = { errorRes = null; onTitleChange(it) },
                placeholder = stringResource(R.string.bots_ledger_item_title_placeholder),
                label = stringResource(R.string.bots_ledger_item_title),
                singleLine = true,
                enabled = !creating,
                tag = "bot-new-item-title",
            )
            LedgerTextField(
                value = detail,
                onValueChange = { errorRes = null; onDetailChange(it) },
                label = stringResource(R.string.bots_ledger_item_detail),
                enabled = !creating,
                tag = "bot-new-item-detail",
            )
            resolvedError?.let { LedgerErrorText(it) }
            FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                HapiButton(
                    label = stringResource(if (apiError == null) R.string.bots_ledger_item_add else R.string.bots_ledger_retry),
                    enabled = !creating,
                    size = HapiButtonSize.Small,
                    modifier = Modifier.heightIn(min = 48.dp).testTag("bot-new-item-submit"),
                    onClick = {
                        val problem = validateBotItemTitle(title) ?: validateBotItemDetail(detail)
                        errorRes = problem
                        if (problem == null) onSubmit(title.trim(), detail.trim().takeIf { it.isNotEmpty() })
                    },
                )
                HapiButton(
                    label = stringResource(R.string.home_cancel),
                    enabled = !creating,
                    size = HapiButtonSize.Small,
                    variant = HapiButtonVariant.Secondary,
                    modifier = Modifier.heightIn(min = 48.dp),
                    onClick = onCancel,
                )
            }
        }
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun ItemMetadata(number: Int?, status: String, updatedAt: Long) {
    FlowRow(
        horizontalArrangement = Arrangement.spacedBy(8.dp),
        verticalArrangement = Arrangement.spacedBy(4.dp),
    ) {
        number?.let {
            Text("#$it", style = MaterialTheme.typography.labelMedium, color = MaterialTheme.hapi.hint, modifier = Modifier.align(Alignment.CenterVertically))
        }
        StatusPill(status)
        if (updatedAt > 0L) {
            Text(formatLedgerTime(updatedAt), style = MaterialTheme.typography.bodySmall, color = MaterialTheme.hapi.hint, modifier = Modifier.align(Alignment.CenterVertically))
        }
    }
}

@Composable
private fun BotItemCardView(
    item: BotItem,
    eventsUi: BotItemEventsUi?,
    draftText: String,
    busy: Boolean,
    commentError: FailedLedgerComment?,
    sessionLabel: (String) -> String,
    onOpenSession: (String, ChatOpenTarget?) -> Unit,
    onExpand: () -> Unit,
    onDraftChange: (String) -> Unit,
    onComment: (String) -> Unit,
    onPatch: (LedgerItemAction) -> Unit,
) {
    val tokens = MaterialTheme.hapiTokens
    var expanded by rememberSaveable(item.id) { mutableStateOf(false) }
    val closed = item.status == "done" || item.status == "canceled"
    val snoozed = ledgerItemIsSnoozed(item)
    val expandedLabel = ledgerExpandedLabel(expanded)

    Surface(
        shape = RoundedCornerShape(12.dp),
        color = tokens.secondaryBg,
        border = BorderStroke(1.dp, tokens.border),
        modifier = Modifier.fillMaxWidth().testTag("bot-item-card-${item.number}"),
    ) {
        Column {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .heightIn(min = 48.dp)
                    .clickable(role = Role.Button) {
                        expanded = !expanded
                        // Web `useBotItemEvents` refetches a stale log when its card opens; the ledger keeps no
                        // staleness clock, so opening an item reads its log again — a tick can then refresh it.
                        if (expanded) onExpand()
                    }
                    .semantics { stateDescription = expandedLabel }
                    .testTag("bot-item-expand-${item.number}")
                    .padding(12.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(5.dp)) {
                    ItemMetadata(number = item.number, status = item.status, updatedAt = item.updatedAt)
                    Text(item.title, style = MaterialTheme.typography.titleMedium, fontWeight = FontWeight.SemiBold, color = tokens.fg)
                    val until = item.snoozedUntil
                    if (snoozed && until != null) {
                        Text(
                            text = stringResource(R.string.bots_ledger_item_snoozed_until, formatLedgerTime(until)),
                            style = MaterialTheme.typography.bodySmall,
                            color = MaterialTheme.hapi.hint,
                        )
                    }
                }
                LedgerChevron(expanded)
            }
            if (expanded) {
                HorizontalDivider(color = tokens.divider)
                Column(modifier = Modifier.padding(12.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
                    if (item.detail.isNotBlank()) {
                        Text(item.detail, style = MaterialTheme.typography.bodyMedium, color = tokens.fg)
                    }
                    item.workerSessionId?.let { wid -> LedgerWorkerLink(sessionLabel(wid)) { onOpenSession(wid, null) } }
                    BotItemActionsRow(item, busy, snoozed, onPatch)
                    LedgerSectionHeading(stringResource(R.string.bots_ledger_item_activity))
                    ItemActivity(item.id, eventsUi, onExpand)
                    if (closed) {
                        Text(stringResource(R.string.bots_ledger_item_closed_read_only), style = MaterialTheme.typography.bodySmall, color = MaterialTheme.hapi.hint)
                    } else {
                        BotCommentBox(draftText, busy, commentError, onDraftChange, onComment)
                    }
                }
            }
        }
    }
}

@Composable
private fun ItemActivity(itemId: String, ui: BotItemEventsUi?, onRetry: () -> Unit) {
    val events = remember(ui?.events) { ui?.events.orEmpty().sortedBy { it.seq } }
    if (ui == null || ui.loading) {
        Text(stringResource(R.string.app_loading), style = MaterialTheme.typography.bodySmall, color = MaterialTheme.hapi.hint)
    } else if (ui.failed) {
        LedgerNotice(
            text = stringResource(R.string.bots_ledger_events_failed),
            detail = ui.error,
            onRetry = onRetry,
            retryTag = "bot-item-events-retry-$itemId",
        )
    } else if (events.isEmpty()) {
        Text(stringResource(R.string.bots_ledger_events_empty), style = MaterialTheme.typography.bodySmall, color = MaterialTheme.hapi.hint)
    }
    events.forEach { BotEventLine(it) }
}

private enum class LedgerItemAction {
    DONE, CANCEL, UNSNOOZE, SNOOZE_HOUR, SNOOZE_MORNING;

    fun request(): UpdateBotItemRequest = when (this) {
        DONE -> UpdateBotItemRequest(status = "done")
        CANCEL -> UpdateBotItemRequest(status = "canceled")
        UNSNOOZE -> UpdateBotItemRequest(snoozedUntil = OptionalField.Present(null))
        SNOOZE_HOUR -> UpdateBotItemRequest(snoozedUntil = OptionalField.Present(snoozeOneHourFrom()))
        SNOOZE_MORNING -> UpdateBotItemRequest(snoozedUntil = OptionalField.Present(tomorrowNineAm()))
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun BotItemActionsRow(
    item: BotItem,
    busy: Boolean,
    snoozed: Boolean,
    onPatch: (LedgerItemAction) -> Unit,
) {
    if (item.status == "done" || item.status == "canceled") return
    var armed by remember(item.id) { mutableStateOf<LedgerItemAction?>(null) }
    var snoozeOpen by remember(item.id) { mutableStateOf(false) }

    Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
        FlowRow(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
            HapiButton(
                label = stringResource(if (armed == LedgerItemAction.DONE) R.string.bots_ledger_item_confirm_done else R.string.bots_ledger_item_mark_done),
                enabled = !busy,
                size = HapiButtonSize.Small,
                variant = if (armed == LedgerItemAction.DONE) HapiButtonVariant.Destructive else HapiButtonVariant.Outline,
                modifier = Modifier.heightIn(min = 48.dp).testTag("bot-item-done-${item.id}"),
                onClick = {
                    if (armed == LedgerItemAction.DONE) {
                        armed = null
                        onPatch(LedgerItemAction.DONE)
                    } else {
                        armed = LedgerItemAction.DONE
                        snoozeOpen = false
                    }
                },
            )
            HapiButton(
                label = stringResource(if (armed == LedgerItemAction.CANCEL) R.string.bots_ledger_item_confirm_cancel else R.string.bots_ledger_item_cancel),
                enabled = !busy,
                size = HapiButtonSize.Small,
                variant = if (armed == LedgerItemAction.CANCEL) HapiButtonVariant.Destructive else HapiButtonVariant.Outline,
                modifier = Modifier.heightIn(min = 48.dp).testTag("bot-item-cancel-${item.id}"),
                onClick = {
                    if (armed == LedgerItemAction.CANCEL) {
                        armed = null
                        onPatch(LedgerItemAction.CANCEL)
                    } else {
                        armed = LedgerItemAction.CANCEL
                        snoozeOpen = false
                    }
                },
            )
            HapiButton(
                label = stringResource(if (snoozed) R.string.bots_ledger_item_unsnooze else R.string.bots_ledger_item_snooze),
                enabled = !busy,
                size = HapiButtonSize.Small,
                variant = HapiButtonVariant.Outline,
                modifier = Modifier.heightIn(min = 48.dp).testTag(if (snoozed) "bot-item-unsnooze-${item.id}" else "bot-item-snooze-${item.id}"),
                onClick = {
                    armed = null
                    if (snoozed) onPatch(LedgerItemAction.UNSNOOZE) else snoozeOpen = !snoozeOpen
                },
            )
        }
        if (snoozeOpen && !snoozed) {
            FlowRow(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                HapiButton(
                    label = stringResource(R.string.bots_ledger_item_snooze_hour),
                    enabled = !busy,
                    size = HapiButtonSize.Small,
                    variant = HapiButtonVariant.Secondary,
                    modifier = Modifier.heightIn(min = 48.dp),
                    onClick = { snoozeOpen = false; onPatch(LedgerItemAction.SNOOZE_HOUR) },
                )
                HapiButton(
                    label = stringResource(R.string.bots_ledger_item_snooze_morning, formatLedgerTimeOfDay(tomorrowNineAm())),
                    enabled = !busy,
                    size = HapiButtonSize.Small,
                    variant = HapiButtonVariant.Secondary,
                    modifier = Modifier.heightIn(min = 48.dp),
                    onClick = { snoozeOpen = false; onPatch(LedgerItemAction.SNOOZE_MORNING) },
                )
            }
        }
    }
}

private data class FailedLedgerComment(val text: String, val error: String)

@Composable
private fun BotCommentBox(
    draft: String,
    busy: Boolean,
    failed: FailedLedgerComment?,
    onDraftChange: (String) -> Unit,
    onSubmit: (String) -> Unit,
) {
    var localError by rememberSaveable { mutableStateOf<BotItemDraftError?>(null) }
    val validationError = when (localError) {
        BotItemDraftError.COMMENT_REQUIRED -> stringResource(R.string.bots_ledger_error_comment_required)
        BotItemDraftError.COMMENT_TOO_LONG -> pluralStringResource(R.plurals.bots_ledger_error_comment_too_long, BOT_ITEM_COMMENT_MAX_LENGTH, BOT_ITEM_COMMENT_MAX_LENGTH)
        else -> null
    }

    Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
        LedgerTextField(
            value = draft,
            onValueChange = { localError = null; onDraftChange(it) },
            label = stringResource(R.string.bots_ledger_comment_label),
            placeholder = stringResource(R.string.bots_ledger_comment_placeholder),
            enabled = !busy,
            tag = "bot-comment-field",
        )
        validationError?.let { LedgerErrorText(it) }
        if (failed != null) {
            LedgerNotice(text = failed.error, onRetry = { onSubmit(failed.text) }.takeUnless { busy })
        }
        HapiButton(
            label = stringResource(R.string.bots_ledger_send_comment),
            enabled = !busy,
            size = HapiButtonSize.Small,
            onClick = {
                val problem = validateBotItemComment(draft)
                localError = problem
                if (problem == null) onSubmit(draft.trim())
            },
            modifier = Modifier.align(Alignment.End).heightIn(min = 48.dp).testTag("bot-comment-send"),
        )
    }
}

/** The detail and comment fields use Enter for a newline; submission is explicit. */
@Composable
private fun LedgerTextField(
    value: String,
    onValueChange: (String) -> Unit,
    label: String,
    enabled: Boolean,
    tag: String,
    placeholder: String? = null,
    singleLine: Boolean = false,
) {
    val tokens = MaterialTheme.hapiTokens
    Box(Modifier.fillMaxWidth().testTag(tag)) {
        OutlinedTextField(
            value = value,
            onValueChange = onValueChange,
            label = { Text(label) },
            placeholder = { placeholder?.let { Text(it) } },
            enabled = enabled,
            textStyle = MaterialTheme.typography.bodyLarge,
            singleLine = singleLine,
            minLines = if (singleLine) 1 else 2,
            maxLines = if (singleLine) 1 else 5,
            keyboardOptions = KeyboardOptions(
                capitalization = KeyboardCapitalization.Sentences,
                imeAction = if (singleLine) ImeAction.Next else ImeAction.Default,
            ),
            shape = RoundedCornerShape(8.dp),
            colors = OutlinedTextFieldDefaults.colors(
                focusedBorderColor = tokens.link,
                focusedLabelColor = tokens.link,
                unfocusedBorderColor = tokens.border,
                focusedContainerColor = tokens.bg,
                unfocusedContainerColor = tokens.bg,
            ),
            modifier = Modifier.fillMaxWidth().testTag("$tag-input"),
        )
    }
}

@Composable
private fun LedgerLink(label: String, onClick: () -> Unit) {
    val tokens = MaterialTheme.hapiTokens
    Box(
        modifier = Modifier
            .clip(RoundedCornerShape(8.dp))
            .heightIn(min = 48.dp)
            .clickable(role = Role.Button, onClick = onClick)
            .padding(horizontal = 6.dp, vertical = 6.dp),
        contentAlignment = Alignment.CenterStart,
    ) {
        Text(label, style = MaterialTheme.typography.bodyMedium, color = tokens.link, fontWeight = FontWeight.Medium)
    }
}

@Composable
private fun LedgerWorkerLink(sessionName: String, onClick: () -> Unit) {
    LedgerLink(stringResource(R.string.bots_ledger_item_worker, sessionName), onClick)
}

@Composable
private fun BotWorkersFooter(
    workers: List<BotWorker>,
    open: Boolean,
    onToggle: () -> Unit,
    listMaxHeight: Dp,
    listState: LazyListState,
    sessionLabel: (String) -> String,
    onOpenSession: (String, ChatOpenTarget?) -> Unit,
) {
    val tokens = MaterialTheme.hapiTokens
    val workersLabel = stringResource(R.string.bots_ledger_workers)
    val waiting = remember(workers) { workers.count { it.pendingRequests > 0 } }
    val summary = if (waiting > 0) {
        pluralStringResource(R.plurals.bots_ledger_workers_summary_waiting, workers.size, workers.size, waiting)
    } else {
        pluralStringResource(R.plurals.bots_ledger_workers_summary, workers.size, workers.size)
    }
    val expandedLabel = ledgerExpandedLabel(open)

    // The fixed footer and space behind the gesture handle are one surface.
    // Its divider separates the controls from the list, not from the system bar.
    Column(Modifier.fillMaxWidth().background(tokens.bg)) {
        HorizontalDivider(color = tokens.divider)
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .heightIn(min = 48.dp)
                .clickable(role = Role.Button, onClick = onToggle)
                .semantics { stateDescription = expandedLabel }
                .testTag("bot-workers-footer")
                .padding(horizontal = 16.dp, vertical = 8.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Icon(HapiIcons.ToolUsers, contentDescription = null, tint = MaterialTheme.hapi.hint, modifier = Modifier.size(18.dp))
            Text(
                text = summary,
                style = MaterialTheme.typography.bodyMedium,
                fontWeight = FontWeight.Medium,
                color = tokens.fg,
                maxLines = 2,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.weight(1f),
            )
            LedgerChevron(open)
        }
        if (open) {
            if (workers.isEmpty()) {
                Text(
                    text = stringResource(R.string.bots_ledger_workers_empty),
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.hapi.hint,
                    modifier = Modifier.padding(start = 16.dp, end = 16.dp, bottom = 12.dp),
                )
            } else {
                LazyColumn(
                    modifier = Modifier
                        .fillMaxWidth()
                        .heightIn(max = listMaxHeight)
                        .semantics { paneTitle = workersLabel }
                        .testTag("bot-workers-list"),
                    state = listState,
                    contentPadding = PaddingValues(horizontal = 8.dp, vertical = 4.dp),
                ) {
                    items(workers, key = { it.sessionId }) { worker ->
                        LedgerWorkerRow(worker, sessionLabel(worker.sessionId)) { onOpenSession(worker.sessionId, null) }
                    }
                }
            }
        }
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun LedgerWorkerRow(worker: BotWorker, sessionLabel: String, onOpenSession: () -> Unit) {
    val tokens = MaterialTheme.hapiTokens
    val activity = botWorkerActivity(worker)
    val activityLabel = stringResource(
        when (activity) {
            BotWorkerActivity.BUSY -> R.string.bots_ledger_worker_busy
            BotWorkerActivity.IDLE -> R.string.bots_ledger_worker_idle
            BotWorkerActivity.STOPPED -> R.string.bots_ledger_worker_stopped
        },
    )
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .heightIn(min = 52.dp)
            .clip(RoundedCornerShape(8.dp))
            .clickable(role = Role.Button, onClick = onOpenSession)
            .testTag("bot-worker-${worker.sessionId}")
            .padding(horizontal = 8.dp, vertical = 6.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(3.dp)) {
            Text(sessionLabel, style = MaterialTheme.typography.bodyMedium, color = tokens.fg, fontWeight = FontWeight.Medium, maxLines = 2, overflow = TextOverflow.Ellipsis)
            FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                Text(activityLabel, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.hapi.hint)
                worker.itemNumber?.let { number ->
                    Text(stringResource(R.string.bots_ledger_worker_item, number), style = MaterialTheme.typography.bodySmall, color = MaterialTheme.hapi.hint)
                }
                if (worker.pendingRequests > 0) {
                    Text(
                        text = pluralStringResource(R.plurals.bots_ledger_worker_pending_requests, worker.pendingRequests, worker.pendingRequests),
                        style = MaterialTheme.typography.bodySmall,
                        color = ledgerErrorColor(),
                        fontWeight = FontWeight.Medium,
                    )
                }
            }
        }
        LedgerChevron(expanded = false)
    }
}

@Composable
private fun StatusPill(status: String) {
    val tokens = MaterialTheme.hapiTokens
    val (bg, fg, labelRes) = when (status) {
        "working" -> Triple(tokens.subtleBg, tokens.link, R.string.bots_ledger_item_status_working)
        "waiting" -> Triple(tokens.badgeWarningBg, tokens.badgeWarningText, R.string.bots_ledger_item_status_waiting)
        "needs_you" -> Triple(
            ledgerErrorBackground(),
            ledgerErrorColor(),
            R.string.bots_ledger_item_status_needs_you,
        )
        "done" -> Triple(tokens.badgeSuccessBg, tokens.badgeSuccessText, R.string.bots_ledger_item_status_done)
        "canceled" -> Triple(tokens.subtleBg, MaterialTheme.hapi.hint, R.string.bots_ledger_item_status_canceled)
        else -> Triple(tokens.subtleBg, MaterialTheme.hapi.hint, R.string.bots_ledger_item_status_planned)
    }
    Box(
        modifier = Modifier
            .clip(CircleShape)
            .background(bg)
            .border(1.dp, tokens.border, CircleShape)
            .padding(horizontal = 8.dp, vertical = 2.dp),
    ) {
        Text(
            text = stringResource(labelRes),
            style = MaterialTheme.typography.labelSmall,
            fontWeight = FontWeight.Medium,
            color = fg,
        )
    }
}

@Composable
private fun BotEventLine(event: BotItemEvent) {
    val actor = stringResource(
        when (event.actor) {
            "bot" -> R.string.bots_ledger_actor_bot
            "user" -> R.string.bots_ledger_actor_user
            else -> R.string.bots_ledger_actor_system
        },
    )
    val verb = stringResource(
        when (event.kind) {
            "created" -> R.string.bots_ledger_event_created
            "status" -> R.string.bots_ledger_event_status
            "comment" -> R.string.bots_ledger_event_comment
            "ask" -> R.string.bots_ledger_event_ask
            "answered" -> R.string.bots_ledger_event_answered
            "linked" -> R.string.bots_ledger_event_linked
            "unlinked" -> R.string.bots_ledger_event_unlinked
            else -> R.string.bots_ledger_event_updated
        },
    )
    Column(verticalArrangement = Arrangement.spacedBy(2.dp)) {
        Text(stringResource(R.string.bots_ledger_event_head, actor, verb), style = MaterialTheme.typography.bodyMedium, fontWeight = FontWeight.Medium)
        if (event.createdAt > 0L) {
            Text(formatLedgerTime(event.createdAt), style = MaterialTheme.typography.bodySmall, color = MaterialTheme.hapi.hint)
        }
        if (event.text.isNotBlank()) {
            Text(event.text, style = MaterialTheme.typography.bodyMedium)
        }
    }
}

private fun ledgerStatusLabelRes(status: BotDisplayStatus): Int = when (status.key) {
    BotStatusKey.CREATING -> R.string.bots_status_creating
    BotStatusKey.RUNNING -> R.string.bots_status_running
    BotStatusKey.PAUSED -> R.string.bots_status_paused
    BotStatusKey.FAILED -> R.string.bots_status_failed
    BotStatusKey.MACHINE_OFFLINE -> R.string.bots_status_machine_offline
}

@Composable
private fun ledgerItemIsSnoozed(item: BotItem): Boolean {
    val until = item.snoozedUntil ?: return false
    var snoozed by remember(until) { mutableStateOf(isBotItemSnoozed(item)) }
    LaunchedEffect(until) {
        val remaining = until - System.currentTimeMillis()
        if (remaining > 0L) delay(remaining)
        snoozed = false
    }
    return snoozed
}

@Composable
private fun formatLedgerTime(epochMs: Long): String {
    val locale = LocalConfiguration.current.locales[0] ?: Locale.getDefault()
    return DateFormat.getDateTimeInstance(DateFormat.SHORT, DateFormat.SHORT, locale).format(Date(epochMs))
}

@Composable
private fun formatLedgerTimeOfDay(epochMs: Long): String =
    android.text.format.DateFormat.getTimeFormat(LocalContext.current).format(Date(epochMs))
