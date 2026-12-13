package app.hapi.companion.feature.chat

import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import app.hapi.companion.feature.chat.blocks.HistoryActionsRow
import app.hapi.companion.feature.chat.blocks.UserTextBlockView
import app.hapi.companion.feature.chat.blocks.isSystemNote
import app.hapi.companion.feature.chat.blocks.rememberUserTextPresentation
import app.hapi.companion.feature.chat.share.ShareTurnSelection
import app.hapi.protocol.chat.AgentReasoningBlock
import app.hapi.protocol.chat.ChatBlock
import app.hapi.protocol.chat.CliOutputBlock
import app.hapi.protocol.chat.CodexReviewBlock
import app.hapi.protocol.chat.UserTextBlock
import app.hapi.protocol.chat.VisibleChatBlock
import app.hapi.protocol.chat.threadKey
import app.hapi.protocol.chat.visibleBlockRole

/** A stock transcript row, shared by the lazy transcript and complex native-list slots. */
@Composable
internal fun TranscriptMessageContent(
    block: VisibleChatBlock,
    toolOnly: Boolean = false,
    basePath: String? = null,
    processSteps: Int? = null,
    header: ChatHeaderUi? = null,
    footer: ResponseFooter? = null,
    target: TranscriptCardTarget? = null,
    onShareTurn: ((VisibleChatBlock) -> Unit)? = null,
    onShowMessageInfo: ((VisibleChatBlock) -> Unit)? = null,
    onBranchMessage: ((localId: String?, messageId: String?) -> Unit)? = null,
) {
    // History actions ride under EVERY top-level row, not
    // just text blocks: the latest completed boundary can
    // head an assistant run with a tool group, reasoning,
    // generated image, codex review, or cli output (web
    // renders MessageActions on every message regardless
    // of block kind). Sidechain children (ChatHost) never
    // pass through here.
    val historyRole = visibleBlockRole(block)
    // web: an assistant message's root is inset 4px
    // (`px-1`) unless it is nothing but tool parts
    // (`py-1` then); the user's own bubble runs out to the
    // 12px margin; a system event's line is centred anyway.
    val inset = Modifier.padding(horizontal = 4.dp)
    val insetRoot = historyRole == "assistant" && !toolOnly
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .then(if (insetRoot) inset else Modifier),
        horizontalAlignment =
            if (historyRole == "user") Alignment.End else Alignment.Start,
    ) {
        val userBlock = block as? UserTextBlock
        val userPresentation = userBlock?.let {
            rememberUserTextPresentation(
                it, header?.translateInput == true, header?.hasConversationBranch == true,
            )
        }
        if (userBlock != null && userPresentation != null) {
            UserTextBlockView(
                userBlock,
                userPresentation,
                bubbleModifier = target?.modifier ?: Modifier,
            )
        } else {
            ChatBlockCard(
                block = block,
                basePath = basePath,
                // A tool part's own padding (`py-1`).
                modifier = if (block.isToolPart()) Modifier.padding(vertical = 4.dp) else Modifier,
                processSteps = processSteps,
                target = target,
            )
        }
        // One row under the message (web `MessageActions`):
        // copy, the history actions, share-a-turn, details
        // and the time — a user message's in reverse.
        // Only user-role rows consume the local id
        // (fork-at-message / rewind native points);
        // assistant gating keys off the block key alone.
        val localId = when (block) {
            is UserTextBlock -> block.localId
            is CliOutputBlock -> block.localId
            else -> null
        }
        val blockKey = block.threadKey
        val historyGate = LocalChatInteractions.current?.historyGate
        val hasHistory = historyGate != null &&
            !messageHistoryActions(historyRole, localId, blockKey, historyGate).isEmpty
        // Stack share-turn: an anchored turn can be shared
        // as an image from its closing row.
        val shareable = remember(block) {
            ShareTurnSelection.canAnchorShareTurn(block)
        }
        val userText = when (block) {
            is UserTextBlock -> userPresentation?.text
            is CliOutputBlock -> block.text.takeIf { block.source == "user" }
            else -> null
        }
        val isUserRow = historyRole == "user"
        // Web `UserMessage.tsx`: the hub's own notices are a centred line with
        // no actions at all — nothing to copy, fork, branch or share.
        val systemNote = (block as? UserTextBlock)?.isSystemNote() == true
        // web `MessageTimestamp`: the message's own time, for a user message too.
        // A user's command output is a message with a time too (web `MessageActions align="end"`).
        val userTime = when (block) {
            is UserTextBlock -> block.invokedAt ?: block.createdAt
            is CliOutputBlock -> block.invokedAt ?: block.createdAt
            else -> null
        }?.takeIf { isUserRow }
        // The web draws one action row per assistant message, under its
        // last part ([buildResponseFooters]); a text part that is followed
        // by a tool or more text in the same run gets none, share button
        // included. A user message always has its own. The footer's copy is
        // gated by its parts alone and joined only by the click that
        // copies them, never per streaming revision.
        val showsRow = showsMessageActionsRow(
            isUserRow = isUserRow,
            systemNote = systemNote,
            shareable = shareable && onShareTurn != null,
            hasHistory = hasHistory,
            hasText = userText != null,
            hasTime = userTime != null,
            hasFooter = footer != null,
        )
        if (showsRow) {
            val messageAnchorId = blockKey.takeIf { it.isNotBlank() && localId == null }
            // P6s: the branch entry only where the hub could
            // actually cut — a taken message (`invokedAt`), a
            // point to name it by, and the history gate's
            // message-level fork. Anything else is a button
            // whose only outcome is a refusal.
            val branchAction = if (
                onBranchMessage != null && canBranchAtMessage(
                    role = historyRole,
                    localId = localId,
                    messageAnchorId = messageAnchorId,
                    invokedAt = (block as? ChatBlock)?.invokedAt,
                    gate = historyGate,
                )
            ) {
                { onBranchMessage(localId, messageAnchorId) }
            } else {
                null
            }
            MessageActionsRow(
                alignEnd = isUserRow,
                copyText = userText,
                footer = footer,
                history = { HistoryActionsRow(role = historyRole, localId = localId, blockKey = blockKey) },
                branch = branchAction,
                share = onShareTurn?.takeIf { shareable }?.let { share -> { share(block) } },
                info = footer?.detailsBlock?.let { details -> onShowMessageInfo?.let { show -> { show(details) } } },
                timestamp = (footer?.timestamp ?: userTime)?.let { rememberMessageTimestamp(it) },
                afterEndMargin = endMarginOf(block),
            )
        }
    }
}

/** The margin the web gives a block at its end, which the action row's `mt-1` folds into. */
private fun endMarginOf(block: VisibleChatBlock): Dp = when (block) {
    // `aui-reasoning-group my-3`
    is AgentReasoningBlock -> 12.dp
    // `CodexReviewCard`: `my-1`
    is CodexReviewBlock -> 4.dp
    else -> 0.dp
}
