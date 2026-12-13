package app.hapi.companion.feature.chat.blocks

import android.content.Context
import android.content.Intent
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.IntrinsicSize
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.LocalContentColor
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Shape
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.tooling.preview.Preview
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.core.net.toUri
import app.hapi.companion.R
import app.hapi.companion.feature.chat.LocalChatInspection
import app.hapi.companion.feature.chat.LocalChatInteractions
import app.hapi.companion.feature.chat.PermissionAction
import app.hapi.companion.feature.chat.PermissionRowOverride
import app.hapi.companion.feature.sessions.words
import app.hapi.companion.ui.components.HapiIcons
import app.hapi.companion.ui.components.Text
import app.hapi.companion.ui.markdown.Markdown
import app.hapi.companion.ui.theme.HapiPalette
import app.hapi.companion.ui.theme.HapiTheme
import app.hapi.companion.ui.theme.HapiTypography
import app.hapi.companion.ui.theme.LocalHapiTypeStyles
import app.hapi.companion.ui.theme.hapi
import app.hapi.companion.ui.theme.hapiTokens
import app.hapi.protocol.chat.ChatToolCall
import app.hapi.protocol.chat.ToolCallBlock
import app.hapi.protocol.chat.ToolPermission
import app.hapi.protocol.chat.isRequestUserInputToolName
import app.hapi.protocol.wire.HapiJson

/**
 * Questions are conversations, not permission approvals (iOS
 * `QuestionToolCard` twin). A question waiting for the operator's answer is
 * the web's card (web `ToolCard.tsx` over `AskUserQuestionFooter.tsx` /
 * `RequestUserInputFooter.tsx`): the tool card's own header — the question's
 * header for a title, "Question", or "3 Questions"; while it waits, no detail
 * line — and under it, 12 inside the card, the answer area: a card of the
 * page's background that says what it waits for, names itself and its step,
 * shows the question and the choices, and closes with a line of pills: back,
 * skip, next, submit. Settled questions collapse to a summary that opens the
 * read-only inspector.
 */
@Composable
internal fun QuestionToolCard(block: ToolCallBlock, modifier: Modifier = Modifier) {
    val tool = block.tool
    val interactions = LocalChatInteractions.current
    val inspection = LocalChatInspection.current
    val details = remember(tool) { questionToolDetails(tool) }
    val permission = tool.permission
    val override = permission?.let { interactions?.permissionOverrides?.get(it.id) }
    val state = QuestionCardState.of(tool, details, override)
    val requestInput = isRequestUserInputToolName(toolPresentationName(tool.name))
    ToolCardSurface(modifier) {
        if ((state == QuestionCardState.Answering || state == QuestionCardState.Submitting) && permission != null) {
            Column {
                ToolSummaryLayout(
                    icon = HapiIcons.ToolQuestion,
                    title = waitingTitle(details, requestInput),
                    // Web: while the question waits, the answer area shows it; the header does not repeat it.
                    subtitle = null,
                    onClick = { inspection?.openTool(block.id) },
                ) {
                    ToolTiming(tool)
                    ToolStatusIndicator(tool.state)
                }
                // Web `CardContent` (`px-3 pb-3 pt-1`); `RequestUserInputFooter` has a `mt-3` of its own.
                Box(Modifier.padding(start = 12.dp, end = 12.dp, bottom = 12.dp, top = if (requestInput) 16.dp else 4.dp)) {
                    QuestionAnswerFormView(
                        tool = tool,
                        requestId = permission.id,
                        enabled = interactions != null,
                        submitting = state == QuestionCardState.Submitting,
                        refusal = (override as? PermissionRowOverride.Failed)?.refusal?.words(fallback = R.string.chat_notice_request_failed),
                        onSubmit = { action -> interactions?.resolvePermission?.invoke(permission.id, action) },
                    )
                }
            }
        } else {
            QuestionSummary(tool, details, state, onClick = { inspection?.openTool(block.id) })
        }
    }
}

/**
 * The title of a waiting question's card (web `questionToolPresentation`, and
 * the `request_user_input` entry of `knownTools.tsx`): "3 Questions" for
 * several; for `request_user_input` "Question" while it waits; else the first
 * question's own header, or "Question". The web writes these in English.
 */
@Composable
private fun waitingTitle(details: QuestionToolDetails, requestInput: Boolean): String = when {
    details.questions.size > 1 -> stringResource(R.string.tool_questions, details.questions.size)
    requestInput -> stringResource(R.string.tool_question)
    else -> details.questions.firstOrNull()?.header?.trim()?.takeIf { it.isNotEmpty() }
        ?: stringResource(R.string.tool_question)
}

/**
 * A settled question (and one being answered on another screen): the web's
 * tool card header — the question's own header for a title (`questionToolPresentation`),
 * the question itself under it once the card is closed — over the answers.
 */
@Composable
private fun QuestionSummary(tool: ChatToolCall, details: QuestionToolDetails, state: QuestionCardState, onClick: () -> Unit) {
    val otherLabel = stringResource(R.string.chat_perm_none_of_the_above)
    val emptyLabel = stringResource(R.string.chat_empty_snippet)
    // While the answer form is open the card body shows the question text, so
    // the header does not repeat it (web `questionToolPresentation`, whose
    // "pending" is a permission awaiting a decision). A question whose turn is
    // still pending with no form to fill in reads its text under the header.
    val awaiting = state == QuestionCardState.Answering || state == QuestionCardState.Submitting
    val first = details.questions.firstOrNull()
    val count = details.questions.size
    val question = first?.question?.trim().orEmpty()
    val header = first?.header?.trim().orEmpty()
    // Codex's `request_user_input` names a settled card by its question when
    // the request carries no header (web: "otherwise always read 'Question'
    // and hide the question text").
    val requestInput = isRequestUserInputToolName(toolPresentationName(tool.name))
    val title = when {
        count > 1 -> stringResource(R.string.tool_questions, count)
        awaiting && requestInput -> stringResource(R.string.tool_question)
        header.isNotEmpty() -> header
        requestInput && question.isNotEmpty() -> question.take(120)
        else -> stringResource(R.string.tool_question)
    }
    // web `ToolCard.tsx`: `presentation.subtitle ?? tool.description`.
    val subtitle = when {
        awaiting -> null
        count > 1 && question.isNotEmpty() -> stringResource(R.string.tool_questions_more, question.take(100), count - 1)
        question.isNotEmpty() -> question.take(120)
        else -> null
    } ?: tool.description?.trim()?.takeIf { it.isNotEmpty() }

    Column(Modifier.fillMaxWidth()) {
        ToolSummaryLayout(
            icon = HapiIcons.ToolQuestion,
            title = title,
            subtitle = subtitle,
            onClick = onClick,
        ) {
            ToolTiming(tool)
            ToolStatusIndicator(tool.state)
        }
        // The answers; a question's own line only when there are several. A
        // question nothing has answered yet (the web's closed pending card)
        // leaves the box out altogether rather than reserving room under it.
        val hasAnswers = details.questions.any { question ->
            (count > 1 && !(question.header ?: question.question).isNullOrEmpty()) ||
                questionAnswerSummary(question, otherLabel, emptyLabel) != null ||
                question.skipped
        }
        if (hasAnswers) {
            Column(
                Modifier.fillMaxWidth().padding(start = 16.dp, end = 16.dp, bottom = 12.dp),
                verticalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                // Web `AskUserQuestionView`: a skipped DSH native question says so.
                val skipLabel = stringResource(R.string.tool_skip)
                details.questions.forEach { q ->
                    Column(verticalArrangement = Arrangement.spacedBy(2.dp)) {
                        if (count > 1) {
                            (q.header ?: q.question).takeIf { it.isNotEmpty() }?.let {
                                Text(it, style = HapiTypography.caption, color = MaterialTheme.hapi.hint, maxLines = 1, overflow = TextOverflow.Ellipsis)
                            }
                        }
                        (questionAnswerSummary(q, otherLabel, emptyLabel) ?: if (q.skipped) skipLabel else null)?.let { answer ->
                            Text(
                                answer, style = MaterialTheme.typography.bodyMedium,
                                maxLines = if (count == 1) 2 else 1, overflow = TextOverflow.Ellipsis,
                            )
                        }
                    }
                }
            }
        }
    }
}

/**
 * One question per page (web `AskUserQuestionFooter` for `AskUserQuestion`,
 * `RequestUserInputFooter` for `request_user_input`): a card of the page's
 * background — "Waiting for your reply", the badge "Question" and the step,
 * what is said of an answer the hub did not take, the question, the choices as
 * pills with a circle or a box, and under a rule the pills that go back, skip,
 * go on and submit. What each kind shows is the web's: an `AskUserQuestion`
 * quotes its question and may offer "Other"; a `request_user_input` sets its
 * question plainly, may offer "None of the above" and a note, and offers
 * "Dismiss" only when it is not blocking. [refusal] is what the hub said of an
 * answer it did not take (web `permissionReplyFailed`); a step that is not
 * answered yet is said there too when Next or Submit is touched (web
 * `tool.selectOption`), and Submit goes to the first such step.
 */
@Composable
internal fun QuestionAnswerFormView(
    tool: ChatToolCall,
    requestId: String,
    enabled: Boolean,
    submitting: Boolean,
    onSubmit: (PermissionAction) -> Unit,
    modifier: Modifier = Modifier,
    refusal: String? = null,
) {
    val form = remember(tool.name, tool.input) { QuestionAnswerForm(tool) }
    var draft by rememberSaveable(requestId, stateSaver = QuestionAnswerDraft.Saver) { mutableStateOf(QuestionAnswerDraft()) }
    var error by remember(requestId) { mutableStateOf<String?>(null) }
    val focusManager = LocalFocusManager.current
    val textFocus = remember(requestId) { FocusRequester() }
    var focusRequests by remember(requestId) { mutableIntStateOf(0) }
    val context = LocalContext.current
    val tokens = MaterialTheme.hapiTokens
    val interactive = enabled && !submitting
    val index = draft.currentPage(form)
    val steps = maxOf(1, form.fields.size)
    val requestInput = form.requestUserInput

    LaunchedEffect(focusRequests) { if (focusRequests > 0) runCatching { textFocus.requestFocus() } }
    LaunchedEffect(draft.page) { focusManager.clearFocus() }
    LaunchedEffect(submitting) { if (submitting) focusManager.clearFocus() }

    val selectOption = stringResource(R.string.tool_select_option)
    val popupBlocked = stringResource(R.string.tool_request_user_input_popup_blocked)
    fun submit() {
        // Web: the first step without an answer is said, and shown.
        val unanswered = form.fields.indices.firstOrNull { !draft.isAnswered(it, form) }
        if (unanswered != null) {
            error = selectOption
            if (unanswered != index) draft = draft.copy(page = unanswered)
            return
        }
        val action = draft.submission(form) ?: return
        form.url?.let { url ->
            if (!form.isUrlConfirmed(draft)) {
                error = selectOption
                return
            }
            if (!openSignInUrl(context, url)) {
                error = popupBlocked
                return
            }
        }
        onSubmit(action)
    }

    // `rounded-2xl border border-[var(--app-border)] bg-[var(--app-bg)] p-3`; `rounded-lg` for request_user_input.
    val shape = RoundedCornerShape(if (requestInput) 8.dp else 16.dp)
    Column(
        modifier
            .testTag("question-form-card")
            .fillMaxWidth()
            .border(1.dp, tokens.border, shape)
            .background(tokens.bg, shape)
            // `p-3`, inside a border that takes a pixel of the layout.
            .padding(13.dp),
    ) {
        // `mb-2 text-xs text-[var(--app-hint)]`.
        Text(
            text = stringResource(R.string.tool_waiting_for_reply),
            style = HapiTypography.wholeLines(HapiTypography.caption),
            color = MaterialTheme.hapi.hint,
            modifier = Modifier.padding(bottom = 8.dp).testTag("question-waiting"),
        )
        // `flex items-center gap-2`: the badge, and the step — a pill for AskUserQuestion, plain type for request_user_input.
        val a11y = stringResource(R.string.chat_question_progress_a11y, index + 1, steps)
        Row(
            Modifier.testTag("question-badges"),
            verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            QuestionBadge(stringResource(R.string.tool_question_badge))
            // The step reads as a sentence to accessibility services, and tests find it by its name:
            // the box carries the name, what it holds says only the sentence.
            Box(
                Modifier
                    .padding(horizontal = if (requestInput) 4.dp else 0.dp)
                    .testTag("question-progress"),
            ) {
                val said = Modifier.clearAndSetSemantics { contentDescription = a11y }
                if (requestInput) {
                    Text(
                        text = "[${index + 1}/$steps]",
                        style = HapiTypography.wholeLines(HapiTypography.code.copy(fontSize = 12.sp, lineHeight = 16.sp)),
                        color = MaterialTheme.hapi.hint,
                        modifier = said,
                    )
                } else {
                    QuestionBadge("[${index + 1}/$steps]", mono = true, modifier = said)
                }
            }
        }
        (error ?: refusal)?.let {
            // `mt-2 text-xs text-red-600`.
            Text(
                text = it,
                style = HapiTypography.wholeLines(HapiTypography.caption),
                color = HapiPalette.red600,
                modifier = Modifier.padding(top = 8.dp).testTag("question-error"),
            )
        }

        val field = form.fields.getOrNull(index)
        if (field == null) {
            Text(
                stringResource(R.string.chat_question_unavailable),
                style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.hapi.hint,
                modifier = Modifier.padding(top = 12.dp),
            )
            return@Column
        }
        // Web: a note or a typed answer is open once asked for, or once it says something.
        val otherChosen = draft.showsText(index, form)
        val showHeader = !requestInput && form.fields.size > 1 && !field.header.isNullOrEmpty()
        Column(Modifier.fillMaxWidth().padding(top = 12.dp)) {
            if (showHeader) QuestionBadge(field.header.orEmpty())
            if (field.question.isNotEmpty()) {
                if (requestInput) {
                    Box(Modifier.semantics { heading() }.testTag("question-prompt-$index")) { QuestionMarkdown(field.question) }
                } else {
                    // Web: `mt-2` whenever the question has a header — shown as a badge or not.
                    QuestionQuote(
                        field.question,
                        Modifier.padding(top = if (field.header.isNullOrEmpty()) 0.dp else 8.dp).testTag("question-prompt-$index"),
                    )
                }
            }
            if (field.options.isEmpty()) {
                // A question with no choices is answered in type (`mt-3 … rounded-md bg-[var(--app-bg)]`).
                QuestionTextArea(
                    value = draft.text(index, form),
                    onValueChange = { error = null; draft = draft.withText(it, index, form) },
                    placeholder = field.placeholder ?: stringResource(R.string.tool_request_user_input_text_placeholder),
                    enabled = interactive,
                    minHeight = 88.dp,
                    radius = 6.dp,
                    background = tokens.bg,
                    // Web: the field is an inline block on a line box, and the line's 6px under it stay.
                    modifier = Modifier.padding(top = 12.dp, bottom = 6.dp),
                    fieldModifier = Modifier.focusRequester(textFocus).testTag("question-$index-text"),
                    boxTag = "question-$index-text-box",
                )
            } else {
                // `mt-3 flex flex-col gap-1.5` for AskUserQuestion, `mt-3 flex flex-col gap-1` for request_user_input.
                Column(
                    Modifier.fillMaxWidth().padding(top = 12.dp),
                    verticalArrangement = Arrangement.spacedBy(if (requestInput) 4.dp else 6.dp),
                ) {
                    val otherLabel = stringResource(R.string.tool_request_user_input_other_label)
                    val otherDescription = stringResource(R.string.tool_request_user_input_other_description)
                    field.options.forEachIndexed { optionIndex, option ->
                        val other = field.isOtherOption(optionIndex)
                        QuestionOptionRow(
                            checked = optionIndex in draft.selected(index),
                            multiple = field.multiple,
                            enabled = interactive,
                            title = if (other) otherLabel else option.label,
                            description = if (other) otherDescription else option.description,
                            markdown = requestInput,
                            onClick = {
                                error = null
                                draft = draft.select(optionIndex, index, form)
                                // Web: choosing "None of the above" opens the note and puts the caret in it.
                                if (other) focusRequests++
                            },
                            modifier = Modifier.testTag("question-$index-choice-$optionIndex"),
                        )
                    }
                    if (field.allowsCustomAnswer) {
                        QuestionOptionRow(
                            checked = otherChosen,
                            multiple = field.multiple,
                            enabled = interactive,
                            title = stringResource(R.string.tool_other),
                            description = stringResource(R.string.tool_other_description),
                            markdown = false,
                            onClick = {
                                error = null
                                draft = draft.toggleOther(index, form)
                            },
                            modifier = Modifier.testTag("question-$index-other"),
                        )
                        // `mt-2 min-h-[88px] rounded-xl bg-[var(--app-tool-card-bg)]`.
                        if (otherChosen) {
                            QuestionTextArea(
                                value = draft.text(index, form),
                                onValueChange = { error = null; draft = draft.withText(it, index, form) },
                                placeholder = stringResource(R.string.tool_ask_user_question_other_placeholder),
                                enabled = interactive,
                                minHeight = 88.dp,
                                radius = 12.dp,
                                background = tokens.toolCardBg,
                                modifier = Modifier.padding(top = 8.dp),
                                fieldModifier = Modifier.focusRequester(textFocus).testTag("question-$index-text"),
                                boxTag = "question-$index-text-box",
                            )
                        }
                    }
                }
                // The note of a request_user_input with choices (`mt-3`; a label, `mb-1`, over `min-h-[60px]`).
                if (requestInput && otherChosen) {
                    Column(Modifier.fillMaxWidth().padding(top = 12.dp)) {
                        Text(
                            text = stringResource(R.string.tool_request_user_input_note_label),
                            style = HapiTypography.wholeLines(HapiTypography.caption),
                            color = MaterialTheme.hapi.hint,
                            modifier = Modifier.padding(bottom = 4.dp).testTag("question-note-label"),
                        )
                        QuestionTextArea(
                            value = draft.text(index, form),
                            onValueChange = { error = null; draft = draft.withText(it, index, form) },
                            placeholder = stringResource(R.string.tool_request_user_input_note_placeholder),
                            enabled = interactive,
                            minHeight = 60.dp,
                            radius = 6.dp,
                            background = tokens.bg,
                            modifier = Modifier.padding(bottom = 6.dp),
                            fieldModifier = Modifier.focusRequester(textFocus).testTag("question-$index-text"),
                            boxTag = "question-$index-text-box",
                        )
                    }
                }
            }
        }

        // `mt-3 flex flex-wrap items-center justify-between gap-2 border-t pt-3`.
        HorizontalDivider(color = tokens.border, modifier = Modifier.padding(top = 12.dp).testTag("question-rule"))
        FlowRow(
            modifier = Modifier.fillMaxWidth().padding(top = 12.dp),
            horizontalArrangement = Arrangement.spacedBy(8.dp),
            verticalArrangement = Arrangement.spacedBy(8.dp),
            itemVerticalAlignment = Alignment.CenterVertically,
        ) {
            // Web `showAddNote`: choices made, and no note open.
            if (requestInput && field.options.isNotEmpty() && draft.selected(index).isNotEmpty() && !otherChosen) {
                QuestionPillButton(
                    text = stringResource(R.string.tool_request_user_input_add_note),
                    enabled = interactive,
                    quiet = true,
                    onClick = {
                        error = null
                        draft = draft.toggleText(index, form)
                        focusRequests++
                    },
                    modifier = Modifier.testTag("question-add-note"),
                )
            }
            // A request_user_input that is not blocking may be taken away without an answer.
            if (form.dismissible) {
                QuestionPillButton(
                    text = stringResource(R.string.button_dismiss),
                    enabled = interactive,
                    onClick = { onSubmit(PermissionAction.Deny) },
                    modifier = Modifier.testTag("question-dismiss"),
                )
            }
            if (form.fields.size > 1) {
                QuestionPillButton(
                    text = stringResource(R.string.tool_prev),
                    enabled = interactive && index > 0,
                    onClick = {
                        error = null
                        draft = draft.previous(form)
                    },
                    modifier = Modifier.testTag("question-previous"),
                )
            }
            Spacer(Modifier.weight(1f))
            // Web: an AskUserQuestion may always be skipped — the skip is the
            // answer "no"; a DSH native question skips just this step and
            // keeps the rest of the batch answerable (web `skip`).
            if (!requestInput) {
                QuestionPillButton(
                    text = stringResource(R.string.tool_skip),
                    enabled = interactive,
                    onClick = {
                        error = null
                        if (form.dshNative) {
                            // Skipped advances to the next step; on the last it
                            // submits the batch with this step's entry empty
                            // (web `submit(skipCurrent)`).
                            val skipped = draft.skipCurrent(form)
                            val stillHere = skipped.currentPage(form) == index
                            draft = skipped
                            if (stillHere) submit()
                        } else {
                            onSubmit(PermissionAction.Deny)
                        }
                    },
                    modifier = Modifier.testTag("question-skip"),
                )
            }
            if (form.fields.size > 1 && index < form.fields.lastIndex) {
                QuestionPillButton(
                    text = stringResource(R.string.tool_next),
                    enabled = interactive,
                    onClick = {
                        if (!draft.isAnswered(index, form)) error = selectOption else {
                            error = null
                            draft = draft.next(form)
                        }
                    },
                    modifier = Modifier.testTag("question-next"),
                )
            } else {
                QuestionPillButton(
                    text = stringResource(if (submitting) R.string.tool_submitting else R.string.tool_submit),
                    enabled = interactive,
                    spinning = submitting,
                    onClick = ::submit,
                    modifier = Modifier.testTag("question-submit"),
                )
            }
        }
    }
}

/** Web `Badge variant="default"`: `rounded-full border px-2.5 py-0.5 text-xs font-semibold` on the subtle ground; a step is mono at 11/16.5 in `px-2`. */
@Composable
private fun QuestionBadge(text: String, modifier: Modifier = Modifier, mono: Boolean = false) {
    val tokens = MaterialTheme.hapiTokens
    Text(
        text = text,
        style = HapiTypography.wholeLines(
            if (mono) HapiTypography.code.copy(fontSize = 11.sp, lineHeight = 16.5.sp) else HapiTypography.caption.copy(fontWeight = FontWeight.SemiBold),
        ),
        color = if (mono) MaterialTheme.hapi.hint else tokens.fg,
        modifier = modifier
            .border(1.dp, tokens.border, CircleShape)
            .background(tokens.subtleBg, CircleShape)
            .padding(horizontal = if (mono) 9.dp else 11.dp, vertical = 3.dp),
    )
}

/**
 * Web `askUserQuestionQuoteClassName`: the markdown quote — a 3px bar on the
 * left, `px-4 py-3`, round on the right — with its text at `text-sm leading-6`.
 */
@Composable
private fun QuestionQuote(text: String, modifier: Modifier = Modifier) {
    val colors = MaterialTheme.hapi
    val style = HapiTypography.body.scaled(displayScale(), 14f, 24f)
    Row(
        modifier
            .fillMaxWidth()
            .height(IntrinsicSize.Min)
            .clip(RoundedCornerShape(topEnd = 16.dp, bottomEnd = 16.dp))
            .background(colors.blockquoteBackground),
    ) {
        Box(Modifier.width(3.dp).fillMaxHeight().background(colors.blockquoteBar))
        CompositionLocalProvider(
            LocalContentColor provides colors.blockquoteForeground,
            LocalHapiTypeStyles provides LocalHapiTypeStyles.current.copy(body = style),
        ) {
            Markdown(text, Modifier.padding(start = 16.dp, top = 12.dp, end = 16.dp, bottom = 12.dp))
        }
    }
}

/** How much the display setting scales the reading style by (1 = as the web sizes it). */
@Composable
private fun displayScale(): Float = LocalHapiTypeStyles.current.body.fontSize.value / 15f

/** The style at another size and line height in the web's pixels, scaled by the display setting as the reading style is. */
private fun TextStyle.scaled(factor: Float, size: Float, lineHeight: Float): TextStyle =
    copy(fontSize = (size * factor).sp, lineHeight = (lineHeight * factor).sp)

/**
 * One choice (web `AskUserQuestionOptionRow`): a pill on the tool card's own
 * ground, 20px round, `px-3 py-2`, a 16px circle (one choice) or box (several)
 * 12px before the title — 14/17.5 medium, the text colour once chosen, the
 * subtitle's before — over a `font-mono text-xs` description 4px under; the
 * whole of it at 70 in 100 until chosen, and framed in a 1.5px line of the
 * quote's colour once it is (`rounded-[22px] border-[1.5px] p-[2px]`). A
 * `request_user_input` choice is markdown: 15px in lines of 24, the label
 * medium, the description in mono, both in the text colour.
 */
@Composable
private fun QuestionOptionRow(
    checked: Boolean,
    multiple: Boolean,
    enabled: Boolean,
    title: String,
    description: String?,
    markdown: Boolean,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val tokens = MaterialTheme.hapiTokens
    Box(
        Modifier
            .fillMaxWidth()
            // The line is drawn 1.5dp wide about the pill's edge, and takes the room the web's border does.
            .padding(0.75.dp)
            .border(1.5.dp, if (checked) tokens.mdQuoteBorder else Color.Transparent, RoundedCornerShape(21.25.dp))
            .padding(2.25.dp),
    ) {
        // Web, as it renders: a plain choice's label is the text colour once chosen and the subtitle's before; a
        // request_user_input choice is markdown, which keeps its own 15px size and the text colour — `leading-6`
        // only — the label medium and the description in mono.
        val ink = if (markdown || checked) tokens.fg else tokens.toolCardSubtitle
        val scale = displayScale()
        CompositionLocalProvider(
            LocalHapiTypeStyles provides LocalHapiTypeStyles.current.copy(
                body = HapiTypography.body.scaled(scale, 15f, 24f).copy(fontWeight = FontWeight.Medium),
                code = HapiTypography.code.scaled(scale, 15f, 24f),
            ),
        ) {
            Row(
                modifier
                    .fillMaxWidth()
                    // 70 in 100 until chosen, and `disabled:opacity-50` halves whatever it is.
                    .alpha((if (checked) 1f else 0.7f) * if (enabled) 1f else 0.5f)
                    .clip(RoundedCornerShape(20.dp))
                    .background(tokens.toolCardBg)
                    .selectable(selected = checked, enabled = enabled, role = if (multiple) Role.Checkbox else Role.RadioButton, onClick = onClick)
                    // The ground is a 17.5 line and 8 above and under it: the least height is the whole ground's.
                    .heightIn(min = 33.5.dp)
                    .padding(horizontal = 12.dp, vertical = 8.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                QuestionSelectionControl(checked, multiple)
                Column(Modifier.weight(1f)) {
                    if (markdown) {
                        // The choice is tapped as a whole: a link in its words is text here, not something
                        // that takes the tap for itself (on the web the tap reaches the button too, under the link).
                        CompositionLocalProvider(LocalContentColor provides ink) {
                            Box {
                                Markdown(title)
                                Box(Modifier.matchParentSize().pointerInput(Unit) { detectTapGestures { onClick() } })
                            }
                        }
                    } else {
                        Text(text = title, style = AnswerLabel, color = ink)
                    }
                    if (description != null) {
                        if (markdown) {
                            CompositionLocalProvider(
                                LocalContentColor provides tokens.fg,
                                LocalHapiTypeStyles provides LocalHapiTypeStyles.current.copy(
                                    body = HapiTypography.wholeLines(HapiTypography.code.scaled(scale, 15f, 24f)),
                                ),
                            ) {
                                Box(Modifier.padding(top = 4.dp)) {
                                    Markdown(description)
                                    Box(Modifier.matchParentSize().pointerInput(Unit) { detectTapGestures { onClick() } })
                                }
                            }
                        } else {
                            // `mt-1 font-mono text-xs`.
                            Text(
                                text = description,
                                style = HapiTypography.wholeLines(HapiTypography.code.copy(fontSize = 12.sp, lineHeight = 16.sp)),
                                color = tokens.toolCardSubtitle,
                                modifier = Modifier.padding(top = 4.dp),
                            )
                        }
                    }
                }
            }
        }
    }
}

/** Web `text-sm font-medium leading-tight tracking-tight` on a label. */
private val AnswerLabel = HapiTypography.wholeLines(
    TextStyle(fontSize = 14.sp, lineHeight = 17.5.sp, fontWeight = FontWeight.Medium, letterSpacing = (-0.35).sp),
)

/**
 * Web `AskUserQuestionSelectionControl`: a 16px circle for one choice — a
 * 8px dot of the accent colour inside a ring of it once chosen — or a 4px
 * round box for several, filled with the accent and ticked in the page's
 * colour once chosen; before that a ring of the border's colour on the page's
 * background.
 */
@Composable
private fun QuestionSelectionControl(checked: Boolean, multiple: Boolean) {
    val tokens = MaterialTheme.hapiTokens
    val shape: Shape = if (multiple) RoundedCornerShape(4.dp) else CircleShape
    Box(
        Modifier
            .size(16.dp)
            .border(1.dp, if (checked) tokens.toolCardAccent else tokens.border, shape)
            .background(if (checked) Color.Transparent else tokens.bg, shape),
        contentAlignment = Alignment.Center,
    ) {
        when {
            checked && multiple -> Icon(imageVector = HapiIcons.QuestionCheck, contentDescription = null, tint = tokens.bg, modifier = Modifier.size(12.dp))
            checked -> Box(Modifier.size(8.dp).background(tokens.toolCardAccent, CircleShape))
        }
    }
}

/**
 * A field to type an answer in, as the web's `textarea` (`min-h-[88px] … px-3
 * py-2 text-sm`): a 1px border of the border's colour on its ground — at
 * least [minHeight] tall, border and padding included — 14/20 in the text
 * colour with the hint colour for its placeholder, and no line under it — a
 * 2px ring in the button's colour instead of the hairline once it has the
 * focus, and half opaque while it cannot be typed in. The box is one thing
 * and the field in it another, as [app.hapi.companion.ui.components.HapiTextField]:
 * [fieldModifier] is the field's (the focus and the name tests know it by),
 * [boxTag] the box's.
 */
@Composable
private fun QuestionTextArea(
    value: String,
    onValueChange: (String) -> Unit,
    placeholder: String,
    enabled: Boolean,
    minHeight: Dp,
    radius: Dp,
    background: Color,
    fieldModifier: Modifier,
    boxTag: String,
    modifier: Modifier = Modifier,
) {
    val tokens = MaterialTheme.hapiTokens
    val shape = RoundedCornerShape(radius)
    var focused by remember { mutableStateOf(false) }
    Box(
        // The name first: a node's box is what the modifiers before it make of it.
        modifier
            .testTag(boxTag)
            .fillMaxWidth()
            .heightIn(min = minHeight)
            .alpha(if (enabled) 1f else 0.5f)
            .onFocusChanged { focused = it.hasFocus }
            .drawBehind {
                // `focus:ring-2 focus:ring-[var(--app-button)]`: a 2px ring outside the field.
                if (focused) {
                    val ring = 2.dp.toPx()
                    val corner = radius.toPx() + ring
                    drawRoundRect(
                        color = tokens.button,
                        topLeft = Offset(-ring, -ring),
                        size = Size(size.width + 2 * ring, size.height + 2 * ring),
                        cornerRadius = CornerRadius(corner, corner),
                        style = Stroke(ring),
                    )
                }
            }
            // `focus:border-transparent`: the hairline gives way to the ring.
            .border(1.dp, if (focused) Color.Transparent else tokens.border, shape)
            .background(background, shape)
            // `px-3 py-2`, inside a border that takes a pixel of the layout.
            .padding(horizontal = 13.dp, vertical = 9.dp),
    ) {
        BasicTextField(
            value = value,
            onValueChange = onValueChange,
            enabled = enabled,
            textStyle = MaterialTheme.typography.bodyMedium.copy(color = tokens.fg),
            cursorBrush = SolidColor(MaterialTheme.colorScheme.primary),
            modifier = fieldModifier.fillMaxWidth(),
            decorationBox = { field ->
                Box {
                    if (value.isEmpty()) {
                        Text(text = placeholder, style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.hapi.hint)
                    }
                    field()
                }
            },
        )
    }
}

/**
 * One pill of the answer area's last line (web `askUserQuestionNavButtonClassName`):
 * 32 tall, round, `px-3.5`, 14/20 medium in the text colour on the tool
 * card's ground with a 1px border — "Add a note" is quieter, the hint colour on
 * the subtle ground — and half opaque while it cannot be pressed. The one
 * whose answer is on its way shows the page's spinner before its words.
 */
@Composable
private fun QuestionPillButton(
    text: String,
    enabled: Boolean,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
    quiet: Boolean = false,
    spinning: Boolean = false,
) {
    val tokens = MaterialTheme.hapiTokens
    val ink = if (quiet) MaterialTheme.hapi.hint else tokens.fg
    Row(
        modifier
            .height(32.dp)
            .alpha(if (enabled) 1f else 0.5f)
            .clip(CircleShape)
            .background(if (quiet) tokens.subtleBg else tokens.toolCardBg, CircleShape)
            .border(1.dp, tokens.border, CircleShape)
            .clickable(enabled = enabled, role = Role.Button, onClick = onClick)
            .padding(horizontal = 14.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        if (spinning) PageSpinner(ink, Modifier.size(16.dp))
        Text(text = text, style = MaterialTheme.typography.bodyMedium.copy(fontWeight = FontWeight.Medium), color = ink)
    }
}

/** False (≈ web's popup-blocked return) when no handler takes the intent. */
private fun openSignInUrl(context: Context, url: String): Boolean = try {
    context.startActivity(Intent(Intent.ACTION_VIEW, url.toUri()))
    true
} catch (_: Exception) {
    false
}

// -------------------------------------------------------------- previews --

private fun previewQuestionTool(answers: String? = null): ToolCallBlock {
    val base = previewToolCall(
        "q1", "AskUserQuestion", state = if (answers == null) "running" else "completed",
        permission = ToolPermission(
            id = "q1", status = if (answers == null) "pending" else "approved", presence = emptySet(),
            answers = answers?.let(HapiJson::parseToJsonElement),
        ),
    )
    base.tool = base.tool.copy(
        input = HapiJson.parseToJsonElement(
            """{"questions":[{"header":"Deploy","question":"Where should this ship first?","options":[""" +
                """{"label":"Staging (Recommended)","description":"Safe for testing"},""" +
                """{"label":"Production","description":"Live traffic"}]}]}""",
        ),
    )
    return base
}

@Preview(showBackground = true)
@Composable
private fun QuestionToolCardPreview() {
    HapiTheme {
        Surface {
            Column(Modifier.padding(12.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
                QuestionAnswerFormView(
                    tool = previewQuestionTool().tool, requestId = "q1", enabled = true, submitting = false, onSubmit = {},
                )
                QuestionToolCard(previewQuestionTool(answers = """{"0":["Staging (Recommended)"]}"""))
            }
        }
    }
}
