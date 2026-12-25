package app.hapi.companion.feature.chat.blocks

import androidx.compose.animation.animateContentSize
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.rotate
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.tooling.preview.Preview
import androidx.compose.ui.unit.dp
import app.hapi.companion.R
import app.hapi.companion.ui.markdown.Markdown
import app.hapi.companion.ui.theme.HapiTheme
import app.hapi.companion.ui.theme.HapiTypography
import app.hapi.companion.ui.theme.hapi
import app.hapi.protocol.chat.AgentReasoningBlock
import app.hapi.protocol.chat.AgentTextBlock

/** Assistant prose: full-width markdown (the shared M2d1 renderer). */
@Composable
fun AgentTextBlockView(block: AgentTextBlock, modifier: Modifier = Modifier) {
    // History actions (fork-current at the latest boundary) render from the
    // transcript row wrapper, not here — see ChatTranscript.
    Markdown(text = block.text, modifier = modifier.fillMaxWidth())
}

/**
 * Extended thinking (iOS `AgentReasoningBlockView`): a quiet chevron + label
 * that expands in place to the full reasoning Markdown. The body stays
 * subdued (75% opacity behind a hairline rule) because it is meta-content,
 * not the answer.
 */
@Composable
fun AgentReasoningBlockView(block: AgentReasoningBlock, modifier: Modifier = Modifier, rowKey: String = block.id) {
    var expanded by rememberSaveable(rowKey) { mutableStateOf(false) }
    val secondary = MaterialTheme.hapi.textSecondary
    val hairline = MaterialTheme.hapi.divider
    val chevronRotation by animateFloatAsState(if (expanded) 90f else 0f, label = "reasoning-chevron")
    val stateLabel = stringResource(if (expanded) R.string.chat_reasoning_state_expanded else R.string.chat_reasoning_state_collapsed)

    Column(
        modifier = modifier
            .fillMaxWidth()
            .animateContentSize(),
    ) {
        Row(
            verticalAlignment = Alignment.CenterVertically,
            modifier = Modifier
                .clip(RoundedCornerShape(8.dp))
                .clickable(role = Role.Button) { expanded = !expanded }
                .semantics { stateDescription = stateLabel }
                .heightIn(min = 32.dp)
                .padding(end = 8.dp)
                .testTag("reasoning-toggle"),
        ) {
            Icon(
                painter = painterResource(R.drawable.ic_sym_chevron_right),
                contentDescription = null,
                tint = secondary,
                modifier = Modifier.size(16.dp).rotate(chevronRotation),
            )
            Text(
                text = stringResource(if (expanded) R.string.chat_reasoning_expanded else R.string.chat_reasoning_collapsed),
                style = HapiTypography.rowSubtitle.copy(fontWeight = FontWeight.Medium),
                color = secondary,
                modifier = Modifier.padding(start = 4.dp),
            )
        }
        if (expanded) {
            // The hairline is drawn behind the body instead of being a
            // fillMaxHeight child under `height(IntrinsicSize.Min)`: that
            // intrinsic pass only sees the image span's degraded height estimate
            // (no text lines, width capped at 320dp), so the body was pinned to
            // 240dp and an inline image's 3:4 box (0.75 x the real column width)
            // was measured under that ceiling — clipped, or painted over the
            // next block where the paragraph does not clamp. Same bar-drawing
            // approach as the markdown blockquote.
            Row(
                modifier = Modifier
                    .padding(start = 7.dp, top = 4.dp, bottom = 4.dp)
                    .drawBehind {
                        drawRoundRect(
                            color = hairline,
                            topLeft = Offset.Zero,
                            size = Size(2.dp.toPx(), size.height),
                            cornerRadius = CornerRadius(1.dp.toPx()),
                        )
                    }
                    .testTag("reasoning-body"),
            ) {
                Markdown(
                    text = block.text,
                    modifier = Modifier
                        .padding(start = 12.dp)
                        .alpha(0.75f),
                )
            }
        }
    }
}

@Preview(showBackground = true)
@Composable
private fun AgentTextBlockPreview() {
    HapiTheme {
        Surface {
            Column(modifier = Modifier.padding(12.dp)) {
                AgentTextBlockView(
                    AgentTextBlock(
                        id = "a1",
                        localId = null,
                        createdAt = 0,
                        invokedAt = null,
                        text = "The failing test was a **cursor regression**:\n\n" +
                            "1. `beforeSeq` lost its `beforeAt` half\n" +
                            "2. the hub returned `reset: true`\n\n" +
                            "```kotlin\nval cursor = MessagePosition(at, seq)\n```",
                        meta = null,
                    ),
                )
                AgentReasoningBlockView(
                    AgentReasoningBlock(
                        id = "r1",
                        localId = null,
                        createdAt = 0,
                        invokedAt = null,
                        text = "The user wants pagination fixed. Let me check the cursor pair first…",
                        meta = null,
                    ),
                )
            }
        }
    }
}
