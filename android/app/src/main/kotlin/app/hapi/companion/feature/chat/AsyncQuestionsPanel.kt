package app.hapi.companion.feature.chat

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.relocation.BringIntoViewRequester
import androidx.compose.foundation.relocation.bringIntoViewRequester
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.MaterialTheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.snapshotFlow
import androidx.compose.runtime.saveable.listSaver
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.clipToBounds
import androidx.compose.ui.layout.onGloballyPositioned
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.platform.LocalWindowInfo
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import app.hapi.companion.R
import app.hapi.companion.feature.chat.blocks.QuestionAnswerFormView
import app.hapi.companion.feature.chat.permissions.parseRequestUserInputQuestions
import app.hapi.companion.feature.sessions.words
import app.hapi.companion.ui.components.Text
import app.hapi.companion.ui.theme.HapiTypography
import app.hapi.companion.ui.theme.hapi
import app.hapi.companion.ui.theme.hapiTokens
import app.hapi.protocol.chat.ChatToolCall
import app.hapi.protocol.chat.ToolPermission
import app.hapi.protocol.chat.isAsyncRequestUserInput
import app.hapi.protocol.wire.AgentStateRequest
import kotlinx.coroutines.flow.first

/**
 * One of the panel's questions: the request's key in `agentState.requests`,
 * and the request. (Public for [ChatHeaderUi], which carries the list.)
 */
data class AsyncQuestion(val id: String, val request: AgentStateRequest)

/**
 * The questions the panel lists (web `AsyncQuestionsPanel`): the live
 * `request_user_input` requests the agent does not wait on
 * ([isAsyncRequestUserInput]), oldest first and ties by id — as read from
 * `agentState.requests`, not from the paged transcript, so a question the
 * transcript has trimmed away stays answerable.
 */
internal fun asyncQuestions(requests: Map<String, AgentStateRequest>?): List<AsyncQuestion> =
    requests.orEmpty().entries
        .filter { (_, request) -> isAsyncRequestUserInput(request.tool, request.arguments) }
        .sortedWith(compareBy({ it.value.createdAt ?: 0L }, { it.key }))
        .map { (id, request) -> AsyncQuestion(id, request) }

/**
 * Web's `tool` for a listed request: what a pending question's card would
 * hold, were it in the transcript. Its permission id is the request's key —
 * a reply goes to the hub under that key, never under a tool call's id.
 */
internal fun asyncQuestionTool(question: AsyncQuestion): ChatToolCall = ChatToolCall(
    id = question.id,
    name = question.request.tool,
    input = question.request.arguments,
    state = "pending",
    createdAt = question.request.createdAt ?: 0L,
    description = null,
    permission = ToolPermission(
        id = question.id,
        status = "pending",
        options = question.request.options,
        createdAt = question.request.createdAt,
        presence = if (question.request.options != null) ToolPermission.PENDING_KEYS + "options" else ToolPermission.PENDING_KEYS,
    ),
)

/** The row's own words (web the `summary`): the questions asked, one line; the word for a question when there is none to read. */
@Composable
internal fun asyncQuestionSummary(question: AsyncQuestion): String {
    val fallback = stringResource(R.string.tool_question)
    val words = remember(question.id, question.request.arguments) {
        parseRequestUserInputQuestions(question.request.arguments).map { it.question }.filter { it.isNotEmpty() }.joinToString(" · ")
    }
    return words.ifEmpty { fallback }
}

/**
 * The panel over the composer for questions the agent asked without waiting
 * for them (web `components/AssistantChat/AsyncQuestionsPanel.tsx`): a box
 * with hairline border and 12 corners, 8 over the composer; its one line, 12
 * in and 8 under, is a button — a `▸` that turns over once open, "Awaiting
 * your reply" at 14/20 medium, and a round count of what is listed; open, a
 * part no taller than 35 hundredths of the window that scrolls: the hint at
 * 12/16, and 8 under it each question as its own box (8 corners, hairline
 * border, 8 inside) whose first line is the question(s) beside a disclosure
 * mark, and, once that line is touched, the answer form the question cards
 * use 12 under it.
 *
 * Folded, the panel is only its line — but what it holds stays composed, as
 * on the web (`hidden`), so folding it never discards an answer half made;
 * so does a question's form when its own line is touched shut.
 *
 * [enabled] is false for a session that is not active (web `disabled`):
 * the forms show but take no answer. [overrides] is what became of answers
 * sent — a form whose answer is on its wire shows that, and one the hub did
 * not take says so — and [onAction] sends an answer under the request's key.
 */
@Composable
internal fun AsyncQuestionsPanel(
    questions: List<AsyncQuestion>,
    enabled: Boolean,
    overrides: Map<String, PermissionRowOverride>,
    onAction: (requestId: String, action: PermissionAction) -> Unit,
    modifier: Modifier = Modifier,
    targetRequestId: String? = null,
    targetVersion: Int = 0,
    onTargetConsumed: () -> Unit = {},
) {
    // Said before the early return: a panel whose questions all went and new ones came back keeps its fold.
    var expanded by rememberSaveable { mutableStateOf(false) }
    var openIds by rememberSaveable(stateSaver = listSaver<List<String>, String>(save = { it }, restore = { it })) {
        mutableStateOf(emptyList())
    }
    val targetAvailable = targetRequestId != null && questions.any { it.id == targetRequestId }
    val targetRequester = remember { BringIntoViewRequester() }
    var consumedTarget by remember { mutableStateOf<Pair<String, Int>?>(null) }
    var targetPlaced by remember(targetRequestId, targetVersion) { mutableStateOf(false) }
    LaunchedEffect(targetRequestId, targetVersion, targetAvailable) {
        val id = targetRequestId ?: return@LaunchedEffect
        val target = id to targetVersion
        if (!targetAvailable || consumedTarget == target) return@LaunchedEffect
        expanded = true
        if (id !in openIds) openIds = openIds + id
        // The panel is height-capped: an open form below the fold still needs
        // its header brought into view. Never focus a field or submit an answer.
        snapshotFlow { targetPlaced }.first { it }
        targetRequester.bringIntoView()
        consumedTarget = target
        onTargetConsumed()
    }
    if (questions.isEmpty()) return

    // A field of a form that just went out of sight must not keep the keyboard up: the web's `hidden` takes the focus off it.
    val focusManager = LocalFocusManager.current
    LaunchedEffect(expanded) { if (!expanded) focusManager.clearFocus() }
    val tokens = MaterialTheme.hapiTokens
    val line = HapiTypography.wholeLines(MaterialTheme.typography.bodyMedium)
    // `rounded-xl`: the border takes a pixel of the box, as a CSS border does.
    val shape = RoundedCornerShape(12.dp)
    Column(
        modifier = modifier
            .fillMaxWidth()
            // The tag past the margin: the node is the box, not the 8 under it.
            .padding(bottom = 8.dp)
            .testTag("async-questions")
            .clip(shape)
            .background(tokens.bg)
            .border(1.dp, tokens.border, shape)
            .padding(1.dp),
    ) {
        // web: `flex w-full items-center gap-2 rounded-xl px-3 py-2 text-left text-sm`.
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .clip(RoundedCornerShape(12.dp))
                .clickable(role = Role.Button) { expanded = !expanded }
                .testTag("async-questions-header")
                .padding(horizontal = 12.dp, vertical = 8.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            // The web's mark is 6.5 wide (its own advance there); this font draws the glyph narrower, so the box is
            // made the web's and the title keeps its place, 8 past it.
            Box(modifier = Modifier.width(6.5.dp).testTag("async-questions-chevron"), contentAlignment = Alignment.CenterStart) {
                Text(text = if (expanded) "▾" else "▸", style = line, color = tokens.fg)
            }
            Text(
                text = stringResource(R.string.chat_async_questions_title),
                style = line.copy(fontWeight = FontWeight.Medium),
                color = tokens.fg,
                modifier = Modifier
                    .weight(1f)
                    .testTag("async-questions-title"),
            )
            // web: `rounded-full bg-[var(--app-subtle-bg)] px-2 text-xs tabular-nums`.
            Text(
                text = questions.size.toString(),
                style = HapiTypography.wholeLines(MaterialTheme.typography.bodySmall).copy(fontFeatureSettings = "tnum"),
                color = tokens.fg,
                modifier = Modifier
                    .clip(CircleShape)
                    .background(tokens.subtleBg)
                    .testTag("async-questions-count")
                    .padding(horizontal = 8.dp),
            )
        }
        // web: `hidden={!expanded} max-h-[35dvh] overflow-y-auto overscroll-contain px-3 pb-3` — the cap is of the whole window.
        val window = with(LocalDensity.current) { LocalWindowInfo.current.containerSize.height.toDp() }
        Box(
            modifier = Modifier
                .fillMaxWidth()
                .then(if (expanded) Modifier.heightIn(max = window * 35f / 100f) else Modifier.foldedAway()),
        ) {
            Column(
                modifier = Modifier
                    .verticalScroll(rememberScrollState())
                    .padding(start = 12.dp, end = 12.dp, bottom = 12.dp)
                    .testTag("async-questions-body"),
            ) {
                Text(
                    text = stringResource(R.string.chat_async_questions_hint),
                    style = HapiTypography.wholeLines(MaterialTheme.typography.bodySmall),
                    color = MaterialTheme.hapi.hint,
                    modifier = Modifier.testTag("async-questions-hint"),
                )
                for (question in questions) {
                    key(question.id) {
                        AsyncQuestionItem(
                            question = question,
                            open = question.id in openIds,
                            enabled = enabled,
                            override = overrides[question.id],
                            onToggle = { openIds = if (question.id in openIds) openIds - question.id else openIds + question.id },
                            onAction = onAction,
                            modifier = Modifier.padding(top = 8.dp),
                            summaryModifier = if (expanded && question.id == targetRequestId && question.id in openIds) {
                                Modifier.bringIntoViewRequester(targetRequester).onGloballyPositioned { targetPlaced = true }
                            } else {
                                Modifier
                            },
                        )
                    }
                }
            }
        }
    }
}

/**
 * Web `hidden`: measured at no height, drawn not at all, and saying nothing
 * to accessibility services — while what it holds stays composed (Compose
 * keeps the state of what it still composes; React keeps a closed `details`'
 * form mounted the same way).
 */
private fun Modifier.foldedAway(): Modifier = heightIn(max = 0.dp).clipToBounds().clearAndSetSemantics { }

/** The disclosure mark of a `summary` (the browser's own, `inside`): as wide as its line's start is pushed in — 14.8 on the web. */
private val MarkerWidth = 14.8.dp

/** One listed question (web a `details` of the panel). */
@Composable
private fun AsyncQuestionItem(
    question: AsyncQuestion,
    open: Boolean,
    enabled: Boolean,
    override: PermissionRowOverride?,
    onToggle: () -> Unit,
    onAction: (requestId: String, action: PermissionAction) -> Unit,
    modifier: Modifier = Modifier,
    summaryModifier: Modifier = Modifier,
) {
    val tool = remember(question.id, question.request) { asyncQuestionTool(question) }
    val summary = asyncQuestionSummary(question)
    // The same for a question shut while one of its fields held the focus.
    val focusManager = LocalFocusManager.current
    LaunchedEffect(open) { if (!open) focusManager.clearFocus() }
    val tokens = MaterialTheme.hapiTokens
    val line = HapiTypography.wholeLines(MaterialTheme.typography.bodyMedium)
    // web: `mt-2 rounded-lg border p-2` — the margin is the caller's; the border takes a pixel of the box.
    val shape = RoundedCornerShape(8.dp)
    Column(
        modifier = modifier
            .fillMaxWidth()
            // The tag past the margin: the box, not the 8 over it.
            .testTag("async-question-${question.id}")
            .clip(shape)
            .border(1.dp, tokens.border, shape)
            .padding(1.dp),
    ) {
        Row(
            modifier = summaryModifier
                .fillMaxWidth()
                .clickable(role = Role.Button, onClick = onToggle)
                .testTag("async-question-${question.id}-summary")
                // `p-2` on the sides and over the line; under it the 8 belong to the line only while
                // the form is shut — open, the form brings its own 12 and 8 (web `mt-3` in a `p-2` box).
                .padding(start = 8.dp, end = 8.dp, top = 8.dp, bottom = if (open) 0.dp else 8.dp),
            // The browser's mark sits on the first line of a question that wraps.
            verticalAlignment = Alignment.Top,
        ) {
            Box(modifier = Modifier.width(MarkerWidth), contentAlignment = Alignment.CenterStart) {
                Text(
                    text = if (open) "▼" else "▸",
                    style = line,
                    color = tokens.fg,
                    modifier = Modifier.testTag("async-question-${question.id}-marker"),
                )
            }
            Text(
                text = summary,
                style = line.copy(fontWeight = FontWeight.Medium),
                color = tokens.fg,
                modifier = Modifier
                    .weight(1f)
                    .testTag("async-question-${question.id}-text"),
            )
        }
        // A closed `details` shows nothing of its form, and keeps it: the same `hidden`.
        // `RequestUserInputFooter`'s own `mt-3`, and the rest of `p-2` (8 at either side and under the form — the
        // line above has its own) are the form's: shut, the box that hides it is no tall at all.
        Box(modifier = Modifier.fillMaxWidth().then(if (open) Modifier else Modifier.foldedAway())) {
            QuestionAnswerFormView(
                tool = tool,
                requestId = question.id,
                enabled = enabled,
                submitting = override is PermissionRowOverride.Resolving,
                refusal = (override as? PermissionRowOverride.Failed)?.refusal?.words(fallback = R.string.chat_notice_request_failed),
                onSubmit = { action -> onAction(question.id, action) },
                modifier = Modifier.padding(start = 8.dp, end = 8.dp, top = 12.dp, bottom = 8.dp),
            )
        }
    }
}
