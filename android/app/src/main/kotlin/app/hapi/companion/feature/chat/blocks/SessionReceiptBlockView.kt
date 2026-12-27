package app.hapi.companion.feature.chat.blocks

import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.wrapContentHeight
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.clipToBounds
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.draw.drawWithContent
import androidx.compose.ui.draw.rotate
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.BlendMode
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.CompositingStrategy
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.res.pluralStringResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import app.hapi.companion.R
import app.hapi.companion.feature.chat.LocalChatMedia
import app.hapi.companion.ui.markdown.LocalMarkdownLinkHandler
import app.hapi.companion.ui.markdown.Markdown
import app.hapi.companion.ui.markdown.MarkdownLinkHandler
import app.hapi.companion.ui.theme.HapiTypography
import app.hapi.companion.ui.theme.hapi
import app.hapi.protocol.chat.SessionReceipt

/** Opens a file of a session other than the open one; null (previews) leaves such links inert. */
val LocalOpenSessionFile = staticCompositionLocalOf<((sessionId: String, path: String, line: Int?) -> Unit)?> { null }

/** Longer replies start folded: the agent usually sums them up right below (web `isLongReply`). */
private fun isLongReply(text: String): Boolean = text.length > 600 || text.count { it == '\n' } >= 10

/**
 * A peer's reply the hub posted into this session (web `SessionReceiptCard`):
 * the peer's name opens its chat, the reply renders as Markdown.
 */
@Composable
fun SessionReceiptBlockView(id: String, receipt: SessionReceipt, modifier: Modifier = Modifier) {
    val links = LocalMarkdownLinkHandler.current
    val secondary = MaterialTheme.hapi.textSecondary
    val label = stringResource(R.string.chat_receipt_label, receipt.childName)
    val covers = if (receipt.covers > 1) pluralStringResource(R.plurals.chat_receipt_covers, receipt.covers, receipt.covers) else null
    ToolCardSurface(modifier.testTag("session-receipt")) {
        Column(Modifier.fillMaxWidth().padding(bottom = 12.dp)) {
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(6.dp),
                modifier = Modifier
                    .fillMaxWidth()
                    .clickable(role = Role.Button) { links.onSessionReference(receipt.childSessionId) }
                    .semantics(mergeDescendants = true) {
                        contentDescription = label
                        if (covers != null) stateDescription = covers
                    }
                    .heightIn(min = 44.dp)
                    .padding(horizontal = 12.dp)
                    .testTag("session-receipt-open"),
            ) {
                Icon(
                    painterResource(R.drawable.ic_sym_subdirectory_arrow_right), contentDescription = null,
                    tint = secondary, modifier = Modifier.size(16.dp),
                )
                Text(
                    receipt.childName, style = HapiTypography.rowSubtitle.copy(fontWeight = FontWeight.Medium),
                    maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.weight(1f),
                )
                if (covers != null) Text(covers, style = HapiTypography.caption, color = secondary)
                Icon(
                    painterResource(R.drawable.ic_sym_chevron_right), contentDescription = null,
                    tint = secondary, modifier = Modifier.size(16.dp),
                )
            }
            Column(Modifier.padding(horizontal = 12.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                receipt.unanswered.forEach { outcome ->
                    Text(
                        when (outcome) {
                            SessionReceipt.Unanswered.NoReply -> stringResource(R.string.chat_receipt_no_reply)
                            SessionReceipt.Unanswered.Canceled -> stringResource(R.string.chat_receipt_canceled)
                            is SessionReceipt.Unanswered.Died -> stringResource(R.string.chat_receipt_died, outcome.reason)
                        },
                        style = HapiTypography.rowSubtitle, color = secondary,
                    )
                }
                PeerContentScope(receipt.childSessionId) {
                    val earlier = receipt.replies.dropLast(1)
                    if (earlier.isNotEmpty()) EarlierReplies(id, earlier)
                    receipt.replies.lastOrNull()?.let { LatestReply(id, it) }
                }
            }
        }
    }
}

/** Files and images the reply names are in the peer's workspace, not in the open session's. */
@Composable
private fun PeerContentScope(sessionId: String, content: @Composable () -> Unit) {
    val links = LocalMarkdownLinkHandler.current
    val openFile = LocalOpenSessionFile.current
    val media = LocalChatMedia.current
    val peerLinks = remember(links, openFile, sessionId) {
        object : MarkdownLinkHandler by links {
            override fun onFilePath(path: String, line: Int?) {
                openFile?.invoke(sessionId, path, line)
            }
        }
    }
    val peerRoot = media.peerWorkspacePath(sessionId)
    val peerMedia = remember(media, sessionId, peerRoot) { media.copy(sessionId = sessionId, workspacePath = { peerRoot }) }
    CompositionLocalProvider(LocalMarkdownLinkHandler provides peerLinks, LocalChatMedia provides peerMedia, content = content)
}

@Composable
private fun EarlierReplies(id: String, replies: List<SessionReceipt.Reply>) {
    var expanded by rememberSaveable(id, "earlier") { mutableStateOf(false) }
    val rotation by animateFloatAsState(if (expanded) 90f else 0f, label = "receipt-chevron")
    val secondary = MaterialTheme.hapi.textSecondary
    val hairline = MaterialTheme.hapi.divider
    Column {
        Row(
            verticalAlignment = Alignment.CenterVertically,
            modifier = Modifier.toggle(expanded) { expanded = !expanded }.testTag("session-receipt-earlier"),
        ) {
            Icon(
                painterResource(R.drawable.ic_sym_chevron_right), contentDescription = null,
                tint = secondary, modifier = Modifier.size(16.dp).rotate(rotation),
            )
            Text(
                stringResource(R.string.chat_receipt_earlier, replies.size),
                style = HapiTypography.rowSubtitle, color = secondary, modifier = Modifier.padding(start = 4.dp),
            )
        }
        if (expanded) {
            Column(verticalArrangement = Arrangement.spacedBy(12.dp), modifier = Modifier.padding(top = 4.dp)) {
                replies.forEach { reply ->
                    ReplyBody(
                        reply,
                        Modifier
                            .drawBehind { drawRect(hairline, size = Size(2.dp.toPx(), size.height)) }
                            .padding(start = 12.dp),
                    )
                }
            }
        }
    }
}

@Composable
private fun LatestReply(id: String, reply: SessionReceipt.Reply) {
    val foldable = remember(reply.text) { isLongReply(reply.text) }
    var expanded by rememberSaveable(id, "latest") { mutableStateOf(false) }
    if (!foldable || expanded) {
        ReplyBody(reply, Modifier)
    } else {
        Box(
            Modifier
                .fillMaxWidth()
                .heightIn(max = 168.dp)
                .clipToBounds()
                .graphicsLayer { compositingStrategy = CompositingStrategy.Offscreen }
                .drawWithContent {
                    drawContent()
                    drawRect(Brush.verticalGradient(0.6f to Color.Black, 1f to Color.Transparent), blendMode = BlendMode.DstIn)
                }
                .testTag("session-receipt-folded"),
        ) {
            ReplyBody(reply, Modifier.wrapContentHeight(Alignment.Top, unbounded = true))
        }
    }
    if (foldable) {
        Text(
            stringResource(if (expanded) R.string.chat_receipt_show_less else R.string.chat_receipt_show_more),
            style = HapiTypography.rowSubtitle.copy(fontWeight = FontWeight.Medium),
            color = MaterialTheme.hapi.textSecondary,
            modifier = Modifier.toggle(expanded) { expanded = !expanded }.padding(vertical = 6.dp).testTag("session-receipt-toggle"),
        )
    }
}

@Composable
private fun ReplyBody(reply: SessionReceipt.Reply, modifier: Modifier) {
    Column(modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(6.dp)) {
        Markdown(reply.text)
        if (reply.truncated) {
            Text(stringResource(R.string.chat_receipt_truncated), style = HapiTypography.caption, color = MaterialTheme.hapi.textSecondary)
        }
    }
}

@Composable
private fun Modifier.toggle(expanded: Boolean, onClick: () -> Unit): Modifier {
    val state = stringResource(if (expanded) R.string.chat_reasoning_state_expanded else R.string.chat_reasoning_state_collapsed)
    return clip(RoundedCornerShape(8.dp))
        .clickable(role = Role.Button, onClick = onClick)
        .semantics { stateDescription = state }
        .heightIn(min = 32.dp)
}
