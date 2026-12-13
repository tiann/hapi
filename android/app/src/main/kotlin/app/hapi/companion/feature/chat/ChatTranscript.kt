package app.hapi.companion.feature.chat

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.gestures.scrollBy
import androidx.compose.foundation.interaction.DragInteraction
import androidx.compose.foundation.interaction.collectIsDraggedAsState
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyListLayoutInfo
import androidx.compose.foundation.lazy.LazyListState
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import app.hapi.companion.ui.components.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.runtime.snapshotFlow
import androidx.compose.runtime.saveable.rememberSaveableStateHolder
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.clipToBounds
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.draw.drawWithContent
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.input.key.onPreviewKeyEvent
import androidx.compose.ui.input.pointer.PointerEventPass
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.input.nestedscroll.NestedScrollConnection
import androidx.compose.ui.input.nestedscroll.NestedScrollSource
import androidx.compose.ui.input.nestedscroll.nestedScroll
import androidx.compose.ui.unit.Velocity
import androidx.compose.ui.layout.LayoutCoordinates
import androidx.compose.ui.layout.layout
import androidx.compose.ui.layout.onGloballyPositioned
import androidx.compose.ui.layout.onSizeChanged
import androidx.compose.ui.layout.positionInRoot
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.pluralStringResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.hideFromAccessibility
import androidx.compose.ui.semantics.role
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import app.hapi.companion.ui.components.HapiIcons
import app.hapi.companion.ui.theme.hapi
import app.hapi.companion.ui.theme.hapiTokens
import app.hapi.companion.R
import app.hapi.companion.feature.chat.blocks.UserTextBlockView
import app.hapi.data.store.ChatHistoryPagingState
import app.hapi.protocol.chat.AggregatedAssistantMeta
import app.hapi.protocol.chat.AgentEventBlock
import app.hapi.protocol.chat.AgentReasoningBlock
import app.hapi.protocol.chat.AgentTextBlock
import app.hapi.protocol.chat.ChatBlock
import app.hapi.protocol.chat.CliOutputBlock
import app.hapi.protocol.chat.CodexReviewBlock
import app.hapi.protocol.chat.GeneratedImageBlock
import app.hapi.protocol.chat.ToolCallBlock
import app.hapi.protocol.chat.ToolGroupBlock
import app.hapi.protocol.chat.UserTextBlock
import app.hapi.protocol.chat.VisibleChatBlock
import app.hapi.protocol.chat.buildMessageMetadataLabels
import app.hapi.protocol.chat.messageMetadataForBlock
import app.hapi.protocol.chat.visibleBlockRole
import app.hapi.protocol.wire.SessionReadState
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.flow.filterNotNull
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlin.math.abs
import androidx.compose.runtime.CompositionLocalProvider
import app.hapi.companion.feature.chat.blocks.LocalSearchMatch
import app.hapi.companion.feature.chat.blocks.LocalSearchWordAnchor
import app.hapi.companion.feature.chat.blocks.LocalStreamingBlocks
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.coroutines.yield

private const val HISTORY_KEY = "chat-history-control"

/** Where a search jump's word lands in the window: a third down from the top (web `scrollIntoView`). */
private const val SEARCH_WORD_ANCHOR_FRACTION = 0.32f

/**
 * Snapshot of the blocks the reader had already seen when they left the tail
 * (web `UnseenWatermark`): compared against the blocks now in the window to
 * answer "how much new content is below me". Tracks localId beside the block
 * id because a block's id is not stable — an optimistic row is replaced by
 * the stored row carrying the same localId under a new server id — so
 * without it the reader's own message would read as new content the moment
 * its echo arrives.
 */
internal data class UnseenWatermark(val ids: Set<String>, val localIds: Set<String>)

/** Web `createUnseenWatermark`: what the window held, in both of its ids. */
internal fun createUnseenWatermark(blocks: List<VisibleChatBlock>): UnseenWatermark {
    val ids = HashSet<String>()
    val localIds = HashSet<String>()
    for (block in blocks) {
        ids.add(block.stableId)
        if (block is ToolGroupBlock) {
            // A display-mode switch can replace a group with its member
            // tool-call blocks: keep those ids too, so the same historical
            // tools are not reported as new content.
            for (tool in block.tools) {
                ids.add(tool.id)
                tool.localId?.let(localIds::add)
            }
        }
        localIdOf(block)?.let(localIds::add)
    }
    return UnseenWatermark(ids, localIds)
}

/** The localId a block carries, or null where the kind has none (web `getLocalId`). */
private fun localIdOf(block: VisibleChatBlock): String? = when (block) {
    is ToolGroupBlock -> null
    is ChatBlock -> when (block) {
        is UserTextBlock -> block.localId
        is AgentTextBlock -> block.localId
        is AgentReasoningBlock -> block.localId
        is CodexReviewBlock -> block.localId
        is CliOutputBlock -> block.localId
        is GeneratedImageBlock -> block.localId
        is ToolCallBlock -> block.localId
        is AgentEventBlock -> null
    }
}

/** Web `isKnownBlock`: the watermark saw this block, by either id, or as a group it absorbed. */
private fun isKnownBlock(block: VisibleChatBlock, watermark: UnseenWatermark): Boolean {
    if (block.stableId in watermark.ids) return true
    val localId = localIdOf(block)
    if (localId != null && localId in watermark.localIds) return true
    // A lone tool-call renders under its own id until a second eligible tool
    // arrives and absorbs it into a group; match on the member ids so the
    // absorption itself is not read as new content.
    if (block is ToolGroupBlock) {
        return block.firstToolId in watermark.ids || block.lastToolId in watermark.ids
    }
    return false
}

/**
 * Web `countUnseenBlocks`: the rendered rows that appeared after the last
 * block the watermark knows about — what the reader would find by scrolling
 * down. Adjacent assistant blocks are one card; count exactly even past the
 * visual cap, because the accessibility label uses the full count. Anchor-based, not timestamp-based: the window is not monotonic in
 * time, and prepended history lands before the anchor, so it is free. If
 * every seen block was trimmed out of the window, nothing is claimed rather
 * than the whole window being called new.
 */
internal fun countUnseenBlocks(blocks: List<VisibleChatBlock>, watermark: UnseenWatermark?): Int {
    if (watermark == null || watermark.ids.isEmpty()) return 0
    var rows = 0
    var roleToRight: String? = null
    for (index in blocks.lastIndex downTo 0) {
        val block = blocks[index]
        val known = isKnownBlock(block, watermark)
        if (roleToRight == null && known) return 0
        val role = visibleBlockRole(block)
        // Count the row on the right of this edge, including the edge to the
        // anchor. Adjacent assistant blocks are still one message; user and
        // system blocks always count individually. With no anchor, return zero.
        if (roleToRight != null && (roleToRight != "assistant" || role != "assistant")) rows++
        if (known) return rows
        roleToRight = role
    }
    return 0
}

/** The cap the pill shows before it stops counting ("99+", web `HappyThread`). */
internal const val UNSEEN_COUNT_CAP: Int = 99

// --------------------------------------------------- pull to load older (P6s) --

/**
 * How far the top of the thread is pulled before letting go asks for the page
 * before it. A finger's own reach — the same 64dp the web's pull-to-refresh
 * arms at — and the point the top row's words change from "keep pulling" to
 * "release".
 */
internal const val PULL_LOAD_TRIGGER_DP = 64f

/**
 * A pull past the top of the thread: [PULLING] says keep going, [READY] says
 * the release will load, [IDLE] is no pull at all (nothing is drawn).
 */
internal enum class PullToLoadPhase { IDLE, PULLING, READY }

/** Where a pull stands, given how far past the top the finger has dragged it. */
internal fun pullToLoadPhase(distancePx: Float, triggerPx: Float): PullToLoadPhase = when {
    distancePx <= 0f -> PullToLoadPhase.IDLE
    triggerPx > 0f && distancePx >= triggerPx -> PullToLoadPhase.READY
    else -> PullToLoadPhase.PULLING
}

/** Whether letting go now asks for the page before the window. */
internal fun pullToLoadRelease(phase: PullToLoadPhase, canLoad: Boolean): Boolean =
    canLoad && phase == PullToLoadPhase.READY

/**
 * What the viewport reports to the view model: whether the reader follows the
 * tail, and whether a page before the window is wanted now — a window too
 * short to scroll, or a reader who reached the top.
 *
 * A pull under the finger is NOT answered here: the release asks for the same
 * page, and the automatic top report would ask for it a moment earlier and
 * then again, which is the double load P6s closes. A target being located owns
 * the viewport too.
 */
internal fun readingDemand(
    following: Boolean,
    locating: Boolean,
    short: Boolean,
    nearTop: Boolean,
    pulling: Boolean,
): Pair<Boolean, Boolean> =
    following to (!locating && !pulling && (short || (!following && nearTop)))

/** Estimate only as far as the viewport budget; a distant prefix never needs walking in full. */
internal inline fun withinHistoryPrefetchDistance(firstIndex: Int, firstOffset: Int, viewportHeight: Int, heightAt: (Int) -> Int): Boolean {
    var remaining = viewportHeight - firstOffset
    if (remaining < 0) return false
    for (index in 0 until firstIndex) {
        remaining -= heightAt(index)
        if (remaining < 0) return false
    }
    return true
}

// ------------------------------------------------- nested scroll tail gate (P6s) --

/**
 * Web `useInnerScrollGuard`: while a reader scrolls INSIDE a card (a
 * reasoning panel, a long result) the thread stops chasing its tail — the
 * follow correction would otherwise drag the list out from under the finger
 * every time the agent wrote a line. It resumes once that panel reports it has
 * nothing left to consume (the reader scrolled it back to its end), which the
 * nested scroll system says by handing the delta back to this node.
 *
 * Installed on the thread's own container, so it sees the LazyColumn's scroll
 * and an inner card's scroll alike: the list's own frames are left to the
 * follow logic (`ownScrolling`), anything else that consumed is a card's.
 */
internal class InnerScrollGuard {
    var paused by mutableStateOf(false)
        private set

    /**
     * The thread itself is the reader's again (a drag on the list, or the list
     * back at its end): a card's pause ends with it, so a panel closed without
     * its last scroll cannot leave the thread off the tail for the rest of the
     * session.
     */
    fun resume() {
        paused = false
    }

    /** One nested-scroll report; returns whether the tail is paused after it. */
    fun onPostScroll(consumedY: Float, availableY: Float, ownScrolling: Boolean): Boolean {
        paused = when {
            // The thread itself is moving: its own logic owns the follow.
            ownScrolling -> paused
            // A card consumed the delta: the reader is reading inside it.
            consumedY != 0f -> true
            // A card could take no more: it is back at its end.
            availableY != 0f -> false
            else -> paused
        }
        return paused
    }
}

// ------------------------------------------------------ transient scrollbar (P6s) --

/** How long the scrollbar stays after the last movement before it is gone (P6s: one second). */
internal const val SCROLL_BAR_FADE_MS = 1_000L

/** The shortest a thumb is drawn, as a fraction of the track: a long conversation still has a grabbable-looking mark. */
internal const val SCROLL_BAR_MIN_HEIGHT_FRACTION = 0.08f

/** The thumb of the thread's transient scrollbar, as fractions of its track. */
internal data class ScrollBarThumb(val topFraction: Float, val heightFraction: Float)

/**
 * The scrollbar's thumb for a window of [totalCount] rows of which
 * [visibleCount] are on screen, [firstVisibleIndex] rows in and
 * [firstVisibleOffsetFraction] of the way through the first of them. Null when
 * there is nothing to scroll (a conversation that fits its viewport shows no
 * scrollbar at all).
 */
internal fun scrollBarThumb(
    firstVisibleIndex: Int,
    firstVisibleOffsetFraction: Float,
    visibleCount: Int,
    totalCount: Int,
): ScrollBarThumb? {
    if (totalCount <= 1 || visibleCount <= 0 || visibleCount >= totalCount) return null
    val height = (visibleCount.toFloat() / totalCount).coerceIn(SCROLL_BAR_MIN_HEIGHT_FRACTION, 1f)
    val maxFirst = (totalCount - visibleCount).toFloat()
    if (maxFirst <= 0f) return null
    val position = (firstVisibleIndex + firstVisibleOffsetFraction.coerceIn(0f, 1f)).coerceIn(0f, maxFirst)
    return ScrollBarThumb(topFraction = position / maxFirst * (1f - height), heightFraction = height)
}

/**
 * How visible the scrollbar is [nowMs] after the last movement: full while a
 * finger drags, then one second of fade. It is drawn only — the thread's
 * touches are never taken by it.
 */
internal fun scrollBarAlpha(
    nowMs: Long,
    lastMovementAt: Long,
    dragging: Boolean,
    fadeMs: Long = SCROLL_BAR_FADE_MS,
): Float {
    if (dragging) return 1f
    if (fadeMs <= 0L) return 0f
    val elapsed = nowMs - lastMovementAt
    if (elapsed <= 0L) return 1f
    if (elapsed >= fadeMs) return 0f
    return 1f - elapsed.toFloat() / fadeMs.toFloat()
}

// --------------------------------------------------------- branch at a message (P6s) --

/**
 * Web `MessageActions`' branch entry, gated the way the hub will judge it: a
 * row is branchable only where the conversation has a native point the hub can
 * cut at (`invokedAt` — the agent has taken the message; a send still in the
 * box has none), with something to name that point by (its local id, or its
 * thread key for a hub-stored row), and with the history gate permitting a
 * message-level fork. Anything else would draw a button whose only outcome is
 * the hub's refusal.
 */
internal fun canBranchAtMessage(
    role: String,
    localId: String?,
    messageAnchorId: String?,
    invokedAt: Long?,
    gate: ChatHistoryGate?,
): Boolean {
    if (gate == null || invokedAt == null) return false
    if (localId.isNullOrBlank() && messageAnchorId.isNullOrBlank()) return false
    return gate.permits(role, HistoryIntent.MESSAGE)
}


/** Positive-order keys preserve the TOP reading anchor, including tall rows
 * whose bottom is still streaming. Ordinary prepends never request a jump. */
@Composable
internal fun ChatTranscript(
    state: ChatUiState,
    paging: ChatHistoryPagingState,
    jumpToken: Long,
    jumpingLatest: Boolean,
    onViewport: (Boolean, Boolean) -> Unit,
    onLayout: (Long, Boolean) -> Unit,
    onRetryHistory: () -> Unit,
    onJumpToLatest: () -> Unit,
    /**
     * Ask for one forward page of the gap between a search-jump context
     * window and the live head (web `onLoadNewer`). [preserveMessageId] is the
     * topmost visible row — the one the page's old-end trim must not take
     * away. `null` when nothing has been laid out yet.
     */
    onLoadNewer: (preserveMessageId: String?) -> Unit = {},
    foreground: Boolean = true,
    onTailDisplayed: (Long?, SessionReadState?) -> Unit = { _, _ -> },
    modifier: Modifier = Modifier,
    listState: LazyListState = rememberLazyListState(),
    readingState: TranscriptReadingState = rememberTranscriptReadingState(state.sessionId),
    messageAggregates: Map<String, AggregatedAssistantMeta> = emptyMap(),
    onShowMessageInfo: (VisibleChatBlock) -> Unit = {},
    onShareTurn: (VisibleChatBlock) -> Unit = {},
    onBranchMessage: ((localId: String?, messageId: String?) -> Unit)? = null,
    /**
     * The message on its way to the agent that the thread shows after its own
     * messages, for as long as the agent has not taken it (web
     * `PendingUserMessages`): at most one, the first in line while the agent is free.
     */
    waitingRow: ThreadWaitingRow? = null,
    onOpenWaitingActions: (() -> Unit)? = null,
    targetMessageId: String? = null,
    /** The word that jump carried and where it first hits the located message (web `searchTarget`). */
    targetSearch: SearchMatchTarget? = null,
    targetVersion: Int = 0,
    targetScrollPending: Boolean = true,
    onTargetConsumed: () -> Unit = {},
    /**
     * The header's own height, as the screen above measured it (P6s): a wide
     * header's metadata row can wrap and grow, and a reader who is not at the
     * tail keeps the row they were on where it is when it does — the change is
     * taken out of the scroll, never out of the thread's own padding.
     */
    headerHeightPx: Int = 0,
    /** Includes the unresolved/raw-ID phase, before there is a row to center. */
    locatingMessage: Boolean = targetMessageId != null && targetScrollPending,
    onFirstContentDraw: () -> Unit = {},
    windowKeys: TranscriptWindowKeys = rememberTranscriptWindowKeys(state),
) {
    val rowState = rememberSaveableStateHolder()
    val stateKeys = remember(state.sessionId) { mutableSetOf<String>() }
    val rows = state.blocks
    val targetRow = remember(rows, windowKeys, targetMessageId) {
        targetMessageId?.let { id ->
            rows.withIndex().firstNotNullOfOrNull { (index, row) ->
                when {
                    row.stableId == id -> LocateRow(index + 1, windowKeys[index], memberId = null)
                    (row as? ToolGroupBlock)?.tools?.any { it.id == id } == true -> LocateRow(index + 1, windowKeys[index], id)
                    else -> null
                }
            }
        }
    }
    val currentTargetId by rememberUpdatedState(targetMessageId)
    val targetPending by rememberUpdatedState(targetScrollPending)
    val locatingNow by rememberUpdatedState(locatingMessage)
    var targetHandled by remember(state.sessionId, listState, targetMessageId, targetVersion) { mutableStateOf(false) }
    // Pending can turn on after the raw ID is resolved to the same block ID.
    // Keep the effect alive when successful consumption then turns pending off.
    val locateRequested = targetScrollPending || targetHandled
    var targetCancelled by remember(state.sessionId, listState, targetMessageId, targetVersion) { mutableStateOf(false) }
    var targetBounds by remember(state.sessionId, listState, targetMessageId, targetVersion, targetRow?.key) {
        mutableStateOf<LocateBounds?>(null)
    }
    var viewportTop by remember(state.sessionId, listState, targetMessageId, targetVersion, locateRequested) {
        mutableStateOf<Float?>(null)
    }
    // Where the highlighted word landed, in root coordinates (web `scrollIntoView`).
    var wordAnchorY by remember(state.sessionId, targetMessageId, targetVersion) { mutableStateOf<Float?>(null) }
    // The assistant's live tail: its trailing part, while the turn is on
    // (`reasoning.tsx` `isStreaming`). Reasoning is what the web streams as a
    // card of its own; prose is what a streaming fence can still be writing
    // (P7a — the markdown pass reads the same set to hold an unclosed mermaid
    // fence at its source). Nothing is live once the turn ends.
    //
    // Keyed on the id rather than on the block list: a token arrives as a new
    // list holding the same live block, and the set it names has not changed.
    val liveTailId = remember(state.blocks, state.header.thinking) {
        if (!state.header.thinking) {
            null
        } else {
            state.blocks.lastOrNull()
                ?.takeIf { it is AgentReasoningBlock || it is AgentTextBlock }
                ?.stableId
        }
    }
    val streamingBlocks = remember(liveTailId) { liveTailId?.let(::setOf) ?: emptySet() }
    val heights = remember(state.sessionId) { mutableMapOf<String, Int>() }
    // The history row's own height, as last laid out (the 1px anchor while it draws nothing).
    var historyHeight by remember(state.sessionId) { mutableIntStateOf(0) }
    // Web `showSessionSummaryInChat` (the Display setting): copy keeps the
    // agent's summary trailer only while the chat shows that summary.
    val showSessionSummaryInChat = LocalChatInteractions.current?.showSessionSummaryInChat == true
    val responseFooterMemo = remember(state.sessionId) { ResponseFooterMemo() }
    val responseFooters = remember(responseFooterMemo, state.blocks, messageAggregates, showSessionSummaryInChat) {
        responseFooterMemo.build(state.blocks, messageAggregates, showSessionSummaryInChat)
    }
    // Where the web's messages start and end among the rows (see [messageLayout]).
    val layoutMemo = remember(state.sessionId) { MessageLayoutMemo() }
    val messages = remember(layoutMemo, state.blocks) { layoutMemo.layout(state.blocks) }
    val density = LocalDensity.current
    val estimatedHeight = with(density) { 100.dp.roundToPx() }
    val isDragged by listState.interactionSource.collectIsDraggedAsState()
    // Restore intent with LazyListState, otherwise the first tail effect
    // overwrites a saved history position on navigation/activity recreation.
    var followsTail by readingState::followsTail
    // The "N new messages" pill (web `useUnseenBlockCount`): the watermark of
    // what was seen is taken in this recomposition, the moment the reader
    // leaves the tail, and cleared on return — so the first frame after
    // leaving already reports 0 rather than a stale count. It is seeded from
    // the reading state the session was left in: returning to a session that
    // was left in history mode is not a fresh leave, and captures nothing.
    var unseenLeftTailAt by remember(state.sessionId) { mutableStateOf(followsTail) }
    var unseenWatermark by remember(state.sessionId) { mutableStateOf<UnseenWatermark?>(null) }
    if (followsTail != unseenLeftTailAt) {
        unseenLeftTailAt = followsTail
        unseenWatermark = if (followsTail) null else createUnseenWatermark(state.blocks)
    }
    val unseenCount = remember(state.blocks, unseenWatermark) { countUnseenBlocks(state.blocks, unseenWatermark) }
    var consumedJumpToken by rememberSaveable(state.sessionId) { mutableLongStateOf(0) }
    var correctingTail by remember(state.sessionId) { mutableStateOf(false) }
    var correctingTarget by remember(state.sessionId) { mutableStateOf(false) }
    var renderedHistoryVersion by remember(state.sessionId) { mutableLongStateOf(-1) }
    var renderedMessagesVersion by remember(state.sessionId) { mutableLongStateOf(-1) }
    val currentRows by rememberUpdatedState(rows)
    val currentWindowKeys by rememberUpdatedState(windowKeys)
    // If a delivered version reaches composition before the waiting projection,
    // there is already a row under that key; never insert a second copy.
    val rowIDs = windowKeys.members
    val pending = waitingRow?.takeUnless { it.presentationKey in rowIDs }
    val currentWaiting by rememberUpdatedState(pending)
    val waitingItemKey = pending?.presentationKey
    val lastItemIndex = rows.size + if (pending != null) 1 else 0
    val hasTimelineContent = lastItemIndex > 0
    var entryPositionRequested by remember(state.sessionId, listState) { mutableStateOf(false) }
    var previousPendingKey by remember(state.sessionId, listState) { mutableStateOf<String?>(null) }
    var firstViewportReady by remember(state.sessionId, listState) { mutableStateOf(false) }
    // One composition swaps the placeholder and the transcript. Do not derive
    // the skeleton from network completion and the draw gate independently.
    val awaitingFirstViewport = !firstViewportReady && (hasTimelineContent || locatingMessage)
    // The list state is owned above this screen and normally exists before the first
    // page. Its default index (0) isn't the initial viewport for a live chat. Request
    // the tail in the first content commit, not in an effect reacting to a rendered
    // layout; that old order visibly painted the oldest rows first on every entry.
    // Never replace a saved reading position when this screen is restored.
    SideEffect {
        val firstContent = hasTimelineContent && !entryPositionRequested
        val newWaiting = waitingItemKey != null && waitingItemKey != previousPendingKey
        if (targetMessageId != null) readingState.followsTail = false
        if (targetMessageId == null && (firstContent || newWaiting) && readingState.followsTail &&
            !isDragged && !listState.isScrollInProgress) {
            // A new optimistic bubble lands at its final position at once.
            // An echo or acknowledgement never asks the list to move again.
            listState.requestScrollToItem(lastItemIndex, Int.MAX_VALUE)
        }
        if (firstContent) entryPositionRequested = true
        previousPendingKey = waitingItemKey
    }
    val currentIDs by rememberUpdatedState(rowIDs)
    val currentState by rememberUpdatedState(state)
    val currentJumpToken by rememberUpdatedState(jumpToken)
    val reportViewport by rememberUpdatedState(onViewport)
    val reportLayout by rememberUpdatedState(onLayout)
    val reportTail by rememberUpdatedState(onTailDisplayed)
    // Receipt eligibility belongs to a draw of this version, not just a
    // measure. A fresh token also distinguishes leaving/returning to foreground
    // or retrying a sync without a messagesVersion change. A waiting row is
    // real visible content too: a thread that holds only the pending prompt
    // still shows its reader everything there is to see.
    val eligibleReadRevision = state.readThroughRevision.takeIf {
        foreground && !state.isSyncingTail && !state.isInitialLoading && !state.loadFailed && !state.loadRetrying &&
            state.warning == null && !state.requiresLatestReset && (rows.isNotEmpty() || currentWaiting != null)
    }
    val readDrawToken = remember(state.historyVersion, state.messagesVersion, rows, eligibleReadRevision, state.renderedReadState) {
        eligibleReadRevision?.let { Any() }
    }
    val currentReadDrawToken by rememberUpdatedState(readDrawToken)
    val currentEligibleReadRevision by rememberUpdatedState(eligibleReadRevision)
    var drawnReadToken by remember(state.sessionId, listState) { mutableStateOf<Any?>(null) }
    val drawDispatches = remember(state.sessionId, listState) { TranscriptDrawDispatches() }
    val drawNotificationScope = rememberCoroutineScope()
    val reportFirstDraw by rememberUpdatedState(onFirstContentDraw)
    val requestNewerPage by rememberUpdatedState(onLoadNewer)
    // Forward paging: a search jump's window stops short of the read head, so
    // the list's own bottom is the end of the loaded rows rather than the end
    // of the conversation. The reader asks for the next page from there (web
    // `requestForwardPage`), or — when a coalesced window renders shorter than
    // the viewport — straight away, since no scroll could ever ask. One request
    // per applied window: `historyVersion` moves as each page lands, and the
    // stamp is what keeps a layout frame from asking twice for the same one.
    var forwardRequestedAt by remember(state.sessionId) { mutableLongStateOf(-1L) }

    // ------------------------------------------- P6s: pull, inner scroll, scrollbar --
    // The pull past the top: how far the finger has taken it, which decides
    // the two words the top row says, and whether letting go loads.
    val pullTriggerPx = with(density) { PULL_LOAD_TRIGGER_DP.dp.toPx() }
    var pullDistance by remember(state.sessionId) { mutableFloatStateOf(0f) }
    val pullPhase = pullToLoadPhase(pullDistance, pullTriggerPx)
    val pullPhaseNow by rememberUpdatedState(pullPhase)
    // A reader inside a card takes the thread off the tail while it moves.
    val innerScrollGuard = remember(state.sessionId) { InnerScrollGuard() }
    val canPullLoadNow = rememberUpdatedState(state.hasMore && !state.isLoadingOlder && !state.isSyncingTail)
    val requestOlderPage = rememberUpdatedState(onRetryHistory)
    // One connection for both: the pull is an over-scroll of the top the list
    // itself cannot take, an inner card's scroll is what the list did NOT
    // consume.
    val nestedConnection = remember(state.sessionId, listState) {
        object : NestedScrollConnection {
            override fun onPreScroll(available: Offset, source: NestedScrollSource): Offset {
                if (source != NestedScrollSource.Drag) return Offset.Zero
                // Only a downward drag the list cannot follow — a thread at its
                // top — is a pull; anything else is the list's own scroll.
                if (available.y <= 0f || listState.canScrollBackward) return Offset.Zero
                if (!canPullLoadNow.value) return Offset.Zero
                pullDistance = (pullDistance + available.y).coerceAtMost(pullTriggerPx * 2f)
                return Offset(0f, available.y)
            }

            override fun onPostScroll(consumed: Offset, available: Offset, source: NestedScrollSource): Offset {
                if (source == NestedScrollSource.Drag) {
                    innerScrollGuard.onPostScroll(
                        consumedY = consumed.y,
                        availableY = available.y,
                        ownScrolling = listState.isScrollInProgress,
                    )
                }
                return Offset.Zero
            }

            override suspend fun onPreFling(available: Velocity): Velocity {
                val release = pullToLoadRelease(pullToLoadPhase(pullDistance, pullTriggerPx), canPullLoadNow.value)
                pullDistance = 0f
                if (release) requestOlderPage.value()
                return Velocity.Zero
            }
        }
    }

    fun measuredForwardDemand(): ForwardPageDemand? {
        val window = currentState
        if (!window.hasMoreNewer || window.isLoadingOlder || locatingNow || listState.canScrollForward ||
            renderedHistoryVersion != window.historyVersion || renderedMessagesVersion != window.messagesVersion
        ) return null
        val info = listState.layoutInfo
        val current = currentRows
        if (!layoutMatchesTranscript(info, current.size, currentWindowKeys, currentWaiting?.presentationKey)) return null
        val first = info.visibleItemsInfo.firstOrNull { it.index >= 1 }
        val anchorId = first?.let { current.getOrNull(it.index - 1)?.stableId }
        return ForwardPageDemand(window.historyVersion, window.messagesVersion, anchorId)
    }

    LaunchedEffect(state.sessionId, listState) {
        var lastVersion = -1L
        var lastDisplayedRevision: Long? = null
        var readerWasScrolling = false
        // The same window publishes many revisions while streaming; the set
        // itself is stable, so compare against the previous instance instead
        // of copying it into a second set on every report.
        var previousIDs: Set<String>? = null
        var previousVisibleHeight = 0
        var lastReadingDemand: Pair<Boolean, Boolean>? = null
        snapshotFlow {
            val info = listState.layoutInfo
            val current = currentRows
            val height = info.viewportEndOffset - info.viewportStartOffset
            // Wait until visible keys occupy their NEW indices. A same-size
            // bounded-window replacement is not identified by count alone.
            val currentWaitingKey = currentWaiting?.presentationKey
            val matches = renderedHistoryVersion == currentState.historyVersion &&
                renderedMessagesVersion == currentState.messagesVersion && height > 0 &&
                info.visibleItemsInfo.isNotEmpty() && layoutMatchesTranscript(info, current.size, currentWindowKeys, currentWaitingKey)
            val atBottom = !listState.canScrollForward
            val canScrollBack = listState.canScrollBackward
            val short = !canScrollBack && atBottom
            val scrolling = listState.isScrollInProgress
            val ownScroll = correctingTail || correctingTarget
            val following = followsTail && currentTargetId == null && !currentState.hasMoreNewer
            val locating = currentTargetId != null && locatingNow && !targetHandled
            // During a user gesture, the collector can switch from follow to reading
            // on this very report. Only skip the distance when no such switch is possible.
            val needNearTop = matches && !short && !locating && (!following || (scrolling && !ownScroll))
            val nearTop = needNearTop && (!canScrollBack || withinHistoryPrefetchDistance(
                listState.firstVisibleItemIndex, listState.firstVisibleItemScrollOffset, height,
            ) { index ->
                // Measured row heights include their role-based top gap.
                if (index == 0) historyHeight else heights[currentWindowKeys.getOrNull(index - 1)] ?: estimatedHeight
            })
            LayoutReport(
                version = currentState.historyVersion,
                readRevision = currentEligibleReadRevision,
                tailDrawn = currentReadDrawToken != null && currentReadDrawToken === drawnReadToken,
                matches = matches,
                hasContent = current.isNotEmpty() || currentWaitingKey != null,
                short = short,
                nearTop = nearTop,
                atBottom = atBottom,
                scrolling = scrolling,
                ownScroll = ownScroll,
                // The loaded window stops short of the head: its bottom is the
                // end of the rows on hand, not the conversation's, so it never
                // counts as following the live tail (web `searchTargetHistoryLock`).
                following = following,
                locating = locating,
                ids = currentIDs,
                visibleHeight = info.visibleItemsInfo.sumOf { it.size },
            )
        }.collect { report ->
            if (report.readRevision == null || !report.following || !report.atBottom || report.scrolling) {
                lastDisplayedRevision = null
            }
            if (!report.matches) return@collect
            // Back at the thread's end: whatever a card was holding is over,
            // and the follow may take the tail again (P6s).
            if (report.atBottom && !report.scrolling) innerScrollGuard.resume()
            if (report.hasContent && !firstViewportReady) {
                // Don't adopt the first, uncorrected position as the reader's
                // anchor. Search opens only once its target has been positioned
                // (or the locate has ended); probing layout must still work.
                if (report.following && !report.atBottom) return@collect
                if (!report.locating) firstViewportReady = true
            }
            if (report.scrolling && !report.ownScroll) {
                readerWasScrolling = true
                followsTail = false
            } else if (!report.scrolling && readerWasScrolling) {
                followsTail = currentTargetId == null && report.atBottom && !currentState.hasMoreNewer
                readerWasScrolling = false
            }
            val following = followsTail && currentTargetId == null && !currentState.hasMoreNewer
            // A pull under the finger owns the top: its release is the load,
            // and the automatic near-top report would ask for the same page
            // twice (P6s).
            val demand = readingDemand(
                following = following,
                locating = report.locating,
                short = report.short,
                nearTop = report.nearTop,
                pulling = pullPhaseNow != PullToLoadPhase.IDLE,
            )
            if (demand != lastReadingDemand) {
                lastReadingDemand = demand
                reportViewport(demand.first, demand.second)
            }
            if (report.readRevision != null && report.tailDrawn && following && report.atBottom && !report.scrolling &&
                report.readRevision != lastDisplayedRevision) {
                lastDisplayedRevision = report.readRevision
                reportTail(report.readRevision, currentState.renderedReadState)
            }
            if (report.version != lastVersion) {
                val seen = previousIDs
                val progress = seen == null || report.ids.any { it !in seen } ||
                    (report.ids === seen && report.visibleHeight > previousVisibleHeight + 1)
                lastVersion = report.version
                reportLayout(report.version, progress)
            }
            previousIDs = report.ids
            previousVisibleHeight = report.visibleHeight
        }
    }

    // Forward paging needs all three to line up: an applied window, its
    // measured bottom, and no active locate. Observe the unlock even when the
    // short window cannot scroll and its rows and versions remain unchanged.
    LaunchedEffect(state.sessionId, listState) {
        snapshotFlow { measuredForwardDemand() }.filterNotNull().collect { demand ->
            // A state change can happen between the snapshot and dispatch. Do not
            // turn a stale measured index into an anchor in the replacement window.
            if (demand.historyVersion == forwardRequestedAt || demand != measuredForwardDemand()) return@collect
            forwardRequestedAt = demand.historyVersion
            requestNewerPage(demand.anchorId)
        }
    }

    LaunchedEffect(isDragged) {
        if (isDragged) {
            followsTail = false
            // A finger on the thread itself is not a card's scroll.
            innerScrollGuard.resume()
            // Publish history mode at gesture start, before a live update can
            // use tail-mode trimming while the reader is moving away.
            // snapshotFlow observes followsTail and reports actual demand;
            // do not cancel a valid near-top load on every new finger-down.
        }
    }
    LaunchedEffect(state.sessionId, jumpToken, targetMessageId != null) {
        if (targetMessageId != null) return@LaunchedEffect
        if (jumpToken > 0 && jumpToken != consumedJumpToken) followsTail = true
        // Tokens are scoped to the ViewModel; it may restart at zero after
        // process recreation. Rebase without treating zero as a jump.
        consumedJumpToken = jumpToken
    }

    // layoutInfo changes on every scroll frame. Reading it in composition
    // invalidates the ENTIRE transcript, even while browsing old messages.
    // Observe tail geometry in an effect instead; drop geometry observation
    // altogether while not following. collectLatest cancels our correction
    // immediately when a reader takes over the scroll.
    LaunchedEffect(state.sessionId, listState) {
        snapshotFlow {
            if (currentTargetId != null || !followsTail || isDragged || innerScrollGuard.paused) null else {
                val info = listState.layoutInfo
                // The waiting row, when there is one, is what the tail follows to.
                val lastIndex = currentRows.size + (if (currentWaiting != null) 1 else 0)
                TailLayout(
                    lastIndex = lastIndex,
                    itemCount = info.totalItemsCount,
                    viewportHeight = info.viewportSize.height,
                    lastHeight = info.visibleItemsInfo.lastOrNull()?.takeIf { it.index == lastIndex }?.size,
                    canScrollForward = listState.canScrollForward,
                    messagesVersion = currentState.messagesVersion,
                    jumpToken = currentJumpToken,
                )
            }
        }.collectLatest { tail ->
            if (tail == null || tail.lastIndex == 0 || tail.viewportHeight == 0 ||
                tail.itemCount != tail.lastIndex + 1 || (!tail.canScrollForward && tail.lastHeight != null)
            ) return@collectLatest
            // Geometry notifications can arrive during placement. Queue the
            // correction outside that pass; scrollToItem forces remeasurement.
            withContext(Dispatchers.Main) {
                if (currentTargetId != null || !followsTail || isDragged) return@withContext
                correctingTail = true
                try {
                    // Includes the fixed history header. The large offset
                    // clamps to the end even for a multi-screen last message.
                    listState.scrollToItem(tail.lastIndex, Int.MAX_VALUE)
                } finally {
                    correctingTail = false
                }
            }
        }
    }
    LaunchedEffect(state.sessionId, listState, targetMessageId, targetVersion, locateRequested) {
        if (targetMessageId == null || !targetPending) return@LaunchedEffect
        // Observe the start itself, not just a sampled isDragged flag: a short
        // finger gesture must still cancel a pending recenter after remeasure.
        if (!isDragged) listState.interactionSource.interactions.first { it is DragInteraction.Start }
        targetCancelled = true
    }
    LaunchedEffect(state.sessionId, listState, targetMessageId, targetVersion, targetRow, targetCancelled, locateRequested) {
        val row = targetRow ?: return@LaunchedEffect
        if (targetHandled || !targetPending) return@LaunchedEffect
        if (targetCancelled || isDragged) {
            targetHandled = true
            onTargetConsumed()
            return@LaunchedEffect
        }
        // Context can replace a bounded window with a same-size page. Wait for
        // its keys, not just the item count, before addressing a row by index.
        snapshotFlow {
            renderedHistoryVersion == currentState.historyVersion && renderedMessagesVersion == currentState.messagesVersion &&
                layoutMatchesTranscript(listState.layoutInfo, currentRows.size, currentWindowKeys, currentWaiting?.presentationKey)
        }.first { it }

        suspend fun locateScroll(scroll: suspend () -> Unit) {
            if (targetCancelled || isDragged) return
            correctingTarget = true
            try {
                scroll()
            } finally {
                correctingTarget = false
            }
        }
        if (listState.layoutInfo.visibleItemsInfo.none { it.index == row.index && it.key == row.key }) {
            locateScroll { listState.scrollToItem(row.index) }
        }
        // For a grouped tool the lazy item is the whole group. Measure the
        // expanded member itself, not the group's header or total height.
        val measurements = snapshotFlow {
            val bounds = targetBounds
            val top = viewportTop
            val info = listState.layoutInfo
            if (bounds == null || !bounds.coordinates.isAttached || top == null || info.viewportSize.height == 0 ||
                info.visibleItemsInfo.none { it.index == row.index && it.key == row.key }) null
            else {
                val height = info.viewportSize.height
                val desiredTop = if (bounds.height <= height) (height - bounds.height) / 2f else info.beforeContentPadding.toFloat()
                LocateGeometry(height, bounds.height, bounds.top - top - desiredTop)
            }
        }.filterNotNull()
        val initial = measurements.first()
        if (!targetPending || targetCancelled || isDragged) return@LaunchedEffect
        if (abs(initial.scrollBy) >= 1f) locateScroll { listState.scrollBy(initial.scrollBy) }
        // Web `searchTarget`'s `scrollIntoView`: the word the search found is
        // what the reader came for, so the card's own centring is followed by
        // one correction that puts the painted word in the upper third.
        if (targetSearch?.active == true) {
            val wordY = withTimeoutOrNull(1_000) { snapshotFlow { wordAnchorY }.filterNotNull().first() }
            val top = viewportTop
            if (wordY != null && top != null && !targetCancelled && !isDragged) {
                val viewportHeight = listState.layoutInfo.viewportSize.height
                val delta = wordY - (top + viewportHeight * SEARCH_WORD_ANCHOR_FRACTION)
                if (abs(delta) >= 1f) locateScroll { listState.scrollBy(delta) }
            }
        }
        if (targetCancelled || isDragged) return@LaunchedEffect
        targetHandled = true
        onTargetConsumed()

        // Markdown/media or the composer can settle at a different height
        // once. Do not fight the reader or follow a streaming card forever.
        val changed = measurements.first {
            (it.viewportHeight != initial.viewportHeight || it.cardHeight != initial.cardHeight) && abs(it.scrollBy) >= 1f
        }
        locateScroll { listState.scrollBy(changed.scrollBy) }
    }
    // A header that grew (a wide metadata row wrapping) moves the viewport's
    // top; a reader who is not at the tail keeps the row they were on, so the
    // change is taken out of the scroll. The thread's own padding is untouched
    // either way (P6s).
    var measuredHeaderHeight by remember(state.sessionId) { mutableIntStateOf(headerHeightPx) }
    LaunchedEffect(headerHeightPx) {
        val delta = headerGrowthCompensation(measuredHeaderHeight, headerHeightPx, followsTail)
        measuredHeaderHeight = headerHeightPx
        if (delta != 0f) listState.scrollBy(-delta)
    }
    LaunchedEffect(rowIDs) {
        heights.keys.retainAll(rowIDs)
        // Inspectors own their state; only retained transcript rows need leases here.
        (stateKeys - rowIDs).forEach(rowState::removeState)
        stateKeys.retainAll(rowIDs)
        stateKeys.addAll(rowIDs)
    }

    Box(modifier.fillMaxSize().nestedScroll(nestedConnection)) {
        // Only the assistant's trailing reasoning part is live; every other
        // card reads an empty set and draws itself as it always does.
        CompositionLocalProvider(LocalStreamingBlocks provides streamingBlocks) {
        LazyColumn(
            state = listState,
            modifier = Modifier.fillMaxSize().testTag("chat-transcript").then(
                if (awaitingFirstViewport) Modifier.semantics { hideFromAccessibility() }
                    .pointerInput(Unit) {
                        awaitPointerEventScope {
                            while (true) awaitPointerEvent(PointerEventPass.Initial).changes.forEach { it.consume() }
                        }
                    }
                    .onPreviewKeyEvent { true }
                else Modifier,
            ).drawWithContent {
                if (!awaitingFirstViewport) {
                    drawContent()
                    val dispatchFirst = !drawDispatches.first && (rows.isNotEmpty() || waitingItemKey != null)
                    val dispatchRead = readDrawToken != null && drawDispatches.readToken !== readDrawToken &&
                        !listState.canScrollForward && !listState.isScrollInProgress
                    if ((dispatchFirst || dispatchRead) && renderedHistoryVersion == state.historyVersion &&
                        renderedMessagesVersion == state.messagesVersion &&
                        layoutMatchesTranscript(listState.layoutInfo, rows.size, windowKeys, waitingItemKey) &&
                        listState.layoutInfo.visibleItemsInfo.any { it.index > 0 }
                    ) {
                        if (dispatchFirst) drawDispatches.first = true
                        if (dispatchRead) drawDispatches.readToken = readDrawToken
                        // One notification per first draw/read token, off the draw pass.
                        drawNotificationScope.launch {
                            yield()
                            if (dispatchFirst) reportFirstDraw()
                            if (dispatchRead && readDrawToken === currentReadDrawToken) drawnReadToken = readDrawToken
                        }
                    }
                }
            }.layout { measurable, constraints ->
                // A same-key page can still resize rows. Reading the version
                // here forces a measure/placement pass even for a hidden-only
                // page; acknowledging composition alone is too early.
                val version = state.historyVersion
                val messagesVersion = state.messagesVersion
                val placeable = measurable.measure(constraints)
                layout(placeable.width, placeable.height) {
                    placeable.place(0, 0)
                    renderedHistoryVersion = version
                    renderedMessagesVersion = messagesVersion
                }
            }.then(
                if (targetMessageId != null && locateRequested) {
                    Modifier.onGloballyPositioned { viewportTop = it.positionInRoot().y }
                } else Modifier,
            ),
            userScrollEnabled = !awaitingFirstViewport,
            // web: the thread's content box is `p-3`, and its messages sit
            // 12px apart (`happy-thread-messages gap-3`), the first right under
            // the padding.
            contentPadding = PaddingValues(vertical = TRANSCRIPT_VERTICAL_PADDING_DP.dp),
            // web: the thread is a column from the top — a short conversation
            // starts under the padding, it does not sink to the composer.
            verticalArrangement = Arrangement.Top,
        ) {
            // The row stays first (the list's indices count on it); it draws
            // only while there is something to ask for or to report. With the
            // whole conversation in hand it is nothing, as on the web, which
            // loads older messages as the reader reaches the top.
            item(key = HISTORY_KEY, contentType = HISTORY_KEY) {
                // Loading, retrying, failed and paused all mean there is more to load.
                val showsControl = state.hasMore
                // The row is the thread's 1px anchor even when it draws nothing (web `h-px w-full`).
                Box(
                    Modifier
                        .heightIn(min = 1.dp)
                        .onSizeChanged { historyHeight = it.height },
                ) {
                    if (showsControl) {
                        HistoryControl(paging.phase, state.hasMore, state.isSyncingTail, onRetryHistory)
                    }
                }
            }
            itemsIndexed(rows, key = { index, _ -> windowKeys[index] }, contentType = { _, row -> row.contentKind }) { index, row ->
                val rowKey = windowKeys[index]
                val blockId = row.stableId
                // The located row is the only one a search word paints and the
                // only one that reports where its painted word landed.
                val rowSearch = targetSearch?.takeIf { targetRow?.key == rowKey }
                // Remembered, not rebuilt: a lambda per composition would be a new
                // value for a static local, which invalidates this row's whole
                // subtree every time the thread recomposes (a token, a report).
                val rowWordAnchor = remember(rowKey, rowSearch) {
                    if (rowSearch == null) null else { y: Float -> wordAnchorY = y }
                }
                CompositionLocalProvider(
                    LocalSearchMatch provides rowSearch,
                    LocalSearchWordAnchor provides rowWordAnchor,
                ) {
                rowState.SaveableStateProvider(rowKey) {
                    // The web stacks the parts of one message with nothing between
                    // them — a tool part brings its own 4px (`py-1`) — and puts
                    // 12px between messages (`happy-thread-messages gap-3`). A
                    // message of nothing but tool parts is padded 4px at either
                    // end as a whole; any other has no vertical padding.
                    val starts = messages.starts[index]
                    val toolOnly = messages.toolOnly[index]
                    // (The first message follows the thread's own 12px of padding.)
                    val rootPad = if (toolOnly) 4.dp else 0.dp
                    val gap = if (index == 0) rootPad else if (starts) 12.dp + rootPad else 0.dp
                    val rowModifier = Modifier
                        .onSizeChanged { heights[rowKey] = it.height }
                        .padding(
                            top = gap,
                            bottom = if (messages.ends[index] && toolOnly) 4.dp else 0.dp,
                        )
                        .testTag("chat-row-" + blockId)
                    // web: the thread's content box is `p-3` (12px at either side).
                    app.hapi.companion.ui.theme.ReadingColumn(modifier = rowModifier, horizontal = 12.dp) {
                        val cardTarget = targetRow?.takeIf { it.key == rowKey }?.let { match ->
                            TranscriptCardTarget(
                                memberId = match.memberId,
                                revealKey = if (targetScrollPending && !targetHandled) "$targetVersion:$targetMessageId" else null,
                                modifier = locatedCardModifier().onGloballyPositioned {
                                    targetBounds = LocateBounds(it, it.positionInRoot().y, it.size.height)
                                },
                            )
                        }
                        TranscriptMessageContent(
                            block = row,
                            toolOnly = toolOnly,
                            basePath = state.basePath,
                            processSteps = state.processSteps[blockId],
                            header = state.header,
                            footer = responseFooters[blockId],
                            target = cardTarget,
                            onShareTurn = onShareTurn,
                            onShowMessageInfo = onShowMessageInfo,
                            onBranchMessage = onBranchMessage,
                        )
                    }
                }
                }
            }
            pending?.let { waiting ->
                item(key = waiting.presentationKey, contentType = waiting.block.contentKind) {
                    rowState.SaveableStateProvider(waiting.presentationKey) {
                        TranscriptWaitingRow(
                            waiting = waiting,
                            header = state.header,
                            onOpenActions = onOpenWaitingActions,
                            modifier = Modifier.padding(top = if (rows.isEmpty()) 0.dp else 12.dp),
                        )
                    }
                }
            }
        }
        }
        if (awaitingFirstViewport) {
            ChatOpeningPlaceholder(pending, state.header, onOpenWaitingActions)
        }
        // The pull's own two words (P6s): over the thread's top, never a row —
        // a row would change the list's indices and the reading anchor with them.
        if (!awaitingFirstViewport && pullPhase != PullToLoadPhase.IDLE) {
            PullToLoadIndicator(pullPhase, Modifier.align(Alignment.TopCenter).padding(top = 6.dp))
        }
        // The transient scrollbar: a long conversation says where it is for a
        // second after the last movement, and never takes a touch.
        if (!awaitingFirstViewport) {
            TranscriptScrollBar(
                listState = listState,
                modifier = Modifier
                    .align(Alignment.CenterEnd)
                    .fillMaxHeight()
                    .width(4.dp)
                    .padding(vertical = 4.dp),
            )
        }
        // Web: the count pill shows whenever something is unseen
        // (`NewMessagesIndicator`); the plain button shows only while nothing
        // is (`shouldRenderScrollToBottomButton`).
        if (targetMessageId != null || !followsTail || state.requiresLatestReset || jumpingLatest || unseenCount > 0) {
            JumpToLatestButton(
                jumping = jumpingLatest,
                onClick = onJumpToLatest,
                unseenCount = unseenCount,
                modifier = Modifier.align(Alignment.BottomEnd).padding(end = 14.dp, bottom = 12.dp),
            )
        }
    }
}

/** The pending prompt gets its own bounded space; it never covers the loading shapes or history. */
@Composable
internal fun ChatOpeningPlaceholder(
    waiting: ThreadWaitingRow?,
    header: ChatHeaderUi,
    onOpenWaitingActions: (() -> Unit)?,
) {
    if (waiting == null) {
        ChatSkeleton(Modifier.clipToBounds())
    } else {
        BoxWithConstraints(Modifier.fillMaxSize()) {
            val pendingMaxHeight = maxHeight * 0.45f
            Column(Modifier.fillMaxSize()) {
                ChatSkeleton(Modifier.weight(1f).clipToBounds())
                TranscriptWaitingRow(
                    waiting = waiting,
                    header = header,
                    onOpenActions = onOpenWaitingActions,
                    modifier = Modifier.heightIn(max = pendingMaxHeight)
                        .verticalScroll(rememberScrollState()).padding(vertical = 12.dp),
                )
            }
        }
    }
}

@Composable
private fun TranscriptWaitingRow(
    waiting: ThreadWaitingRow,
    header: ChatHeaderUi,
    onOpenActions: (() -> Unit)?,
    modifier: Modifier = Modifier,
) {
    app.hapi.companion.ui.theme.ReadingColumn(
        modifier = modifier.testTag("chat-row-waiting"),
        horizontal = 12.dp,
    ) {
        Column(Modifier.fillMaxWidth(), horizontalAlignment = Alignment.End) {
            // Same body and footer in the preview and in the positioned transcript.
            UserTextBlockView(
                block = waiting.block,
                modifier = Modifier.testTag("chat-waiting-row"),
                translationEnabled = header.translateInput,
                hasConversationBranch = header.hasConversationBranch,
            )
            MessageActionsRow(alignEnd = true, sendStatus = { WaitingMessageStatus(waiting, onOpenActions) })
        }
    }
}

/**
 * Floating round button to jump back to the latest messages in the thread —
 * matches the web's circular `ScrollToBottomButton` and native iOS/Android
 * circular floating controls rather than a labelled text pill. While
 * [unseenCount] rows landed below the reader, the web swaps the chevron for
 * the button's filled form with the count in it (10px tabular numerals, 99
 * at most — `ScrollToBottomButton`'s `99+`), so the button itself says how
 * much is waiting; the circle keeps this port's 40dp reach under a finger.
 */
/**
 * Web `MessageActions`: the line under a message — copy, the history actions,
 * share-a-turn, details and the time. A user message has one when there is
 * anything on it (its words, a turn to share, a fork, a time); an assistant
 * message's is its response footer's. A system note has none at all: what the
 * hub wrote is not the operator's to copy, fork, branch or share.
 */
internal fun showsMessageActionsRow(
    isUserRow: Boolean,
    systemNote: Boolean,
    shareable: Boolean,
    hasHistory: Boolean,
    hasText: Boolean,
    hasTime: Boolean,
    hasFooter: Boolean,
): Boolean = if (isUserRow) {
    !systemNote && (shareable || hasHistory || hasText || hasTime)
} else {
    hasFooter
}

@Composable
internal fun JumpToLatestButton(
    jumping: Boolean,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
    /** How many rendered rows landed below the reader; 0 draws the chevron. */
    unseenCount: Int = 0,
) {
    val tokens = MaterialTheme.hapiTokens
    val hasCount = unseenCount > 0
    val label = if (hasCount) {
        // Web: `${t('misc.newMessage')} — ${t('misc.scrollToBottom')}`.
        "${pluralStringResource(R.plurals.chat_new_messages, unseenCount, unseenCount)} — ${
            stringResource(R.string.chat_scroll_to_bottom)
        }"
    } else {
        stringResource(R.string.chat_scroll_to_bottom)
    }
    Surface(
        shape = CircleShape,
        // Web: the count form is `bg-[var(--app-button)]` with its own border
        // and text; the plain form is the secondary surface with a hairline.
        color = if (hasCount) tokens.button else tokens.dialogBg,
        contentColor = if (hasCount) tokens.buttonText else tokens.fg,
        border = BorderStroke(1.dp, if (hasCount) tokens.button else tokens.border),
        shadowElevation = 6.dp,
        tonalElevation = 0.dp,
        modifier = modifier
            .size(40.dp)
            .clip(CircleShape)
            .clickable(enabled = !jumping, role = Role.Button, onClick = onClick)
            .semantics(mergeDescendants = true) {
                contentDescription = label
                role = Role.Button
            }
            .testTag("chat-latest"),
    ) {
        Box(contentAlignment = Alignment.Center) {
            if (jumping) {
                CircularProgressIndicator(
                    modifier = Modifier.size(18.dp),
                    strokeWidth = 2.dp,
                    color = tokens.fg,
                )
            } else if (hasCount) {
                // `text-[10px] font-semibold leading-none tabular-nums`, the 99+ cap included.
                Text(
                    text = if (unseenCount > UNSEEN_COUNT_CAP) "${UNSEEN_COUNT_CAP}+" else unseenCount.toString(),
                    style = MaterialTheme.typography.labelSmall.copy(
                        fontSize = 10.sp,
                        lineHeight = 10.sp,
                        fontFeatureSettings = "tnum",
                    ),
                    fontWeight = FontWeight.SemiBold,
                    modifier = Modifier.testTag("chat-latest-unseen"),
                )
            } else {
                Icon(
                    imageVector = HapiIcons.ChevronDown,
                    contentDescription = null,
                    tint = tokens.fg,
                    modifier = Modifier.size(20.dp).offset(y = 0.5.dp),
                )
            }
        }
    }
}

/**
 * The pull past the top of the thread (P6s): "keep pulling" until the trigger,
 * then "release" — the same two states a system pull-to-refresh has, over the
 * thread's own top rather than as a list row, so nothing below it shifts.
 */
@Composable
private fun PullToLoadIndicator(phase: PullToLoadPhase, modifier: Modifier = Modifier) {
    val tokens = MaterialTheme.hapiTokens
    Surface(
        shape = CircleShape,
        color = tokens.dialogBg,
        contentColor = tokens.fg,
        border = BorderStroke(1.dp, tokens.border),
        shadowElevation = 2.dp,
        tonalElevation = 0.dp,
        modifier = modifier.testTag("chat-pull-to-load"),
    ) {
        Text(
            text = stringResource(
                if (phase == PullToLoadPhase.READY) R.string.chat_pull_to_load_release
                else R.string.chat_pull_to_load_keep_pulling,
            ),
            style = MaterialTheme.typography.labelSmall,
            color = MaterialTheme.hapi.hint,
            maxLines = 1,
            modifier = Modifier.padding(horizontal = 10.dp, vertical = 4.dp),
        )
    }
}

/**
 * The thread's transient scrollbar (P6s): a 3dp mark on the right edge while a
 * long conversation moves, gone a second after it stops. It is DRAWN only — no
 * pointer input at all — so it cannot take a touch from the row under it.
 */
@Composable
private fun TranscriptScrollBar(listState: LazyListState, modifier: Modifier = Modifier) {
    val tokens = MaterialTheme.hapiTokens
    // The fade's clock — the only state this composable writes.
    var lastMovementAt by remember(listState) { mutableLongStateOf(-SCROLL_BAR_FADE_MS) }
    var nowMs by remember(listState) { mutableLongStateOf(0L) }
    LaunchedEffect(listState) {
        snapshotFlow {
            Triple(
                listState.firstVisibleItemIndex,
                listState.firstVisibleItemScrollOffset,
                listState.isScrollInProgress,
            )
        }.collect {
            lastMovementAt = System.currentTimeMillis()
            // Fade in place until the second is up (the next movement restarts
            // this loop with a fresh stamp).
            while (true) {
                nowMs = System.currentTimeMillis()
                if (scrollBarAlpha(nowMs, lastMovementAt, listState.isScrollInProgress) <= 0f) break
                delay(64L)
            }
        }
    }
    // Where the thumb is and how visible it is are read in the DRAW pass, from
    // the list's own layout info: on every scroll frame `layoutInfo` changes, and
    // a read in composition turned each of those frames into a recomposition, a
    // re-measure and a re-place of this mark — on the frames least able to pay
    // for it. Read while drawing, a scroll frame only redraws it.
    Box(
        modifier = modifier.drawBehind {
            val info = listState.layoutInfo
            val first = info.visibleItemsInfo.firstOrNull() ?: return@drawBehind
            val alpha = scrollBarAlpha(nowMs, lastMovementAt, listState.isScrollInProgress)
            if (alpha <= 0f) return@drawBehind
            val thumb = scrollBarThumb(
                firstVisibleIndex = first.index,
                firstVisibleOffsetFraction = listState.firstVisibleItemScrollOffset.toFloat() / first.size.coerceAtLeast(1),
                visibleCount = info.visibleItemsInfo.size,
                totalCount = info.totalItemsCount,
            ) ?: return@drawBehind
            val line = 3.dp.toPx()
            val top = size.height * thumb.topFraction
            val height = size.height * thumb.heightFraction
            drawRoundRect(
                color = tokens.fg,
                topLeft = Offset(size.width - line, top),
                size = Size(line, height),
                cornerRadius = CornerRadius(line / 2f, line / 2f),
                alpha = alpha * 0.35f,
            )
        },
    )
}

/** Web `PendingUserMessage`: words and the actions affordance share the settled message's footer. */
@Composable
private fun WaitingMessageStatus(waiting: ThreadWaitingRow, onOpenActions: (() -> Unit)?) {
    // The phase already says what the web's status key says — including the
    // three unsettled wordings, and "outcome unknown" for a row that must be
    // resolved (its clock keeps the settled look, as on the web).
    val status = stringResource(waiting.phase.label)
    val ink = sendLineInk(SendLineSurface.Panel)
    Row(horizontalArrangement = Arrangement.spacedBy(4.dp), verticalAlignment = Alignment.CenterVertically) {
        Row(
            Modifier.weight(1f, fill = false).testTag("chat-waiting-status"),
            horizontalArrangement = Arrangement.spacedBy(6.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            SendStatusIcon(waiting.phase, ink)
            Text(text = status, style = sendLineStyle, color = ink, maxLines = 1, overflow = TextOverflow.Ellipsis)
        }
        if (onOpenActions != null) {
            MessageActionButton(
                onClick = onOpenActions,
                tag = "chat-waiting-actions",
                description = stringResource(R.string.pending_row_actions),
            ) {
                Icon(HapiIcons.MoreHorizontal, contentDescription = null, tint = ink, modifier = Modifier.size(14.dp))
            }
        }
    }
}

private fun layoutMatchesTranscript(
    info: LazyListLayoutInfo,
    rowCount: Int,
    keys: TranscriptWindowKeys,
    waitingKey: String?,
): Boolean = info.totalItemsCount == rowCount + 1 + (if (waitingKey != null) 1 else 0) &&
    info.viewportSize.height > 0 && info.visibleItemsInfo.isNotEmpty() &&
    info.visibleItemsInfo.all { item ->
        when {
            item.index == 0 -> item.key == HISTORY_KEY
            waitingKey != null && item.index == rowCount + 1 -> item.key == waitingKey
            else -> keys.getOrNull(item.index - 1) == item.key
        }
    }

private data class ForwardPageDemand(
    val historyVersion: Long,
    val messagesVersion: Long,
    val anchorId: String?,
)

private data class LayoutReport(
    val version: Long,
    val readRevision: Long?,
    val tailDrawn: Boolean,
    val matches: Boolean,
    val hasContent: Boolean,
    val short: Boolean,
    val nearTop: Boolean,
    val atBottom: Boolean,
    val scrolling: Boolean,
    val ownScroll: Boolean,
    val following: Boolean,
    val locating: Boolean,
    val ids: Set<String>,
    val visibleHeight: Int,
)

/** Draw-local deduplication, not Compose state: observers are notified only after draw. */
private class TranscriptDrawDispatches {
    var first = false
    var readToken: Any? = null
}

private data class LocateRow(val index: Int, val key: String, val memberId: String?)
private data class LocateBounds(val coordinates: LayoutCoordinates, val top: Float, val height: Int)
private data class LocateGeometry(val viewportHeight: Int, val cardHeight: Int, val scrollBy: Float)

@Composable
private fun locatedCardModifier(): Modifier {
    val tokens = MaterialTheme.hapiTokens
    val corner = 8.dp
    // A light wash also shows over opaque user/tool surfaces; no reflow or
    // change to text rendering, links, or the card's hit area.
    val tint = tokens.searchMatchBg.copy(alpha = minOf(tokens.searchMatchBg.alpha, 0.3f))
    return Modifier.testTag("chat-located-card")
        .border(1.dp, tokens.searchMatchOutline, RoundedCornerShape(corner))
        .drawWithContent {
            drawContent()
            drawRoundRect(tint, cornerRadius = CornerRadius(corner.toPx()))
        }
}

private data class TailLayout(
    val lastIndex: Int,
    val itemCount: Int,
    val viewportHeight: Int,
    val lastHeight: Int?,
    val canScrollForward: Boolean,
    val messagesVersion: Long,
    val jumpToken: Long,
)

@Composable
private fun HistoryControl(
    phase: ChatHistoryPagingState.Phase,
    hasMore: Boolean,
    syncing: Boolean,
    onClick: () -> Unit,
) {
    val busy = phase == ChatHistoryPagingState.Phase.Loading ||
        phase == ChatHistoryPagingState.Phase.Retrying || phase is ChatHistoryPagingState.Phase.AwaitingLayout
    TextButton(
        onClick = onClick, enabled = hasMore && !busy && !syncing,
        modifier = Modifier.fillMaxWidth().height(44.dp).testTag("chat-history"),
    ) {
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            if (hasMore && busy) CircularProgressIndicator(Modifier.size(14.dp), strokeWidth = 2.dp)
            Text(
                stringResource(when {
                    !hasMore -> R.string.chat_history_beginning
                    busy -> R.string.chat_loading_older
                    phase == ChatHistoryPagingState.Phase.Failed -> R.string.chat_history_retry
                    phase == ChatHistoryPagingState.Phase.Paused -> R.string.chat_history_continue
                    hasMore -> R.string.chat_history_load
                    else -> R.string.chat_history_beginning
                }),
                style = MaterialTheme.typography.labelSmall,
            )
        }
    }
}


/** A part the web pads 4px above and below (`py-1` in `ToolMessage.tsx`). */
internal fun VisibleChatBlock.isToolPart(): Boolean =
    this is ToolCallBlock || this is ToolGroupBlock || this is GeneratedImageBlock

/** For each row of the thread: where the web's messages start and end (see [messageLayout]). */
internal class MessageLayout(
    val starts: BooleanArray,
    val ends: BooleanArray,
    val toolOnly: BooleanArray,
)

private const val UserShape: Byte = 1
private const val SystemShape: Byte = 2
private const val AssistantProseShape: Byte = 3
private const val AssistantToolShape: Byte = 4

private fun layoutShape(block: VisibleChatBlock): Byte = when (val role = visibleBlockRole(block)) {
    "user" -> UserShape
    "system" -> SystemShape
    "assistant" -> if (block.isToolPart()) AssistantToolShape else AssistantProseShape
    else -> error("Unexpected transcript role: $role")
}

private fun Byte.roleShape(): Byte = if (this == AssistantToolShape) AssistantProseShape else this

/** A shape snapshot contains no message, tool payload, or row IDs from an earlier window. */
internal class MessageLayoutMemo {
    private var shapes = ByteArray(0)
    private var previous = layoutForShapes(shapes)

    fun layout(blocks: List<VisibleChatBlock>): MessageLayout {
        var next = if (blocks.size == shapes.size) null else ByteArray(blocks.size)
        for (index in blocks.indices) {
            val shape = layoutShape(blocks[index])
            if (next == null && shapes[index] != shape) next = shapes.copyOf()
            next?.set(index, shape)
        }
        if (next != null) {
            shapes = next
            previous = layoutForShapes(next)
        }
        return previous
    }
}

/** A message is a run of one role, padded as tool-only only if all its parts are tools. */
internal fun messageLayout(blocks: List<VisibleChatBlock>): MessageLayout = MessageLayoutMemo().layout(blocks)

private fun layoutForShapes(shapes: ByteArray): MessageLayout {
    val n = shapes.size
    val starts = BooleanArray(n)
    val ends = BooleanArray(n)
    val toolOnly = BooleanArray(n)
    var from = 0
    while (from < n) {
        val first = shapes[from]
        val role = first.roleShape()
        var onlyTools = first == AssistantToolShape
        var to = from
        while (to + 1 < n && shapes[to + 1].roleShape() == role) {
            to++
            onlyTools = onlyTools && shapes[to] == AssistantToolShape
        }
        starts[from] = true
        ends[to] = true
        if (onlyTools) toolOnly.fill(true, from, to + 1)
        from = to + 1
    }
    return MessageLayout(starts, ends, toolOnly)
}
