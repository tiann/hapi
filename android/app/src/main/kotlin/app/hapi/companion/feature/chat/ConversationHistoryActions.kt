package app.hapi.companion.feature.chat

import app.hapi.data.api.ApiError
import app.hapi.protocol.chat.VisibleChatBlock
import app.hapi.protocol.chat.threadKey
import app.hapi.protocol.wire.boolOrNull
import app.hapi.protocol.wire.objOrNull
import app.hapi.protocol.wire.stringOrNull
import kotlinx.serialization.json.Json

/**
 * Pure menu state machine for the conversation-history actions (fork
 * current / fork from message / rewind) — a port of the web gating in
 * `UserMessage.tsx` / `AssistantMessage.tsx`:
 *
 * - assistant rows: fork-current only, and only on the latest completed
 *   boundary block;
 * - user rows: fork-current when the row IS the latest boundary, fork-at-
 *   message when it is an older native boundary
 *   (`conversationHistoryPoints[localId] === true`), both when the latest
 *   boundary is a native one, rewind on any native boundary row;
 * - everything hides while an action is pending or the agent is running
 *   (web `actionsLocked`), for terminal-controlled sessions (web withholds
 *   the handlers), and for inactive sessions (web `ctx.disabled`).
 */

/** Which fork flavor a row offers (rewind is a plain boolean flag). */
enum class HistoryActionKind { ForkCurrent, ForkAtMessage }

/** The actions one message row may offer. */
data class MessageHistoryActions(
    val fork: HistoryActionKind? = null,
    val rewind: Boolean = false,
    /** Offered next to [HistoryActionKind.ForkCurrent] on a latest message nothing answered: the fork leaves it out. */
    val forkBefore: Boolean = false,
) {
    val isEmpty: Boolean get() = fork == null && !rewind && !forkBefore

    companion object {
        val NONE = MessageHistoryActions()
    }
}

/**
 * Session-level inputs every row shares (computed once per pipeline run in
 * [ChatViewModel.buildUiState]). Defaults render the actions off — used by
 * non-chat hosts (inspection cards) and before the detail loads.
 */
data class ChatHistoryGate(
    val forkCurrent: Boolean = false,
    val forkAtMessage: Boolean = false,
    val rewindToMessage: Boolean = false,
    /** `metadata.conversationHistoryPoints` — per-`localId` boundary flags. */
    val historyPoints: Map<String, Boolean> = emptyMap(),
    /** Latest safe-to-fork boundary block key (`kind:id`), null when none. */
    val latestBoundaryKey: String? = null,
    /**
     * Web `isConversationHistoryBlocked` inverted: session active,
     * remote-controllable, and neither history-diverged nor a Claude rewind
     * pending (`claudeRewind`) — the hub refuses every action otherwise.
     */
    val available: Boolean = false,
    /** Web `actionsLocked`: an action is pending or the agent is running. */
    val locked: Boolean = false,
) {
    val enabled: Boolean get() = available && !locked
}

/**
 * The latest-completed-boundary remembered from an authoritative tail window,
 * with the [tailRevision] it was computed at (web `CompletedBoundaryMemory`).
 */
data class TailBoundaryMemory(
    val key: String,
    val tailRevision: Long,
    val sessionId: String,
)

/**
 * Resolve which block key (if any) is the *current* fork boundary for the
 * rows on screen — a port of web `resolveLatestCompletedBoundaryIdForView`.
 *
 * While the window follows the live tail it reaches the newest message, so
 * the boundary is recomputed from [visibleBlocks] on every pass. Once the
 * reader pages back far enough, `MessageWindowLogic.mergeIntoWindow` trims
 * the newer rows (history mode keeps the oldest [HISTORY_WINDOW_SIZE]) and
 * flags `requiresLatestReset`: the last visible historical row must not then
 * read as the current head, or confirming "Fork" would send no
 * `messageLocalId` and fork the real head instead of the row on screen. In
 * that case the remembered boundary is reused only while [tailRevision] is
 * unchanged (the tail has not moved since it was seen); a newer tail or a
 * remembered key that is no longer among [visibleBlocks] exposes no current
 * boundary. Native-point fork / rewind actions are unaffected — they key off
 * `conversationHistoryPoints`, never off this value.
 */
fun resolveLatestBoundaryKeyForView(
    atLiveTail: Boolean,
    visibleBlocks: List<VisibleChatBlock>,
    currentTailBoundaryKey: String?,
    remembered: TailBoundaryMemory?,
    tailRevision: Long,
    sessionId: String,
): TailBoundaryMemory? {
    if (atLiveTail) {
        return currentTailBoundaryKey?.let { TailBoundaryMemory(it, tailRevision, sessionId) }
    }
    val memory = remembered ?: return null
    if (memory.tailRevision != tailRevision || memory.sessionId != sessionId) return null
    // Browsing history: only the remembered key, and only while it is still
    // a row on screen (grouping can shift block kinds across page loads).
    return memory.takeIf { memory.key in visibleBlocksKeys(visibleBlocks) }
}

private fun visibleBlocksKeys(blocks: List<VisibleChatBlock>): Set<String> =
    blocks.mapTo(HashSet(blocks.size)) { it.threadKey }

/**
 * Per-row gating. [role] is the visible thread role (`visibleBlockRole`),
 * [localId] the row's wire local id (null for synthesized blocks),
 * [blockKey] the row's thread key (`VisibleChatBlock.threadKey`).
 */
fun messageHistoryActions(
    role: String,
    localId: String?,
    blockKey: String,
    gate: ChatHistoryGate,
): MessageHistoryActions {
    if (!gate.enabled) return MessageHistoryActions.NONE
    val hasNativePoint = !localId.isNullOrEmpty() && gate.historyPoints[localId] == true
    val isLatestBoundary = gate.latestBoundaryKey != null && blockKey == gate.latestBoundaryKey
    return when (role) {
        "user" -> MessageHistoryActions(
            fork = when {
                gate.forkCurrent && isLatestBoundary -> HistoryActionKind.ForkCurrent
                gate.forkAtMessage && hasNativePoint && !isLatestBoundary -> HistoryActionKind.ForkAtMessage
                else -> null
            },
            rewind = gate.rewindToMessage && hasNativePoint,
            forkBefore = gate.forkCurrent && isLatestBoundary && gate.forkAtMessage && hasNativePoint,
        )
        "assistant" -> MessageHistoryActions(
            fork = if (gate.forkCurrent && isLatestBoundary) HistoryActionKind.ForkCurrent else null,
            rewind = false,
        )
        else -> MessageHistoryActions.NONE
    }
}

/**
 * The only machine error code a rewind 409 carries that clients act on
 * (`RewindConversationErrorCode`): the rewind was refused because the
 * native boundary is ambiguous, but forking at the requested point is
 * known-safe — web offers a "Fork here" fallback dialog for it.
 */
const val REWIND_FALLBACK_CODE = "ambiguous_native_boundary_fork_safe"

/**
 * Human-readable history-action failure (mirror of `formatReopenError`):
 * prefer the hub's `{error}` string, fall back to the raw exception text.
 * Null lets the UI show its localized fallback.
 */
fun formatHistoryActionError(error: Exception): String? {
    val fallback = error.message
    val body = (error as? ApiError)?.body ?: return fallback
    val parsed = try {
        Json.parseToJsonElement(body).objOrNull
    } catch (_: Exception) {
        null
    } ?: return fallback
    return parsed["error"].stringOrNull ?: fallback
}

/**
 * Whether a rewind failure carries `hydrateFailed: true` — the hub could
 * not reconcile native history after truncation and marked the session
 * diverged; the rewind's outcome is unknown. Surfaced as a distinct notice
 * (web `markConversationHistoryDiverged`, HTTP 500).
 */
fun rewindHydrateFailed(error: Exception): Boolean {
    if (error !is ApiError || error.status != 500) return false
    val body = error.body ?: return false
    val parsed = try {
        Json.parseToJsonElement(body).objOrNull
    } catch (_: Exception) {
        null
    } ?: return false
    return parsed["hydrateFailed"].boolOrNull == true
}
