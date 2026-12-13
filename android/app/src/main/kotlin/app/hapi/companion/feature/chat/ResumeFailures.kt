package app.hapi.companion.feature.chat

import android.content.Context
import androidx.compose.ui.res.stringResource
import app.hapi.companion.R
import app.hapi.companion.feature.sessions.apiErrorMessage
import app.hapi.data.api.ApiError
import app.hapi.protocol.wire.objOrNull
import app.hapi.protocol.wire.stringOrNull
import java.io.IOException
import kotlinx.serialization.json.Json

/**
 * What is said of a resume (or a reopen) that did not happen — web
 * `lib/sessionResume.ts`'s `resumeFailure`.
 *
 * The session was offline and was to be resumed — by "resume and send", by a
 * message sent to it, by a Reopen off the card over a send that could not
 * resume it — and was not. What is said says what kept it from happening:
 * the session cannot be resumed as it is, its machine is offline, the server
 * could not be reached, the hub refused for a reason of its own (its sentence
 * then). Not the HTTP status line, and not that the session is archived: an
 * archived session is the case where nothing was asked of the hub at all.
 */
sealed interface ResumeFailure {
    /** Of the notice (web `resume.failed.*`). */
    val title: Int

    /** What is said under it: a sentence of the page's, or the hub's own. */
    val body: ResumeFailureBody

    /** What stands in place of the message that was to be sent once the session was back (`chat.sendError.resume*`). */
    val message: Int

    /** The request did not get through at all (web `requestFailureMessage` says what the page says of that). */
    val neverAnswered: Boolean get() = false

    /** The hub said the session cannot be resumed as it is (`resume_unavailable`). */
    data object Unavailable : ResumeFailure {
        override val title = R.string.resume_failed_unavailable
        override val body = ResumeFailureBody.Words(R.string.resume_failed_unavailable_body)
        override val message = R.string.chat_send_error_resume_unavailable
    }

    /** The hub has no machine online for the session (`no_machine_online`). */
    data object NoMachine : ResumeFailure {
        override val title = R.string.resume_failed_no_machine
        override val body = ResumeFailureBody.Words(R.string.resume_failed_no_machine_body)
        override val message = R.string.chat_send_error_resume_no_machine
    }

    /** The page stopped waiting for the hub's answer (web `ApiTimeoutError`). */
    data class NoAnswer(val seconds: Long) : ResumeFailure {
        override val title = R.string.resume_failed_title
        override val body = ResumeFailureBody.Sentence(R.string.request_no_answer, seconds)
        override val message = R.string.chat_send_error_resume_failed
    }

    /** The line failed: the server could not be reached. */
    data object Unreachable : ResumeFailure {
        override val title = R.string.resume_failed_title
        override val body = ResumeFailureBody.Words(R.string.request_unreachable)
        override val message = R.string.chat_send_error_resume_unreachable
        override val neverAnswered = true
    }

    /** The hub refused and said why: its own sentence, without the envelope. */
    data class Refused(val sentence: String) : ResumeFailure {
        override val title = R.string.resume_failed_title
        override val body = ResumeFailureBody.Hub(sentence)
        override val message = R.string.chat_send_error_resume_failed
    }

    /**
     * Android's own step: the message was posted and the hub refused it as
     * `session_inactive`, and the session cannot come back as it is (web
     * `resolveSessionId` refuses before any request with the same words —
     * `chat.sendError.sessionInactive`, and no toast: nothing was asked of the hub).
     */
    data object SessionInactive : ResumeFailure {
        override val title = R.string.resume_failed_title
        override val body = ResumeFailureBody.Words(R.string.dialog_error_default)
        override val message = R.string.chat_send_error_session_inactive
    }
}

/** What goes under the title of a resume notice. */
sealed interface ResumeFailureBody {
    /** A sentence of the page's own. */
    data class Words(val res: Int) : ResumeFailureBody

    /** A sentence of the page's with how long it waited (`request.noAnswer`). */
    data class Sentence(val res: Int, val seconds: Long) : ResumeFailureBody

    /** The hub's own sentence. */
    data class Hub(val sentence: String) : ResumeFailureBody
}

/**
 * Web `resumeFailure`: what to say of the error a resume (or a reopen) ended
 * with. Of an [ApiError] whose code is one of the two the page knows, its own
 * two sentences; of any other refusal the hub's sentence ([apiErrorMessage]);
 * of a line that failed, that the server could not be reached; of a wait that
 * ran out, how long it waited.
 */
fun resumeFailure(error: Exception): ResumeFailure = when {
    error is ApiError && error.code == "resume_unavailable" -> ResumeFailure.Unavailable
    error is ApiError && error.code == "no_machine_online" -> ResumeFailure.NoMachine
    error is RequestTimedOutException -> ResumeFailure.NoAnswer(error.seconds)
    error is IOException -> ResumeFailure.Unreachable
    error is ApiError -> ResumeFailure.Refused(apiErrorMessage(error, ""))
    else -> ResumeFailure.Refused(error.message?.trim().orEmpty())
}

/** The body of the notice in the page's words (the hub's sentence, or the page's own). */
fun ResumeFailure.body(context: Context): String = when (val b = body) {
    is ResumeFailureBody.Words -> context.getString(b.res)
    is ResumeFailureBody.Sentence -> context.getString(b.res, b.seconds)
    is ResumeFailureBody.Hub -> b.sentence.ifEmpty { context.getString(R.string.dialog_error_default) }
}

/** The sentence that stands in place of the message that was to be sent. */
fun ResumeFailure.message(context: Context): String = context.getString(message)

/**
 * The request went out and the page stopped waiting for its answer (web
 * `ApiTimeoutError`): defined in `:core:data` so [app.hapi.data.api.HapiApi]
 * can throw it directly when graded `callTimeout` expires.
 */
typealias RequestTimedOutException = app.hapi.data.api.RequestTimedOutException
