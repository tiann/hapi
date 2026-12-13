package app.hapi.companion.feature.chat

import app.hapi.data.api.ApiError
import app.hapi.protocol.wire.SessionMetadata
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive


/**
 * Pure menu state machine for the conversation-history actions (fork
 * current / fork from message / rewind) — a port of the web gating in
 * `UserMessage.tsx` / `AssistantMessage.tsx` / `MessageActions.tsx`:
 *
 * - assistant rows: fork-current only, and only on the latest completed
 *   boundary block — plus, for the DSH-derived view only, fork-at-message
 *   through the next-user anchor ([ChatHistoryGate.assistantForkAnchors]);
 * - user rows: fork-current when the row IS the latest boundary, fork-at-
 *   message when it is a native boundary
 *   (`conversationHistoryPoints[localId] === true`), rewind on any native
 *   boundary row;
 * - the lock is role × intent ([ChatHistoryGate.permits]), not one flag: a
 *   history RPC in flight hides everything (web `actionsLocked`), a running
 *   turn hides the current fork, rewind and every assistant row, and only the
 *   codex message-level fork lives through it
 *   ([ChatHistoryGate.allowForkWhileRunning], web
 *   `MessageActions`' `!threadIsRunning || allowForkWhileRunning`);
 * - inactive sessions stay dark (web `ctx.disabled`) — except the DSH-derived
 *   view, which the web keeps available on an archived session while the
 *   source runner is online, and the archived codex fork (web
 *   `allowInactiveFork`: a native id + a machine binding).
 */

/** Which fork flavor a row offers (rewind is a plain boolean flag). */
enum class HistoryActionKind { ForkCurrent, ForkAtMessage }

/**
 * The three history intents, spelled as the wire spells them: `/fork-preview`
 * and `/fork` take `current` / `message`, `/rewind` takes `rewind`. Each one
 * has its own lock, because the web draws them from three different conditions.
 */
enum class HistoryIntent(val wire: String) {
    /** Fork the conversation as it stands (`POST /fork {}`). */
    CURRENT("current"),

    /** Fork before one native boundary row (`POST /fork {messageLocalId}`). */
    MESSAGE("message"),

    /** Rewind to one native boundary row (`POST /rewind`). */
    REWIND("rewind"),
    ;

    companion object {
        /** The intent a wire string names, or null for anything else. */
        fun ofWire(wire: String): HistoryIntent? = entries.firstOrNull { it.wire == wire }
    }
}

/** The actions one message row may offer. */
data class MessageHistoryActions(
    val fork: HistoryActionKind? = null,
    val rewind: Boolean = false,
) {
    val isEmpty: Boolean get() = fork == null && !rewind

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
     * DSH live-derived view (web `dshHistoricalFork`): old wrappers persist
     * no conversationHistory capability or points, so the entry opens from the
     * DSH flavor + native id + the same machine being online with the
     * `dsh-historical-fork-v1` capability. Historical message fork only, and
     * available on an archived session while the source runner is online.
     */
    val dshHistorical: Boolean = false,
    /**
     * Assistant run block key → the next user `localId` that anchors its
     * fork (web `assistantForkPoints`). Populated only for the DSH-derived
     * view, so other flavors' assistant rows keep fork-current only.
     */
    val assistantForkAnchors: Map<String, String> = emptyMap(),
    /**
     * Session active (or one of the two archived views), remote-controllable,
     * not history-diverged, and — outside the DSH-derived view — no Claude
     * rewind intent pending ([claudeRewindPending]).
     */
    val available: Boolean = false,
    /** Web `actionsLocked`, half one: a history RPC (or its preview) is in flight. */
    val actionPending: Boolean = false,
    /**
     * Web `actionsLocked`, half two: the agent is running (`detail.thinking`).
     * Kept apart from [actionPending] because one intent survives it —
     * [allowForkWhileRunning].
     */
    val running: Boolean = false,
    /**
     * Web `allowForkWhileRunning` (`UserMessage.tsx`: `showHistoricalFork &&
     * metadata.flavor === 'codex'`): a running codex turn still lets the
     * *message-level* fork out, anchored at the latest completed boundary.
     * Nothing else does: the current fork, rewind and assistant rows stay off
     * until the turn ends (`MessageActions`' `!threadIsRunning` guards).
     */
    val allowForkWhileRunning: Boolean = false,
) {
    /** Web `actionsLocked`: an action is in flight or the agent is running. */
    val locked: Boolean get() = actionPending || running

    /** Whether any row at all may still draw an entry. */
    val enabled: Boolean get() = available && !actionPending && (!running || allowForkWhileRunning)

    /**
     * The role × intent verdict behind one row's buttons — the web's
     * `actionsLocked` + per-button `!threadIsRunning` conditions folded into
     * one place. Assistant rows never outlive a running turn: their fork is
     * anchored at the *next* user row, which the web only draws once idle.
     */
    fun permits(role: String, intent: HistoryIntent): Boolean {
        if (!available || actionPending) return false
        if (running) {
            return allowForkWhileRunning && role == "user" && intent == HistoryIntent.MESSAGE
        }
        return when (intent) {
            HistoryIntent.CURRENT -> forkCurrent
            HistoryIntent.MESSAGE -> forkAtMessage
            HistoryIntent.REWIND -> rewindToMessage
        }
    }
}

/**
 * Web `isConversationHistoryBlocked` (`MessageActions.tsx`): the hub refuses
 * every history mutation while a Claude rewind branch is unconfirmed
 * (`metadata.claudeRewind`) or when native/hub transcripts have diverged —
 * the caller ANDs this with `conversationHistoryDiverged`.
 *
 * The intent counts when it is the record the hub writes: an object whose
 * `targetLocalId`, `truncateFromLocalId` and `keepBoundary` are non-blank
 * strings. Anything else is not one — a garbage scalar or an older hub's
 * shape (`requestedLocalId`/`phase`/`operationId`) — and reads as absent,
 * exactly as the hub's own `MetadataSchema` `.catch(undefined)` drops it, so
 * a bad value neither blocks the entries nor drags the metadata decode down.
 */
fun SessionMetadata.claudeRewindPending(): Boolean {
    val intent = claudeRewind as? JsonObject ?: return false
    return CLAUDE_REWIND_INTENT_FIELDS.all { field ->
        val value = intent[field] as? JsonPrimitive ?: return@all false
        value.isString && value.content.isNotBlank()
    }
}

/** The intent's identity — the three ids the hub always writes. */
private val CLAUDE_REWIND_INTENT_FIELDS = listOf("targetLocalId", "truncateFromLocalId", "keepBoundary")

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
                gate.permits("user", HistoryIntent.CURRENT) && isLatestBoundary -> HistoryActionKind.ForkCurrent
                // A user-only finished turn can be the latest completed
                // boundary while another turn runs: web anchors the fork
                // *before* that user turn, never from the live tail — the same
                // row the running codex fork hangs off.
                gate.permits("user", HistoryIntent.MESSAGE) && hasNativePoint &&
                    (!isLatestBoundary || gate.allowForkWhileRunning) -> HistoryActionKind.ForkAtMessage
                else -> null
            },
            rewind = gate.permits("user", HistoryIntent.REWIND) && hasNativePoint,
        )
        "assistant" -> {
            // Web `AssistantMessage.tsx`: an assistant row can offer the
            // historical fork through the next-user anchor; the anchor map is
            // only populated for the DSH-derived view, so other flavors keep
            // their fork-current-only assistant rows.
            val messageFork = gate.permits("assistant", HistoryIntent.MESSAGE)
            val anchor = if (messageFork) gate.assistantForkAnchors[blockKey] else null
            MessageHistoryActions(
                fork = when {
                    gate.permits("assistant", HistoryIntent.CURRENT) && isLatestBoundary -> HistoryActionKind.ForkCurrent
                    anchor != null -> HistoryActionKind.ForkAtMessage
                    else -> null
                },
                rewind = false,
            )
        }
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
 * 409 refusals an older hub answers a DSH historical fork with: those hubs
 * already ship the `/fork-preview` and `/fork` routes but not the DSH branch,
 * so an active DSH session gets the codex-only message-fork guard and an
 * archived one the codex-only inactive-fork guard. Matched exactly via
 * [ApiError.code] (the hub sends no `code` field, so it carries the `error`
 * string) — a hub that has the DSH branch never answers a DSH session with
 * them, and every other 409 (boundary_moved, runner offline, busy) must
 * stay visible.
 */
val DSH_FORK_UNAVAILABLE_REFUSALS: List<String> = listOf(
    "Historical fork is not supported for this session",
    "Inactive fork requires a Codex session with native history and a machine binding",
)

/** True when the hub's 409 says this hub has no DSH historical fork at all. */
fun isDshHistoricalForkUnavailable(error: ApiError): Boolean =
    error.status == 409 && DSH_FORK_UNAVAILABLE_REFUSALS.contains(error.code)
