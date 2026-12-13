package app.hapi.companion.feature.chat.blocks

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.size
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import app.hapi.companion.R
import app.hapi.companion.feature.chat.ChatHistoryGate
import app.hapi.companion.feature.chat.MessageActionButton
import app.hapi.companion.feature.chat.HistoryActionKind
import app.hapi.companion.feature.chat.LocalChatInteractions
import app.hapi.companion.feature.chat.messageHistoryActions
import app.hapi.companion.ui.components.HapiIcons
import app.hapi.companion.ui.theme.hapi

/**
 * The fork / rewind buttons in the row under a message — the Android analogue
 * of the web `MessageActions` history cluster, drawn the way the web draws it
 * (the rewind, then the fork; 14px glyphs in 20px buttons). Renders nothing
 * unless the session's [ChatHistoryGate] offers an action for this row
 * (gating mirrors `UserMessage.tsx` / `AssistantMessage.tsx` via
 * [messageHistoryActions]).
 */
@Composable
fun HistoryActionsRow(
    role: String,
    localId: String?,
    /** The block's thread key (`VisibleChatBlock.threadKey`). */
    blockKey: String,
    modifier: Modifier = Modifier,
) {
    val interactions = LocalChatInteractions.current ?: return
    val actions = messageHistoryActions(
        role = role,
        localId = localId,
        blockKey = blockKey,
        gate = interactions.historyGate,
    )
    if (actions.isEmpty) return
    val hint = MaterialTheme.hapi.hint
    val forkLabel = stringResource(R.string.chat_history_fork)
    val rewindLabel = stringResource(R.string.chat_history_rewind)
    Row(
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(4.dp),
        modifier = modifier.testTag("chat-history-actions"),
    ) {
        if (actions.rewind) {
            MessageActionButton(
                onClick = { localId?.let { interactions.requestRewind(it) } },
                tag = "chat-history-rewind",
                description = rewindLabel,
            ) {
                // web `RewindIcon`, 14px.
                Icon(HapiIcons.Rewind, contentDescription = null, tint = hint, modifier = Modifier.size(14.dp))
            }
        }
        actions.fork?.let { fork ->
            MessageActionButton(
                onClick = {
                    when (fork) {
                        HistoryActionKind.ForkCurrent -> interactions.requestForkCurrent()
                        // historical fork: user rows anchor at their own
                        // localId (hasNativePoint guarantees it); an
                        // assistant row anchors at the next user localId the
                        // gate mapped for its block key.
                        HistoryActionKind.ForkAtMessage -> {
                            val anchor = localId ?: interactions.historyGate.assistantForkAnchors[blockKey]
                            anchor?.let { interactions.requestForkAtMessage(it) }
                        }
                    }
                },
                tag = "chat-history-fork",
                description = forkLabel,
            ) {
                // web `ForkIcon`, 14px.
                Icon(HapiIcons.Fork, contentDescription = null, tint = hint, modifier = Modifier.size(14.dp))
            }
        }
    }
}
