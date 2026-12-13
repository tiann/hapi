package app.hapi.companion.feature.chat.blocks

import app.hapi.companion.feature.chat.permissions.DSH_QUESTION_ANSWERS_KEY
import app.hapi.companion.feature.chat.permissions.RequestUserInputQuestion
import app.hapi.companion.feature.chat.permissions.isCursorAskQuestionToolName
import app.hapi.companion.feature.chat.permissions.parseAskUserQuestions
import app.hapi.companion.feature.chat.permissions.parseRequestUserInputQuestions
import app.hapi.protocol.chat.ChatToolCall
import app.hapi.protocol.chat.isAskUserQuestionToolName
import app.hapi.protocol.chat.isDshNativeQuestion
import app.hapi.protocol.chat.isRequestUserInputToolName
import app.hapi.protocol.wire.HapiJson
import app.hapi.protocol.wire.arrayOrNull
import app.hapi.protocol.wire.objOrNull
import app.hapi.protocol.wire.stringOrNull
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject

/** Read-only projection, independent of answer drafts and permission submission. */
internal data class QuestionToolDetails(val questions: List<QuestionDetail>, val showResult: Boolean) {
    val hasAnswers: Boolean get() = questions.any { it.hasAnswers }
}

internal data class QuestionDetail(
    val header: String?,
    val question: String,
    val multiple: Boolean,
    val options: List<QuestionOptionDetail>,
    val otherAnswers: List<String>,
    val note: String?,
    /** A DSH native question answered with an explicit per-question skip (web `AskUserQuestionView`'s "Skip"). */
    val skipped: Boolean = false,
) {
    val hasAnswers: Boolean get() = options.any { it.selected } || otherAnswers.isNotEmpty() || note != null || skipped
}

internal data class QuestionOptionDetail(
    val label: String, val description: String?, val selected: Boolean, val isOther: Boolean = false,
)

internal fun isQuestionDetailsTool(name: String): Boolean {
    val name = toolPresentationName(name)
    return isAskUserQuestionToolName(name) || isRequestUserInputToolName(name)
}

internal fun questionToolDetails(tool: ChatToolCall): QuestionToolDetails {
    val name = toolPresentationName(tool.name)
    val answers = questionAnswerMap(tool.permission?.answers)
    val questions = when {
        isAskUserQuestionToolName(name) -> {
            val cursor = isCursorAskQuestionToolName(name)
            val dshNative = isDshNativeQuestion(tool.input)
            val structured = if (dshNative) parseDshStructuredAnswers(answers) else null
            val parsed = parseAskUserQuestions(tool.input, cursorDialect = cursor, dshNative = dshNative)
            if (parsed.isEmpty()) {
                // The malformed-input answer form submits free text as "0".
                val values = answers["0"].orEmpty().map(String::trim).filter(String::isNotEmpty)
                if (values.isEmpty()) emptyList() else listOf(
                    QuestionDetail(null, "", false, emptyList(), values, null),
                )
            } else parsed.mapIndexed { index, question ->
                if (structured != null) {
                    // The versioned batch is authoritative: exact selected
                    // labels, a custom answer kept apart from same-named
                    // options, and an explicit skip (web `AskUserQuestionView`).
                    val entry = structured[index.toString()]
                    val selected = entry?.get("selected").arrayOrNull.orEmpty().mapNotNull { it.stringOrNull }
                    val custom = entry?.get("custom").stringOrNull
                    QuestionDetail(
                        header = question.header, question = question.question, multiple = question.multiSelect,
                        options = question.options.map { option ->
                            QuestionOptionDetail(option.label, option.description, option.label in selected)
                        },
                        otherAnswers = custom?.let { listOf(it) }.orEmpty(),
                        note = null,
                        skipped = selected.isEmpty() && custom == null,
                    )
                } else {
                    val values = answers[question.answerKey(index, useStableIds = cursor)].orEmpty()
                        .map(String::trim).filter(String::isNotEmpty)
                    val optionValues = question.options.map { if (cursor) it.id ?: it.label else it.label }
                    // Web `isAnswerSelected`/`renderOtherAnswers`: the legacy
                    // flat map is compared trimmed on both sides — a native
                    // label kept as sent (" Blue ") still matches the trimmed
                    // legacy answer ("Blue").
                    val trimmedOptionValues = optionValues.map(String::trim)
                    QuestionDetail(
                        header = question.header, question = question.question, multiple = question.multiSelect,
                        options = question.options.mapIndexed { optionIndex, option ->
                            QuestionOptionDetail(option.label, option.description, trimmedOptionValues[optionIndex] in values)
                        },
                        otherAnswers = values.filter { it !in trimmedOptionValues }, note = null,
                    )
                }
            }
        }
        isRequestUserInputToolName(name) -> {
            val parsed = parseRequestUserInputQuestions(tool.input)
            val live = requestQuestionDetails(parsed, answers)
            // Prefer usable live answers as a whole; never merge stale history.
            if (live.any { it.hasAnswers }) live else {
                val result = tool.result?.stringOrNull?.let { runCatching { HapiJson.parseToJsonElement(it) }.getOrNull() }
                    ?: tool.result
                requestQuestionDetails(parsed, questionAnswerMap(result))
            }
        }
        else -> emptyList()
    }
    return QuestionToolDetails(questions, showResult = tool.state == "error" || questions.none { it.hasAnswers })
}

/** Documented flat/nested maps and one outer wrapper; "answers" is also a valid question id. */
private fun questionAnswerMap(value: JsonElement?): Map<String, List<String>> {
    val obj = value.objOrNull ?: return emptyMap()
    fun parse(obj: JsonObject): Map<String, List<String>> = obj.mapNotNull { (key, value) ->
        val array = value.arrayOrNull ?: value.objOrNull?.get("answers").arrayOrNull ?: return@mapNotNull null
        key to array.mapNotNull { it.stringOrNull }
    }.toMap()
    val direct = parse(obj)
    if (direct.isNotEmpty()) return direct
    return obj["answers"].objOrNull?.let(::parse).orEmpty()
}

/**
 * Web `parseDshAnswers`: the versioned native batch — the JSON string under
 * [DSH_QUESTION_ANSWERS_KEY] decoded to its per-index entries — or null when
 * the key is absent, its array is empty, or the JSON does not decode to an
 * object (the legacy flat map then shows the answers, as it always has).
 */
private fun parseDshStructuredAnswers(answers: Map<String, List<String>>): Map<String, JsonObject>? {
    val encoded = answers[DSH_QUESTION_ANSWERS_KEY]?.firstOrNull() ?: return null
    val decoded = runCatching { HapiJson.parseToJsonElement(encoded) }.getOrNull()
    return decoded.objOrNull?.mapNotNull { (key, value) -> value.objOrNull?.let { key to it } }?.toMap()
}

private fun requestQuestionDetails(
    questions: List<RequestUserInputQuestion>, answers: Map<String, List<String>>,
): List<QuestionDetail> = questions.map { question ->
    val options = question.answerOptions
    val selected = mutableSetOf<String>()
    val other = mutableListOf<String>()
    var note: String? = null
    for (value in answers[question.id].orEmpty()) {
        val trimmed = value.trim()
        val option = options.firstOrNull { it.label == trimmed }
        when {
            // An actual option named "user_note: ..." is not metadata.
            option != null -> selected += option.label
            value.startsWith("user_note: ") -> {
                val text = value.removePrefix("user_note: ")
                if (question.inputType == "editor") note = text // Empty documents are answers, too.
                else text.trim().takeIf(String::isNotEmpty)?.let { note = it }
            }
            trimmed.isNotEmpty() -> other += trimmed // Codex history can contain plain free text.
        }
    }
    QuestionDetail(
        header = question.header, question = question.question, multiple = question.multiple,
        options = options.mapIndexed { index, option ->
            QuestionOptionDetail(option.label, option.description, option.label in selected, question.isOtherOption(index))
        },
        otherAnswers = other, note = note,
    )
}
