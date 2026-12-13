package app.hapi.protocol.chat

import app.hapi.protocol.wire.intOrNull
import app.hapi.protocol.wire.objOrNull
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull

/**
 * Tool-name predicates ported from
 * `web/src/components/ToolCard/askUserQuestion.ts` and
 * `web/src/components/ToolCard/requestUserInput.ts` (the pipeline-relevant
 * subset — tool grouping treats these as interactive and never groups them).
 * The full question/answer parsing ports with the permission-UX milestone (M3b).
 */

fun isAskUserQuestionToolName(toolName: String): Boolean =
    toolName == "AskUserQuestion" || toolName == "ask_user_question" || toolName == "CursorAskQuestion"
        // DSH surfaces hapi MCP bridge tools under mcp__<server>__<name>; the
        // transcript card renders the questions read-only while the pending
        // AskUserQuestion permission card carries the interactive footer.
        || toolName == "mcp__hapi__ask_user_question"

fun isRequestUserInputToolName(toolName: String): Boolean =
    toolName == "request_user_input"

/**
 * Web `isDshNativeQuestion` (iOS `isDshNativeQuestion` twin): only native DSH
 * question permissions advertise the versioned answer format — the CLI stamps
 * `hapiDshQuestionVersion: 1` onto the pending request's `arguments`, while
 * the raw tool_use input in the transcript carries no marker. The marker is
 * the number `1` (a JSON string `"1"` or any other number is not it).
 */
fun isDshNativeQuestion(input: JsonElement?): Boolean =
    input.objOrNull?.get("hapiDshQuestionVersion").intOrNull == 1

/**
 * Web `isAsyncRequestUserInput`: a `request_user_input` the agent does not
 * wait on — its input says `isBlocking: false` (the boolean, as Codex sends
 * it; the string `"false"` is not it). Such questions are also listed in the
 * panel over the composer, where they stay reachable though the transcript
 * is paged.
 */
fun isAsyncRequestUserInput(toolName: String, input: JsonElement?): Boolean {
    if (!isRequestUserInputToolName(toolName) || input !is JsonObject) return false
    val blocking = input["isBlocking"] as? JsonPrimitive ?: return false
    return !blocking.isString && blocking.booleanOrNull == false
}
