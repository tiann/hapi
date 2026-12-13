package app.hapi.companion.feature.chat.blocks

import androidx.compose.runtime.saveable.Saver
import app.hapi.companion.feature.chat.PermissionAction
import app.hapi.companion.feature.chat.PermissionRowOverride
import app.hapi.companion.feature.chat.permissions.AskOption
import app.hapi.companion.feature.chat.permissions.AskQuestion
import app.hapi.companion.feature.chat.permissions.DSH_QUESTION_ANSWERS_KEY
import app.hapi.companion.feature.chat.permissions.RequestUserInputQuestion
import app.hapi.companion.feature.chat.permissions.isCursorAskQuestionToolName
import app.hapi.companion.feature.chat.permissions.isRequestUserInputAnswered
import app.hapi.companion.feature.chat.permissions.isRequestUserInputUrlConfirmed
import app.hapi.companion.feature.chat.permissions.parseAskUserQuestions
import app.hapi.companion.feature.chat.permissions.parseRequestUserInput
import app.hapi.companion.feature.chat.permissions.requestUserInputAnswerValues
import app.hapi.protocol.chat.ChatToolCall
import app.hapi.protocol.chat.ToolState
import app.hapi.protocol.chat.isDshNativeQuestion
import app.hapi.protocol.chat.isRequestUserInputToolName
import app.hapi.protocol.wire.boolOrNull
import app.hapi.protocol.wire.objOrNull
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

/**
 * Presentation adapter only (iOS `QuestionAnswerForm` twin). The existing
 * parsers and dialect-specific wire values stay authoritative; display labels
 * must never become answer values.
 */
internal class QuestionAnswerForm(tool: ChatToolCall) {
    sealed interface Field {
        val key: String
        val header: String?
        val question: String
        val options: List<AskOption>
        val multiple: Boolean
        val required: Boolean
        val allowsCustomAnswer: Boolean
        val prefill: String
        val placeholder: String?

        fun isOtherOption(index: Int): Boolean = false
        fun values(selected: Set<Int>, text: String): List<String>
        fun isAnswered(selected: Set<Int>, text: String): Boolean

        /** Web's structured entry `selected`: the exact labels of the chosen options, as parsed. */
        fun structuredLabels(selected: Set<Int>): List<String>

        data class Ask(
            val ask: AskQuestion,
            override val key: String,
            val stableOptionIds: Boolean,
            /** DSH native: the legacy flat map carries trimmed labels (web `computeAnswersForQuestion`). */
            private val dshNative: Boolean = false,
        ) : Field {
            override val header get() = ask.header
            override val question get() = ask.question
            override val options get() = ask.options
            override val multiple get() = ask.multiSelect
            override val required get() = true

            /** Web: an "Other" choice only where the agent's form takes a typed answer; never in the Cursor dialect. */
            override val allowsCustomAnswer get() = !stableOptionIds && ask.allowFreeText
            override val prefill get() = ""
            override val placeholder: String? get() = null

            override fun values(selected: Set<Int>, text: String): List<String> {
                val picked = options.indices.filter { it in selected }.map { index ->
                    val option = options[index]
                    if (stableOptionIds) option.id ?: option.label else option.label
                }
                // Web: the legacy flat map holds trimmed labels even where the
                // DSH native dialect keeps them as sent.
                val flat = if (dshNative) picked.mapNotNull { it.trim().takeIf(String::isNotEmpty) } else picked
                if (!allowsCustomAnswer) return flat
                val custom = text.trim()
                return if (custom.isEmpty()) flat else flat + custom
            }

            override fun structuredLabels(selected: Set<Int>): List<String> =
                options.indices.filter { it in selected }.map { options[it].label }

            override fun isAnswered(selected: Set<Int>, text: String) = values(selected, text).isNotEmpty()
        }

        data class Request(val request: RequestUserInputQuestion) : Field {
            override val key get() = request.id
            override val header: String? get() = null
            override val question get() = request.question
            override val options get() = request.answerOptions
            override val multiple get() = request.multiple
            override val required get() = request.required
            override val allowsCustomAnswer get() = false
            override val prefill get() = request.prefill.orEmpty()
            override val placeholder get() = request.placeholder

            override fun isOtherOption(index: Int) = request.isOtherOption(index)

            private fun labels(selected: Set<Int>) = options.indices.filter { it in selected }.map { options[it].label }

            override fun values(selected: Set<Int>, text: String) =
                requestUserInputAnswerValues(request, labels(selected), text)

            override fun structuredLabels(selected: Set<Int>) = labels(selected)

            override fun isAnswered(selected: Set<Int>, text: String) =
                isRequestUserInputAnswered(request, labels(selected), text)
        }
    }

    val fields: List<Field>
    val cursorQuestion = isCursorAskQuestionToolName(toolPresentationName(tool.name))
    val nestedAnswers: Boolean

    /** Codex's `request_user_input`, whose answers nest and whose card is the web's other footer. */
    val requestUserInput: Boolean get() = nestedAnswers

    /**
     * The DSH native question card — `ask_user_question` whose input the CLI
     * stamped with `hapiDshQuestionVersion: 1` (only the pending request's
     * arguments carry the marker, never the raw tool_use input): single
     * questions may be skipped, and the answer batch carries the reversible
     * structured encoding beside the legacy flat map (web
     * `AskUserQuestionFooter`'s `dshNative` branch).
     */
    val dshNative: Boolean

    /**
     * A `request_user_input` that is not blocking (`isBlocking: false`, web
     * `isAsyncRequestUserInput`): its card offers "Dismiss", which
     * takes the question away without an answer.
     */
    val dismissible: Boolean

    /** Validated sign-in URL (request_user_input only); opened on submit after explicit confirmation. */
    val url: String?
    private val requestParsed = if (isRequestUserInputToolName(toolPresentationName(tool.name))) {
        parseRequestUserInput(tool.input)
    } else null

    init {
        val name = toolPresentationName(tool.name)
        nestedAnswers = requestParsed != null
        dshNative = requestParsed == null && isDshNativeQuestion(tool.input)
        url = requestParsed?.url
        dismissible = requestParsed != null && tool.input.objOrNull?.get("isBlocking").boolOrNull == false
        fields = if (requestParsed != null) {
            // One answer slot per stable id; malformed duplicates must not
            // create two steps that silently overwrite one another on submit.
            val seen = mutableSetOf<String>()
            requestParsed.questions.filter { seen.add(it.id) }.map(Field::Request)
        } else {
            val cursor = cursorQuestion
            val parsed = parseAskUserQuestions(tool.input, cursor, dshNative = dshNative)
                .ifEmpty { listOf(AskQuestion(null, null, "", emptyList(), false)) }
            val seen = mutableSetOf<String>()
            parsed.mapIndexedNotNull { index, question ->
                val key = question.answerKey(index, cursor)
                if (seen.add(key)) Field.Ask(question, key, cursor, dshNative = dshNative) else null
            }
        }
    }

    /** Sign-in requests submit only after the URL-confirmation option is selected. */
    fun isUrlConfirmed(draft: QuestionAnswerDraft): Boolean {
        val parsed = requestParsed ?: return true
        if (parsed.url == null) return true
        val selected = fields.mapIndexed { index, field ->
            field.key to field.options.indices.filter { it in draft.selected(index) }.map { field.options[it].label }
        }.toMap()
        return isRequestUserInputUrlConfirmed(parsed, selected)
    }
}

/**
 * One request-owned value (iOS `QuestionAnswerDraft` twin). Only explicit
 * user actions navigate; re-rendering or restoring a draft cannot.
 */
internal data class QuestionAnswerDraft(
    val page: Int = 0,
    val selections: Map<Int, Set<Int>> = emptyMap(),
    val texts: Map<Int, String> = emptyMap(),
    val expanded: Map<Int, Boolean> = emptyMap(),
    /** Per-question skips of a DSH native card (web `skippedByQuestion`): answered with an empty batch entry. */
    val skipped: Map<Int, Boolean> = emptyMap(),
) {
    fun currentPage(form: QuestionAnswerForm): Int = minOf(page, maxOf(0, form.fields.size - 1))

    fun selected(index: Int): Set<Int> = selections[index].orEmpty()

    fun text(index: Int, form: QuestionAnswerForm): String = texts[index] ?: form.fields[index].prefill

    fun showsText(index: Int, form: QuestionAnswerForm): Boolean =
        !form.cursorQuestion && (form.fields[index].options.isEmpty() || (expanded[index] ?: text(index, form).isNotEmpty()))

    fun isAnswered(index: Int, form: QuestionAnswerForm): Boolean =
        // Web `validateQuestion`: a skipped DSH native question is answered (with []).
        (form.dshNative && skipped[index] == true) ||
            form.fields[index].isAnswered(selected(index), answerText(index, form))

    fun toggleText(index: Int, form: QuestionAnswerForm) = copy(expanded = expanded + (index to !showsText(index, form)))

    /**
     * The typed answer of the step at [index] as the web would count it (web
     * `computeAnswersForQuestion`): of an `AskUserQuestion`, only while its
     * "Other" choice is the one chosen — a single choice set aside by an
     * ordinary option, though it stays for when "Other" is chosen again.
     */
    fun answerText(index: Int, form: QuestionAnswerForm): String {
        val field = form.fields.getOrNull(index) ?: return ""
        val typed = text(index, form)
        return if (field.allowsCustomAnswer && !showsText(index, form)) "" else typed
    }

    fun withText(text: String, index: Int, form: QuestionAnswerForm): QuestionAnswerDraft {
        val field = form.fields.getOrNull(index) ?: return this
        var next = copy(texts = texts + (index to text), skipped = skipped - index)
        // Web `updateOtherText`: a typed answer that says something is "Other", chosen.
        if (field.allowsCustomAnswer && text.isNotBlank()) {
            next = next.copy(expanded = expanded + (index to true))
            if (!field.multiple) next = next.copy(selections = selections + (index to emptySet()))
        }
        return next
    }

    /** Web `toggleOther`: "Other" takes the place of a single choice, and is one more of several choices. */
    fun toggleOther(index: Int, form: QuestionAnswerForm): QuestionAnswerDraft {
        val field = form.fields.getOrNull(index) ?: return this
        if (index != currentPage(form) || !field.allowsCustomAnswer) return this
        val chosen = showsText(index, form)
        return if (field.multiple) {
            copy(expanded = expanded + (index to !chosen), skipped = skipped - index)
        } else {
            copy(
                selections = if (chosen) selections else selections + (index to emptySet()),
                expanded = expanded + (index to true),
                skipped = skipped - index,
            )
        }
    }

    /** Web `toggleOption` / `selectOption`: a choice never moves to the next step by itself — Next does. */
    fun select(option: Int, index: Int, form: QuestionAnswerForm): QuestionAnswerDraft {
        val field = form.fields.getOrNull(index) ?: return this
        if (index != currentPage(form) || option !in field.options.indices) return this
        // Web: any answer on a skipped DSH native question un-skips it.
        val unskipped = copy(skipped = skipped - index)
        return when {
            // Unlike an ordinary single selection, leave time to add optional notes.
            field.isOtherOption(option) -> unskipped.copy(
                selections = selections + (index to setOf(option)),
                expanded = expanded + (index to true),
            )
            field.multiple -> {
                val current = selected(index).filterNot(field::isOtherOption).toSet()
                unskipped.copy(selections = selections + (index to if (option in current) current - option else current + option))
            }
            // Web: an ordinary single choice sets "Other" aside (`otherSelected = false`).
            else -> unskipped.copy(
                selections = selections + (index to setOf(option)),
                expanded = if (field.allowsCustomAnswer) expanded + (index to false) else expanded,
            )
        }
    }

    fun previous(form: QuestionAnswerForm) = copy(page = maxOf(0, currentPage(form) - 1))

    fun next(form: QuestionAnswerForm): QuestionAnswerDraft {
        val index = currentPage(form)
        if (index !in form.fields.indices || !isAnswered(index, form)) return this
        return copy(page = minOf(index + 1, form.fields.size - 1))
    }

    /**
     * Web `skip` (dsh native): this step is deliberately unanswered — an
     * explicit skip, not a missing one — and the answer moves on to the next
     * step, or stays put when this is the last (the card then submits).
     */
    fun skipCurrent(form: QuestionAnswerForm): QuestionAnswerDraft {
        val index = currentPage(form)
        if (!form.dshNative || index !in form.fields.indices) return this
        val skippedDraft = copy(skipped = skipped + (index to true))
        return if (index + 1 < form.fields.size) skippedDraft.copy(page = index + 1) else skippedDraft
    }

    fun submission(form: QuestionAnswerForm): PermissionAction? {
        if (form.fields.isEmpty() || !form.fields.indices.all { isAnswered(it, form) }) return null
        val answers = linkedMapOf<String, List<String>>()
        form.fields.forEachIndexed { index, field ->
            answers[field.key] = if (form.dshNative && skipped[index] == true) {
                emptyList()
            } else {
                field.values(selected(index), answerText(index, form))
            }
        }
        if (form.dshNative) answers[DSH_QUESTION_ANSWERS_KEY] = structuredAnswers(form)
        return if (form.nestedAnswers) PermissionAction.NestedAnswers(answers) else PermissionAction.FlatAnswers(answers)
    }

    /**
     * The reversible structured batch (web `submit`'s `dshNative` branch): one
     * entry per question index — the exact option labels chosen, with a
     * free-text answer kept apart as `custom` (its own name may equal an
     * option's, which is what the legacy flat map cannot say back) — encoded
     * as a single-element JSON string array under [DSH_QUESTION_ANSWERS_KEY].
     * A skipped question is `{selected: []}` and nothing else.
     */
    private fun structuredAnswers(form: QuestionAnswerForm): List<String> {
        val structured = buildJsonObject {
            form.fields.forEachIndexed { index, field ->
                put(index.toString(), buildJsonObject {
                    if (form.dshNative && skipped[index] != true) {
                        put("selected", JsonArray(field.structuredLabels(selected(index)).map(::JsonPrimitive)))
                        val custom = answerText(index, form).trim().takeIf { it.isNotEmpty() }
                        if (custom != null) put("custom", JsonPrimitive(custom))
                    } else {
                        put("selected", JsonArray(emptyList<JsonPrimitive>()))
                    }
                })
            }
        }
        return listOf(structured.toString())
    }

    companion object {
        /** Bundle-friendly: only Int/String/Boolean inside Serializable collections. */
        val Saver: Saver<QuestionAnswerDraft, Any> = Saver(
            save = { draft ->
                arrayListOf(
                    draft.page,
                    HashMap(draft.selections.mapValues { ArrayList(it.value) }),
                    HashMap(draft.texts),
                    HashMap(draft.expanded),
                    HashMap(draft.skipped),
                )
            },
            restore = { saved ->
                @Suppress("UNCHECKED_CAST")
                val list = saved as List<Any>
                QuestionAnswerDraft(
                    page = list[0] as Int,
                    selections = (list[1] as Map<Int, List<Int>>).mapValues { it.value.toSet() },
                    texts = list[2] as Map<Int, String>,
                    expanded = list[3] as Map<Int, Boolean>,
                    skipped = if (list.size > 4) list[4] as Map<Int, Boolean> else emptyMap(),
                )
            },
        )
    }
}

internal enum class QuestionCardState {
    Answering, Submitting, Answered, Handled, Skipped, Canceled, Failed, Waiting;

    companion object {
        fun of(tool: ChatToolCall, details: QuestionToolDetails, override: PermissionRowOverride?): QuestionCardState {
            val status = tool.permission?.status
            return when {
                isCursorAskQuestionToolName(toolPresentationName(tool.name)) && status == "denied" && tool.permission?.reason == "Skipped" -> Skipped
                tool.state == ToolState.ERROR -> Failed
                status == "denied" || status == "canceled" -> Canceled
                details.hasAnswers -> Answered
                override == PermissionRowOverride.AlreadyHandled -> Handled
                status == "pending" -> if (override is PermissionRowOverride.Resolving) Submitting else Answering
                tool.permission != null || tool.state == ToolState.COMPLETED -> Handled
                else -> Waiting
            }
        }
    }
}

/** One-line answer recap; `otherLabel`/`emptyLabel` are the localized display strings. */
internal fun questionAnswerSummary(question: QuestionDetail, otherLabel: String, emptyLabel: String): String? {
    val choices = question.options.filter { it.selected }.map { if (it.isOther) otherLabel else it.label }
    val values = choices + question.otherAnswers + listOfNotNull(question.note?.let { it.ifEmpty { emptyLabel } })
    if (values.isEmpty()) return null
    val joined = values.joinToString(" · ").split(Regex("\\s+")).filter { it.isNotEmpty() }.joinToString(" ")
    return if (joined.length > 240) joined.take(239) + "…" else joined
}
