package app.hapi.companion.feature.chat.blocks

import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.wrapContentHeight
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.unit.dp
import app.hapi.companion.R
import app.hapi.companion.feature.chat.ChatHistoryGate
import app.hapi.companion.feature.chat.HistoryActionKind
import app.hapi.companion.feature.chat.LocalChatInteractions
import app.hapi.companion.feature.chat.ResponseActionGlyph
import app.hapi.companion.feature.chat.messageHistoryActions
import app.hapi.companion.ui.theme.hapi

/**
 * The fork / rewind action row under a message bubble — the Android analogue
 * of the web `MessageActions` history cluster. Renders nothing unless the
 * session's [ChatHistoryGate] offers an action for this row (gating mirrors
 * `UserMessage.tsx` / `AssistantMessage.tsx` via [messageHistoryActions];
 * the whole cluster hides while locked, matching web `actionsLocked`).
 *
 * Glyphs match the response row's copy / share / details ([ResponseActionGlyph],
 * Material Symbols Rounded): 16dp artwork in a 28dp circle tinted
 * `hapi.textSecondary`, with the accessible name on the icon.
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
    Row(
        modifier = modifier.padding(top = 2.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        val forkLabel = stringResource(R.string.chat_history_fork)
        when (actions.fork) {
            HistoryActionKind.ForkCurrent -> HistoryActionGlyph(
                icon = R.drawable.ic_sym_alt_route,
                label = forkLabel,
                tag = "chat-message-fork-current",
                onClick = interactions.requestForkCurrent,
            )
            // historical fork: hasNativePoint guarantees localId
            HistoryActionKind.ForkAtMessage -> HistoryActionGlyph(
                icon = R.drawable.ic_sym_alt_route,
                label = forkLabel,
                tag = "chat-message-fork-at",
                onClick = { localId?.let(interactions.requestForkAtMessage) },
            )
            null -> Unit
        }
        if (actions.forkBefore) {
            // Spelled out: next to the fork glyph an icon alone would not say
            // which of the two leaves this message out.
            Text(
                text = stringResource(R.string.chat_history_fork_before),
                style = MaterialTheme.typography.labelSmall,
                color = MaterialTheme.hapi.textSecondary,
                modifier = Modifier
                    .clip(CircleShape)
                    .clickable(role = Role.Button) { localId?.let(interactions.requestForkAtMessage) }
                    .heightIn(min = 28.dp)
                    .wrapContentHeight()
                    .padding(horizontal = 8.dp)
                    .testTag("chat-message-fork-before"),
            )
        }
        if (actions.rewind) {
            HistoryActionGlyph(
                icon = R.drawable.ic_sym_settings_backup_restore,
                label = stringResource(R.string.chat_history_rewind),
                tag = "chat-message-rewind",
                onClick = { localId?.let(interactions.requestRewind) },
            )
        }
    }
}

@Composable
private fun HistoryActionGlyph(icon: Int, label: String, tag: String, onClick: () -> Unit) {
    ResponseActionGlyph(onClick = onClick, tag = tag) {
        Icon(
            painterResource(icon),
            contentDescription = label,
            tint = MaterialTheme.hapi.textSecondary,
            modifier = Modifier.size(16.dp),
        )
    }
}
