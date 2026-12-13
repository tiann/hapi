package app.hapi.companion.feature.chat

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.MaterialTheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextDecoration
import androidx.compose.ui.unit.dp
import app.hapi.companion.R
import app.hapi.companion.ui.components.Text
import app.hapi.companion.ui.theme.HapiTypography
import app.hapi.companion.ui.theme.hapi
import app.hapi.companion.ui.theme.hapiTokens
import app.hapi.protocol.wire.ConversationBranchMetadata

/**
 * What the branch banner can say about where the session came from, in the
 * order the metadata has it: the session itself, the row the branch was taken
 * at, and how many reference entries the import carried.
 */
internal enum class BranchSourceFact { SESSION, MESSAGE, COUNT }

/**
 * The facts [source] can actually state (web `SessionChat.tsx` renders the
 * link and its notices from whatever the metadata holds). Empty when the
 * metadata names nothing — the banner is then the bare label, never a dead
 * link: there is nowhere to go.
 */
internal fun branchSourceFacts(source: ConversationBranchMetadata): List<BranchSourceFact> = buildList {
    if (source.sourceSessionId.isNotBlank()) add(BranchSourceFact.SESSION)
    if (!source.messageLocalId.isNullOrBlank() || !source.messageId.isNullOrBlank()) add(BranchSourceFact.MESSAGE)
    if (source.messageCount > 0) add(BranchSourceFact.COUNT)
}

/**
 * Web `SessionChat.tsx`'s branch banner: a session created by a portable
 * branch (a visible-text import) opens its thread with a line saying where it
 * came from. The line links to the source session while the host has session
 * navigation; the source's own facts and the workspace notice follow, and a
 * launch that has not settled says so (web `branch.uncertain`).
 */
@Composable
internal fun BranchSourceBanner(
    source: ConversationBranchMetadata,
    onOpenSource: ((sourceSessionId: String) -> Unit)? = null,
    modifier: Modifier = Modifier,
) {
    val tokens = MaterialTheme.hapiTokens
    val sourceSessionId = source.sourceSessionId.takeIf { it.isNotBlank() }
    val openSource: (() -> Unit)? = if (sourceSessionId != null && onOpenSource != null) {
        { onOpenSource(sourceSessionId) }
    } else {
        null
    }
    val openLabel = stringResource(R.string.chat_branch_source_open)
    val facts = remember(source) { branchSourceFacts(source) }
    Column(
        modifier = modifier
            .fillMaxWidth()
            .background(tokens.subtleBg)
            .padding(horizontal = 12.dp, vertical = 8.dp)
            .testTag(BRANCH_BANNER_TAG),
        verticalArrangement = Arrangement.spacedBy(2.dp),
    ) {
        Text(
            text = stringResource(R.string.chat_branch_source),
            style = HapiTypography.caption,
            color = if (openSource != null) MaterialTheme.hapi.link else MaterialTheme.hapi.hint,
            textDecoration = if (openSource != null) TextDecoration.Underline else null,
            modifier = Modifier
                .then(
                    if (openSource != null) {
                        Modifier
                            .clickable(role = Role.Button, onClick = openSource)
                            .semantics { contentDescription = openLabel }
                    } else {
                        Modifier
                    }
                )
                .testTag(BRANCH_BANNER_LINK_TAG),
        )
        for (fact in facts) {
            val text = when (fact) {
                BranchSourceFact.SESSION ->
                    stringResource(R.string.chat_branch_source_session, source.sourceSessionId)
                BranchSourceFact.MESSAGE -> stringResource(
                    R.string.chat_branch_source_message,
                    source.messageLocalId?.takeIf { it.isNotBlank() } ?: source.messageId.orEmpty(),
                )
                BranchSourceFact.COUNT -> stringResource(
                    R.string.chat_branch_source_count,
                    source.messageCount.toString(),
                )
            }
            Text(
                text = text,
                style = HapiTypography.caption,
                color = MaterialTheme.hapi.hint,
                modifier = Modifier.testTag("$BRANCH_BANNER_TAG-${fact.name.lowercase()}"),
            )
        }
        Text(
            text = stringResource(R.string.chat_branch_files_notice),
            style = HapiTypography.caption,
            color = MaterialTheme.hapi.hint,
        )
        if (!source.isStarted) {
            Text(
                text = stringResource(R.string.chat_branch_uncertain),
                style = HapiTypography.caption,
                color = MaterialTheme.hapi.warning,
                modifier = Modifier.semantics { liveRegion = LiveRegionMode.Polite },
            )
        }
    }
}

private const val BRANCH_BANNER_TAG = "chat-branch-source-banner"
private const val BRANCH_BANNER_LINK_TAG = "chat-branch-source-link"
