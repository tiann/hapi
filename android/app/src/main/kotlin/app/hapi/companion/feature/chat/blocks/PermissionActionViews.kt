package app.hapi.companion.feature.chat.blocks

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.width
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.tooling.preview.Preview
import androidx.compose.ui.unit.dp
import app.hapi.companion.R
import app.hapi.companion.feature.chat.PermissionAction
import app.hapi.companion.feature.chat.PermissionRowOverride
import app.hapi.companion.ui.components.ChatActionButton
import app.hapi.companion.ui.components.ChatActionProminence
import app.hapi.companion.ui.theme.HapiTheme
import app.hapi.companion.ui.theme.HapiTypography
import app.hapi.companion.ui.theme.hapi
import app.hapi.protocol.chat.ChatToolCall
import app.hapi.protocol.catalog.Flavors

/**
 * Pending-permission footers (B-M3b): the approval buttons for ordinary tool
 * permissions; AskUserQuestion / request_user_input reuse the inline
 * [QuestionAnswerFormView]. Flavor logic mirrors `PermissionFooter.tsx`:
 *
 * - codex family (incl. cursor and codex-dialect tool names): Allow
 *   (`decision: approved`) / Abort (`decision: abort`) + overflow
 *   Allow-for-session (`decision: approved_for_session`);
 * - everyone else: Allow (`{}`) / Deny (`{}`) + overflow Allow-for-session
 *   (claude: `allowTools`) and, for claude edit tools, Allow-all-edits
 *   (`mode: acceptEdits`).
 */
@Composable
fun PendingPermissionFooter(
    tool: ChatToolCall,
    requestId: String,
    flavor: String?,
    override: PermissionRowOverride?,
    onAction: (String, PermissionAction) -> Unit,
    modifier: Modifier = Modifier,
) {
    if (isQuestionDetailsTool(tool.name)) {
        if (override == PermissionRowOverride.AlreadyHandled) {
            AlreadyHandledLine(modifier)
        } else {
            QuestionAnswerFormView(
                tool = tool,
                requestId = requestId,
                enabled = true,
                submitting = override == PermissionRowOverride.Resolving,
                openDetails = null,
                onSubmit = { action -> onAction(requestId, action) },
                modifier = modifier,
            )
        }
    } else {
        PermissionActionsRow(
            tool = tool,
            requestId = requestId,
            flavor = flavor,
            override = override,
            onAction = onAction,
            modifier = modifier,
        )
    }
}

/** `PermissionFooter.isCodexSession` twin (UI button-set selection). */
private fun isCodexUx(flavor: String?, toolName: String): Boolean =
    // A Cursor plan proposal is a one-shot Allow/Deny.
    toolName != "CursorCreatePlan" && (
        Flavors.isCodexFamily(flavor) || flavor == "cursor" ||
            toolName.startsWith("Codex") || toolName.startsWith("Gemini") ||
            toolName.startsWith("OpenCode") || toolName.startsWith("Copilot") ||
            toolName.startsWith("Cursor")
        )

private val EDIT_TOOLS = setOf("Edit", "MultiEdit", "Write", "NotebookEdit")

private val HIDE_ALLOW_FOR_SESSION = EDIT_TOOLS +
    setOf("exit_plan_mode", "ExitPlanMode", "CursorCreatePlan")

internal class PermissionActionOptions(flavor: String?, toolName: String, approvals: List<String>?) {
    private val codex = isCodexUx(flavor, toolName)
    val abortInMenu = approvals?.contains("denied") == true
    val abort = !abortInMenu && (codex || approvals != null)
    val canAllow = approvals?.contains("approved") != false
    val canAllowForSession = approvals?.contains("approved_for_session") ?: (codex || toolName !in HIDE_ALLOW_FOR_SESSION)
    val canAllowAllEdits = flavor == "claude" && toolName in EDIT_TOOLS
}

@Composable
private fun PermissionActionsRow(
    tool: ChatToolCall,
    requestId: String,
    flavor: String?,
    override: PermissionRowOverride?,
    onAction: (String, PermissionAction) -> Unit,
    modifier: Modifier = Modifier,
) {
    if (override == PermissionRowOverride.AlreadyHandled) {
        AlreadyHandledLine(modifier)
        return
    }
    val resolving = override == PermissionRowOverride.Resolving
    val options = PermissionActionOptions(flavor, tool.name, tool.permission?.approvalOptions)
    var overflowOpen by remember { mutableStateOf(false) }

    // The status line above owns the in-flight spinner; buttons only disable,
    // so the row never changes shape while a decision is submitting.
    Row(
        modifier = modifier
            .fillMaxWidth()
            .padding(start = 12.dp, end = 4.dp, top = 4.dp, bottom = 8.dp),
        horizontalArrangement = Arrangement.spacedBy(8.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        if (options.canAllow) {
            ChatActionButton(
                onClick = { onAction(requestId, PermissionAction.Allow) },
                enabled = !resolving,
                prominence = ChatActionProminence.Primary,
                modifier = Modifier.weight(1f),
            ) {
                Text(stringResource(R.string.chat_perm_allow))
            }
        }
        ChatActionButton(
            onClick = {
                onAction(requestId, if (options.abort) PermissionAction.Abort else PermissionAction.Deny)
            },
            enabled = !resolving,
            modifier = Modifier.weight(1f),
        ) {
            Text(stringResource(if (options.abort) R.string.chat_perm_abort else R.string.chat_perm_deny))
        }
        if (options.canAllowForSession || options.canAllowAllEdits || options.abortInMenu) {
            Box {
                IconButton(onClick = { overflowOpen = true }, enabled = !resolving) {
                    Icon(
                        painterResource(R.drawable.ic_sym_more_horiz),
                        contentDescription = stringResource(R.string.chat_perm_more_options),
                        tint = MaterialTheme.hapi.textSecondary,
                    )
                }
                DropdownMenu(expanded = overflowOpen, onDismissRequest = { overflowOpen = false }) {
                    if (options.canAllowForSession) {
                        DropdownMenuItem(
                            text = { Text(stringResource(R.string.chat_perm_allow_for_session)) },
                            onClick = {
                                overflowOpen = false
                                onAction(requestId, PermissionAction.AllowForSession)
                            },
                        )
                    }
                    if (options.canAllowAllEdits) {
                        DropdownMenuItem(
                            text = { Text(stringResource(R.string.chat_perm_allow_all_edits)) },
                            onClick = {
                                overflowOpen = false
                                onAction(requestId, PermissionAction.AllowAllEdits)
                            },
                        )
                    }
                    if (options.abortInMenu) {
                        DropdownMenuItem(
                            text = { Text(stringResource(R.string.chat_perm_abort)) },
                            onClick = {
                                overflowOpen = false
                                onAction(requestId, PermissionAction.Abort)
                            },
                        )
                    }
                }
            }
        } else {
            Spacer(Modifier.width(4.dp))
        }
    }
}

@Composable
private fun AlreadyHandledLine(modifier: Modifier = Modifier) {
    Text(
        text = stringResource(R.string.chat_perm_already_handled),
        style = HapiTypography.caption,
        color = MaterialTheme.hapi.textSecondary,
        modifier = modifier.padding(horizontal = 12.dp, vertical = 8.dp),
    )
}

// -------------------------------------------------------------- previews --

@Preview(showBackground = true)
@Composable
private fun PermissionActionsPreview() {
    HapiTheme {
        Surface {
            Column(
                modifier = Modifier.padding(12.dp),
                verticalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                PermissionActionsRow(
                    tool = previewToolCall("p1", "Bash", input = mapOf("command" to "rm -rf build")).tool,
                    requestId = "p1",
                    flavor = "claude",
                    override = null,
                    onAction = { _, _ -> },
                )
                PermissionActionsRow(
                    tool = previewToolCall("p2", "Edit", input = mapOf("file_path" to "/a/b.kt")).tool,
                    requestId = "p2",
                    flavor = "claude",
                    override = PermissionRowOverride.Resolving,
                    onAction = { _, _ -> },
                )
                PermissionActionsRow(
                    tool = previewToolCall("p3", "CodexBash", input = mapOf("command" to "ls")).tool,
                    requestId = "p3",
                    flavor = "codex",
                    override = null,
                    onAction = { _, _ -> },
                )
                PermissionActionsRow(
                    tool = previewToolCall("p4", "Bash").tool,
                    requestId = "p4",
                    flavor = "claude",
                    override = PermissionRowOverride.AlreadyHandled,
                    onAction = { _, _ -> },
                )
            }
        }
    }
}
