package app.hapi.companion.feature.chat

import androidx.compose.runtime.Immutable
import androidx.compose.runtime.compositionLocalOf
import kotlinx.coroutines.flow.StateFlow

/**
 * Interaction callbacks + optimistic overlay for chat blocks (B-M3ab),
 * provided by [ChatScreen] via [LocalChatInteractions]. Null (previews,
 * tests, read-only embeddings) keeps blocks in their M2 read-only rendering.
 *
 * [permissionOverrides] rides here (not per-block props) so deeply nested
 * tool cards — groups, sidechains — see optimistic state without threading
 * parameters through every layer.
 */
@Immutable
data class ChatInteractions(
    /** Raw agent flavor id — selects the permission button set. */
    val flavor: String?,
    val permissionOverrides: Map<String, PermissionRowOverride>,
    val resolvePermission: (requestId: String, action: PermissionAction) -> Unit,
    val retryFailedMessage: (localId: String) -> Unit,
    val codexPlanActions: CodexPlanActions = CodexPlanActions(),
    val implementCodexPlan: (planId: String) -> Unit = {},
    val continueCodexPlan: (planId: String) -> Unit = {},
    /**
     * Conversation-history availability shared by message rows (fork/rewind);
     * the all-off default renders no actions — inspection hosts and previews.
     */
    val historyGate: ChatHistoryGate = ChatHistoryGate(),
    val requestForkCurrent: () -> Unit = {},
    val requestForkAtMessage: (messageLocalId: String) -> Unit = {},
    val requestRewind: (messageLocalId: String) -> Unit = {},
    /** ✕ on a send that failed: its row goes (web `dismiss` of a failed row). */
    val dropFailedMessage: (localId: String) -> Unit = {},
    /** ✎ on a send that failed: its text goes back to an empty composer, and its row goes. */
    val editFailedMessage: (localId: String) -> Unit = {},
    /** Why each failed send failed, by local id: what its row says after the word for it. */
    val sendFailures: StateFlow<Map<String, String>>? = null,
    /**
     * Of the sends whose session could not come back, what kept it, by local
     * id (web `resumeFailure`): the row then says the page's own sentence for it.
     */
    val sendResumeFailures: StateFlow<Map<String, ResumeFailure>>? = null,
    /**
     * Failed rows that are copies kept for an edit of a send the hub has not
     * answered for yet (web `sendIsAwaitingCancel`): no Retry and no Edit.
     */
    val sendAwaitingCancel: StateFlow<Set<String>>? = null,
    /**
     * On-demand full message fetch (`R3-12`): triggered when a collapsible card
     * (reasoning, tool details, plan, compact summary) expands so a row
     * delivered under `previewMode=1` is replaced in place with its full body.
     */
    val ensureFullMessage: (blockId: String) -> Unit = {},
    /** Hub setting `sessionSummaryInChat`: true renders compact status summary footer; false strips it. */
    val showSessionSummaryInChat: Boolean = false,
    /**
     * Inline preview bytes of one message attachment the message page left out
     * (`hasPreview`, web `fetchMessageAttachmentPreviewBlob`), or null when
     * there are none to show. Null here renders no lazy thumbnails at all
     * (previews, inspection hosts) — the filename chip stays.
     */
    val attachmentPreviewBytes: (suspend (messageId: String, attachmentId: String) -> ByteArray?)? = null,
)

/** Dynamic local: override churn invalidates readers only, not the whole tree. */
val LocalChatInteractions = compositionLocalOf<ChatInteractions?> { null }
