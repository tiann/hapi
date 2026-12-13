package app.hapi.companion.feature.chat.blocks

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.tooling.preview.Preview
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import app.hapi.companion.R
import app.hapi.companion.ui.components.HapiAlertDialog
import app.hapi.companion.ui.components.HapiIcons
import app.hapi.companion.ui.components.Text
import app.hapi.companion.ui.markdown.CodeBlock
import app.hapi.companion.ui.theme.HapiTheme
import app.hapi.companion.ui.theme.HapiTypography
import app.hapi.companion.ui.theme.hapi
import app.hapi.companion.ui.theme.hapiTokens
import app.hapi.protocol.chat.CliOutputBlock

/** The web's preview cut: `collapsedHeight={220}`. */
private val PREVIEW_HEIGHT = 220.dp

/**
 * What the CLI echoed for a `/command`: a card (the web's `CliOutputBlock`)
 * with the command's name over its output as a code block — the sections
 * "Command", "Stdout"… labelled ([CliOutputContent]) — cut to a preview
 * when long. The whole card opens the full output in a dialog.
 *
 * A user's command output sits at the end of the row at 92% of it, inside
 * the message's 4px (`px-1`, then `ml-auto w-full max-w-[92%]`) — a user's
 * row has no inset of its own, so the 4px is this view's; the assistant's
 * takes the row, inside the 4px the transcript already gives its row.
 */
@Composable
fun CliOutputBlockView(block: CliOutputBlock, modifier: Modifier = Modifier) {
    val labels = CliOutputContent.Labels(
        commandName = stringResource(R.string.cli_section_command_name),
        commandMessage = stringResource(R.string.cli_section_command_message),
        commandArgs = stringResource(R.string.cli_section_command_args),
        stdout = stringResource(R.string.cli_section_stdout),
        stderr = stringResource(R.string.cli_section_stderr),
    )
    val content = remember(block.text, labels) { CliOutputContent.build(block.text, labels) }
    val commandName = remember(block.text) { CliOutputContent.commandName(block.text) }
    val collapsed = remember(content) { CliOutputContent.collapses(content) }
    val title = commandName ?: labels.commandName
    val terminalLabel = stringResource(R.string.cli_output_terminal_label)
    val fromUser = block.source == "user"
    var open by remember { mutableStateOf(false) }
    val collapsedState = stringResource(R.string.chat_reasoning_state_collapsed)
    val expandedState = stringResource(R.string.chat_reasoning_state_expanded)

    // The wrapper takes the row and lays the card out inside it, wherever
    // the parent would put a smaller child.
    BoxWithConstraints(
        contentAlignment = if (fromUser) Alignment.TopEnd else Alignment.TopStart,
        modifier = modifier
            .then(if (fromUser) Modifier.padding(horizontal = 4.dp) else Modifier)
            .fillMaxWidth(),
    ) {
        Column(
            // web: `rounded-[20px] bg-[tool-card-bg] p-3`, its two rows 8px apart.
            modifier = Modifier
                .testTag("cli-output-card")
                .width(if (fromUser) maxWidth * 0.92f else maxWidth)
                .clip(RoundedCornerShape(20.dp))
                .background(MaterialTheme.hapiTokens.toolCardBg)
                .clickable(role = Role.Button) { open = true }
                // P6f: the preview's fold, in the reader's language — the card
                // is cut short until it is opened.
                .semantics {
                    stateDescription = if (collapsed && !open) collapsedState else expandedState
                }
                .padding(12.dp),
            verticalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Row(
                modifier = Modifier.fillMaxWidth().testTag("cli-output-header"),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.SpaceBetween,
            ) {
                Row(
                    modifier = Modifier.weight(1f),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    Icon(
                        imageVector = HapiIcons.CliOutput,
                        contentDescription = null,
                        tint = MaterialTheme.hapiTokens.toolCardAccent,
                        modifier = Modifier.testTag("cli-output-icon").size(16.dp),
                    )
                    // `text-sm font-medium leading-tight`, one line.
                    Text(
                        text = title,
                        style = HapiTypography.wholeLines(
                            MaterialTheme.typography.bodyMedium.copy(lineHeight = 17.5.sp, fontWeight = FontWeight.Medium),
                        ),
                        color = MaterialTheme.hapiTokens.fg,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
                Icon(
                    imageVector = HapiIcons.ToolDetails,
                    contentDescription = null,
                    tint = MaterialTheme.hapi.hint,
                    modifier = Modifier.testTag("cli-output-chevron").size(16.dp),
                )
            }
            CodeBlock(
                code = content,
                language = "shellscript",
                title = terminalLabel,
                // No buttons inside something that is itself a button.
                showActions = false,
                collapseLongContent = collapsed,
                collapsedHeight = PREVIEW_HEIGHT,
            )
        }
    }
    if (open) {
        HapiAlertDialog(
            onDismissRequest = { open = false },
            title = { Text(title) },
            content = { CodeBlock(code = content, language = "shellscript", title = terminalLabel) },
        )
    }
}

@Preview(showBackground = true)
@Composable
private fun CliOutputBlockPreview() {
    HapiTheme {
        Surface {
            CliOutputBlockView(
                CliOutputBlock(
                    id = "c1",
                    localId = null,
                    createdAt = 0,
                    invokedAt = null,
                    text = "<command-name>/goal</command-name>\n<command-args>ship it</command-args>\n" +
                        "<local-command-stdout>Context usage: 84k/200k tokens (42%)</local-command-stdout>",
                    source = "user",
                    meta = null,
                ),
                modifier = Modifier.padding(12.dp),
            )
        }
    }
}
