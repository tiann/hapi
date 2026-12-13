package app.hapi.companion.feature.chat.blocks

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.rotate
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.tooling.preview.Preview
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import app.hapi.companion.R
import app.hapi.companion.feature.chat.PermissionAction
import app.hapi.companion.feature.chat.PermissionRowOverride
import app.hapi.companion.feature.sessions.DialogRefusal
import app.hapi.companion.feature.sessions.words
import app.hapi.companion.ui.components.rememberSpinnerTurns
import app.hapi.protocol.chat.ChatToolCall
import app.hapi.protocol.catalog.Flavors
import app.hapi.protocol.wire.AgentStatePermissionOption
import app.hapi.companion.ui.components.HapiIcons
import app.hapi.companion.ui.components.Text
import app.hapi.companion.ui.theme.HapiTheme
import app.hapi.companion.ui.theme.HapiTypography
import app.hapi.companion.ui.theme.hapi
import app.hapi.companion.ui.theme.hapiTokens

/**
 * The card under a tool that waits for the operator's answer (web
 * `components/ToolCard/PermissionFooter.tsx`), as the web draws it on a phone:
 * a card of the page's background inside the tool card, with what is waiting,
 * what it says of an answer the hub did not take, and the answers — full-width
 * pills, one under another. A question tool gets its form instead
 * ([QuestionAnswerFormView]); in the thread it is [QuestionToolCard] that
 * draws a question.
 *
 * What it says of an answer the hub did not take is the web's
 * `permissionReplyFailed`: that the agent is no longer waiting, once the
 * request is gone from the hub's record; the hub's sentence on a refusal it
 * stated; or that the request failed. The answers stay under it, ready again —
 * the card asks once more — until the conversation comes back without the
 * request.
 *
 * Which answers a flavor offers mirrors `PermissionFooter.tsx` and
 * [PermissionActionOptions]:
 *
 * - codex family (incl. cursor and codex-dialect tool names): Yes (`decision:
 *   approved`) / Yes For Session (`approved_for_session`) / Abort
 *   (`decision: abort`);
 * - dsh: Allow / Deny only — its request_permission carries exactly
 *   allow-once/reject-once (one-shot, no durable grants), so the card must
 *   never offer "Allow For Session" / "Allow All Edits" (`isDshSession`);
 * - everyone else: Allow (`{}`) / Allow For Session (claude: `allowTools`)
 *   when the tool allows it and the card offers a session grant
 *   (`offersSessionGrant`: when `tool.permission.options` is non-empty, only
 *   when it carries an `allow_always`-kind option; absent/empty keeps the
 *   flavor fallback) / Allow All Edits (`mode: acceptEdits`) for a claude
 *   edit tool / Deny (`{}`).
 *
 * Questions (AskUserQuestion / request_user_input) have their own form,
 * [QuestionAnswerFormView]; the tool card gives it its chrome.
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
        QuestionAnswerFormView(
            tool = tool,
            requestId = requestId,
            enabled = true,
            submitting = override is PermissionRowOverride.Resolving,
            refusal = (override as? PermissionRowOverride.Failed)?.refusal?.words(fallback = R.string.chat_notice_request_failed),
            onSubmit = { action -> onAction(requestId, action) },
            modifier = modifier,
        )
        return
    }
    val tokens = MaterialTheme.hapiTokens
    Column(
        modifier
            // The tag first: a node's box is what the modifiers before the tag make of it.
            .testTag("permission-card")
            .fillMaxWidth()
            // `rounded-2xl border border-[var(--app-border)] bg-[var(--app-bg)] p-3`.
            .border(1.dp, tokens.border, RoundedCornerShape(16.dp))
            .background(tokens.bg, RoundedCornerShape(16.dp))
            // `p-3`, inside a border that takes a pixel of the layout (Compose's `border()` takes none).
            .padding(13.dp),
    ) {
        // `text-xs font-medium text-[var(--app-hint)]`.
        Text(
            text = stringResource(R.string.tool_waiting_for_approval),
            // Whole line boxes, as a browser keeps them: the answers are measured to the 16px line.
            style = HapiTypography.wholeLines(HapiTypography.caption.copy(fontWeight = FontWeight.Medium)),
            color = MaterialTheme.hapi.hint,
            // A block-level line on the web: as wide as the card's content.
            modifier = Modifier.fillMaxWidth(),
        )
        // What it says of an answer the hub did not take: `mt-2` under that, in a red block.
        when (override) {
            PermissionRowOverride.AlreadyHandled -> PermissionReplyError(stringResource(R.string.tool_request_gone), Modifier.padding(top = 8.dp))
            is PermissionRowOverride.Failed -> PermissionReplyError(override.refusal.words(fallback = R.string.chat_notice_request_failed), Modifier.padding(top = 8.dp))
            else -> Unit
        }
        // The answers, `mt-3 flex flex-col gap-1.5`.
        Column(Modifier.padding(top = 12.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
            PermissionAnswers(tool.name, tool.permission?.options, requestId, flavor, override, onAction)
        }
    }
}

/** `PermissionFooter.isCodexSession` twin (UI button-set selection). */
private fun isCodexUx(flavor: String?, toolName: String): Boolean =
    Flavors.isCodexFamily(flavor) || flavor == "cursor" ||
        toolName.startsWith("Codex") || toolName.startsWith("Gemini") ||
        toolName.startsWith("OpenCode") || toolName.startsWith("Copilot") ||
        toolName.startsWith("Cursor")

private val EDIT_TOOLS = setOf("Edit", "MultiEdit", "Write", "NotebookEdit")

private val HIDE_ALLOW_FOR_SESSION = EDIT_TOOLS +
    setOf("exit_plan_mode", "ExitPlanMode", "CursorCreatePlan")

/**
 * UI projection of the existing flavor/tool/option gates, not a new permission
 * policy (web `PermissionFooter.tsx` / iOS `PermissionActionOptions` twin).
 * Whenever the pending request carries its own option list (`permissionOptions`,
 * forwarded by the ACP bridge), "Allow For Session" only appears when the agent
 * offers an `allow_always`-kind option (e.g. hermes edit-approval and
 * model-confirm cards are allow_once + deny only); absent or empty option lists
 * keep the flavor gate (`!dsh`, since DSH is strictly one-shot). The explicit
 * `!dsh` on the claude-only all-edits button keeps that invariant local instead
 * of relying on the claude gate.
 */
internal data class PermissionActionOptions(
    val denyAction: PermissionAction,
    val canAllowForSession: Boolean,
    val canAllowAllEdits: Boolean,
) {
    companion object {
        fun from(
            flavor: String?,
            toolName: String,
            permissionOptions: List<AgentStatePermissionOption>? = null,
        ): PermissionActionOptions {
            val codex = isCodexUx(flavor, toolName)
            val dsh = flavor == "dsh"
            val offersSessionGrant = if (!permissionOptions.isNullOrEmpty()) {
                permissionOptions.any { it.kind == "allow_always" }
            } else {
                !dsh
            }
            return PermissionActionOptions(
                denyAction = if (codex) PermissionAction.Abort else PermissionAction.Deny,
                canAllowForSession = if (codex) !dsh else offersSessionGrant && toolName !in HIDE_ALLOW_FOR_SESSION,
                canAllowAllEdits = !dsh && flavor == "claude" && toolName in EDIT_TOOLS,
            )
        }
    }
}

/** The answers, in the web's order: the yes, the session grant, the edits grant, the no. */
@Composable
private fun PermissionAnswers(
    toolName: String,
    permissionOptions: List<AgentStatePermissionOption>?,
    requestId: String,
    flavor: String?,
    override: PermissionRowOverride?,
    onAction: (String, PermissionAction) -> Unit,
) {
    val options = PermissionActionOptions.from(flavor, toolName, permissionOptions)
    val decision = options.denyAction == PermissionAction.Abort
    // Web: while any answer is on its wire every button is disabled, and that one shows the spinner.
    val onItsWire = (override as? PermissionRowOverride.Resolving)?.action
    val quiet = onItsWire == null
    if (decision) {
        PermissionRowButton(stringResource(R.string.tool_yes), AnswerTone.Allow, onItsWire == PermissionAction.Allow, quiet) {
            onAction(requestId, PermissionAction.Allow)
        }
        PermissionRowButton(stringResource(R.string.tool_yes_for_session), AnswerTone.Muted, onItsWire == PermissionAction.AllowForSession, quiet) {
            onAction(requestId, PermissionAction.AllowForSession)
        }
    } else {
        PermissionRowButton(stringResource(R.string.tool_allow), AnswerTone.Allow, onItsWire == PermissionAction.Allow, quiet) {
            onAction(requestId, PermissionAction.Allow)
        }
        if (options.canAllowForSession) {
            PermissionRowButton(stringResource(R.string.tool_allow_for_session), AnswerTone.Muted, onItsWire == PermissionAction.AllowForSession, quiet) {
                onAction(requestId, PermissionAction.AllowForSession)
            }
        }
        if (options.canAllowAllEdits) {
            PermissionRowButton(stringResource(R.string.tool_allow_all), AnswerTone.Muted, onItsWire == PermissionAction.AllowAllEdits, quiet) {
                onAction(requestId, PermissionAction.AllowAllEdits)
            }
        }
    }
    PermissionRowButton(
        stringResource(if (decision) R.string.tool_abort_label else R.string.tool_deny),
        AnswerTone.Deny,
        onItsWire == options.denyAction,
        quiet,
    ) {
        onAction(requestId, options.denyAction)
    }
}

private enum class AnswerTone { Allow, Muted, Deny }

/** Web `text-sm font-medium leading-tight tracking-tight` on a button's label: 14px in a 17.5px line. */
private val AnswerLabel = HapiTypography.wholeLines(
    TextStyle(fontSize = 14.sp, lineHeight = 17.5.sp, fontWeight = FontWeight.Medium, letterSpacing = (-0.35).sp),
)

/**
 * One answer (web `PermissionRowButton`): `flex w-full items-center justify-between
 * gap-3 rounded-[20px] bg-[var(--app-tool-card-bg)] px-3 py-2 text-left` — the
 * label at the start, the page's spinner at the end while it is on its wire,
 * and half opaque while it cannot be pressed (`disabled:opacity-50`).
 */
@Composable
private fun PermissionRowButton(label: String, tone: AnswerTone, onItsWire: Boolean, enabled: Boolean, onClick: () -> Unit) {
    val tokens = MaterialTheme.hapiTokens
    val ink = when (tone) {
        AnswerTone.Allow -> tokens.badgeSuccessText
        AnswerTone.Muted -> tokens.toolCardMutedActionFg
        AnswerTone.Deny -> tokens.badgeErrorText
    }
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .alpha(if (enabled) 1f else 0.5f)
            .clip(RoundedCornerShape(20.dp))
            .background(tokens.toolCardBg)
            .clickable(enabled = enabled, role = Role.Button, onClick = onClick)
            .padding(horizontal = 12.dp, vertical = 8.dp)
            .testTag("permission-answer"),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.SpaceBetween,
    ) {
        Text(text = label, style = AnswerLabel, color = ink, modifier = Modifier.weight(1f))
        if (onItsWire) PageSpinner(ink, Modifier.size(16.dp))
    }
}

/** Web `components/Spinner.tsx` at `sm` — 16px, a ring at a quarter's opacity and an arc at three quarters — turning once a second (`animate-spin`); a question's Submit pill shows it too. */
@Composable
internal fun PageSpinner(tint: Color, modifier: Modifier = Modifier) {
    // P6f: one turn a second, and no transition at all when the device asks
    // for reduced motion (the ring then simply stands still).
    val turn = rememberSpinnerTurns(label = "page-spinner")
    Icon(imageVector = HapiIcons.Spinner, contentDescription = null, tint = tint, modifier = modifier.rotate(turn))
}

/**
 * What the permission card says in red (web: `mt-2 rounded-xl border
 * border-[var(--app-badge-error-border)] bg-[var(--app-badge-error-bg)] px-3
 * py-2 text-xs text-[var(--app-badge-error-text)]`) — of an answer the hub
 * did not take, or of a refusal's reason. A CSS border takes a pixel of the
 * layout and Compose's `border()` none: the padding inside it is 1dp wider
 * here, so the words start where the web's do.
 */
@Composable
internal fun PermissionReplyError(text: String, modifier: Modifier = Modifier) {
    val tokens = MaterialTheme.hapiTokens
    Box(
        modifier
            .testTag("permission-reply-error")
            .fillMaxWidth()
            .border(1.dp, tokens.badgeErrorBorder, RoundedCornerShape(12.dp))
            .background(tokens.badgeErrorBg, RoundedCornerShape(12.dp))
            .padding(horizontal = 13.dp, vertical = 9.dp),
    ) {
        Text(text, style = HapiTypography.wholeLines(HapiTypography.caption), color = tokens.badgeErrorText)
    }
}

// -------------------------------------------------------------- previews --

@Preview(showBackground = true)
@Composable
private fun PermissionCardPreview() {
    HapiTheme {
        Surface(color = MaterialTheme.hapiTokens.toolCardBg) {
            Column(
                modifier = Modifier.padding(12.dp),
                verticalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                PendingPermissionFooter(
                    tool = previewToolCall("p1", "Bash", input = mapOf("command" to "rm -rf build")).tool,
                    requestId = "p1",
                    flavor = "claude",
                    override = null,
                    onAction = { _, _ -> },
                )
                PendingPermissionFooter(
                    tool = previewToolCall("p2", "Edit", input = mapOf("file_path" to "/a/b.kt")).tool,
                    requestId = "p2",
                    flavor = "claude",
                    override = PermissionRowOverride.Resolving(PermissionAction.AllowAllEdits),
                    onAction = { _, _ -> },
                )
                PendingPermissionFooter(
                    tool = previewToolCall("p3", "CodexBash", input = mapOf("command" to "ls")).tool,
                    requestId = "p3",
                    flavor = "codex",
                    override = PermissionRowOverride.Failed(DialogRefusal.Said("That tool may not be approved here")),
                    onAction = { _, _ -> },
                )
                PendingPermissionFooter(
                    tool = previewToolCall("p5", "edit", input = mapOf("file_path" to "/a/b.ts")).tool,
                    requestId = "p5",
                    flavor = "dsh",
                    override = null,
                    onAction = { _, _ -> },
                )
                PendingPermissionFooter(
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
