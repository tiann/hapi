package app.hapi.protocol.voice

import app.hapi.protocol.catalog.AgentFlavor
import app.hapi.protocol.catalog.Flavors
import app.hapi.protocol.wire.DecryptedMessage
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive


/**
 * The session context the realtime voice assistant is fed with — the Kotlin
 * port of the web's `web/src/realtime/hooks/contextFormatters.ts`,
 * `voiceContextPlan.ts` and the store half of `voiceHooks.ts`.
 *
 * The web is the source of truth: `android/scripts/voice-context-golden.ts`
 * runs those modules and records what they return, and
 * `VoiceContextGoldenTest` holds this port to the same bytes.
 *
 * Everything here is pure: the controller owns sockets, the app layer owns
 * `ChatViewModel`, and this module owns what the model is told.
 */

/** The web's `getAgentLabel` fallback for an unknown or missing flavor. */
const val DEFAULT_VOICE_AGENT_LABEL: String = "coding agent"

/** Web `VOICE_CONFIG.MAX_HISTORY_MESSAGES`: history is capped to the last N messages. */
const val VOICE_MAX_HISTORY_MESSAGES: Int = 50

/** Web `BOOTSTRAP_RECENT_MESSAGES`: how many formatted messages ride in the connect bootstrap. */
const val VOICE_BOOTSTRAP_RECENT_MESSAGES: Int = 2

/**
 * The session fields `formatSessionFull` / `formatSessionHeader` read
 * (web `Session`): id, project path, title and the display label of the
 * session's agent flavor.
 */
data class VoiceContextSession(
    val id: String,
    val projectPath: String? = null,
    /** `hasSessionTitleSignal ? getSessionTitle(session) : null` — the web only prints a real title. */
    val title: String? = null,
    /** `getAgentLabel(session)`: a known flavor's label, else [DEFAULT_VOICE_AGENT_LABEL]. */
    val agentLabel: String = DEFAULT_VOICE_AGENT_LABEL,
)

/** One entry of `agentState.requests` as the voice context sees it. */
data class VoiceContextPermissionRequest(
    val requestId: String,
    /** `request.tool ?? 'unknown'` (web `formatPermissionRequest`'s `toolName`). */
    val toolName: String,
    /** `request.arguments` — `null` when the hub sent none (`<tool_args>undefined</tool_args>`). */
    val arguments: JsonElement? = null,
)

/**
 * Everything `voiceHooks` reads for one session: the header fields, the
 * messages of the loaded window and the pending requests (web
 * `registerVoiceHooksStore`'s `getSession` + `getMessages`).
 */
data class VoiceSessionContext(
    val session: VoiceContextSession,
    val messages: List<DecryptedMessage> = emptyList(),
    val pendingRequests: List<VoiceContextPermissionRequest> = emptyList(),
    /** `session.thinking` — the ready edge is `true → false`. */
    val thinking: Boolean = false,
)

/** Web `SessionVoiceContextPlan`: the bootstrap plus the deferred history chunks. */
data class VoiceSessionContextPlan(
    val bootstrap: String,
    val streamChunks: List<String>,
    val truncated: Boolean,
    val totalMessages: Int,
    val messagesInBootstrap: Int,
    val messagesStreamed: Int,
    val notice: String?,
)

/**
 * What the transport sends right after the handshake, in order: the older
 * history chunks, the bootstrap, one line per pending permission request and
 * — when the agent is idle — the ready line (web `prepareVoiceSession` plus
 * the pending / ready context the hooks would have pushed).
 */
data class VoiceConnectContext(
    val streamChunks: List<String>,
    val bootstrap: String,
    val pendingRequests: List<String>,
    val ready: String?,
) {
    /** The silent context updates, oldest first: history, bootstrap, pending requests, ready. */
    val silentContexts: List<String>
        get() = streamChunks + listOf(bootstrap) + pendingRequests + listOfNotNull(ready)
}

/** One thing that happened between two [VoiceSessionContext] snapshots (web `voiceHooks` calls). */
sealed interface VoiceContextEvent {
    /** Web `onMessages`: these messages are new in the session. */
    data class Messages(val sessionId: String, val messages: List<DecryptedMessage>) : VoiceContextEvent

    /** Web `onPermissionRequested`: one request became pending. */
    data class PermissionRequested(
        val sessionId: String,
        val request: VoiceContextPermissionRequest,
    ) : VoiceContextEvent

    /** Web `onReady`: the agent stopped thinking. */
    data class Ready(val sessionId: String, val lastAssistantText: String?) : VoiceContextEvent
}

/**
 * The strings the model is handed back for a client tool call (web
 * `realtimeClientTools`). `processPermissionRequest`'s schema carries only
 * `decision`, so the request id is resolved here and reported back in the
 * result — the model never has to know it in advance.
 */
object VoiceToolResults {
    /** Web `messageCodingAgent` success. */
    const val MESSAGE_SENT: String = "sent [DO NOT say anything else, simply say 'sent']"

    /** Web `messageCodingAgent` empty / non-string argument. */
    const val INVALID_MESSAGE: String = "error (invalid message parameter)"

    /** Web `messageCodingAgent` send threw. */
    const val SEND_FAILED: String = "error (failed to send message)"

    /** Web `processPermissionRequest` decision that is neither `allow` nor `deny`. */
    const val INVALID_DECISION: String = "error (invalid decision parameter, expected 'allow' or 'deny')"

    /** Web `processPermissionRequest` with an empty `agentState.requests`. */
    const val NO_PENDING_REQUEST: String = "error (no active permission request)"

    /** Web `approve`/`deny` threw. */
    fun permissionFailed(decision: String): String = "error (failed to $decision permission)"

    /**
     * Web `processPermissionRequest` success, carrying the request id the
     * decision went to so the model can talk about the same one.
     */
    fun permissionDone(requestId: String, decision: String): String =
        "done (request_id: $requestId, decision: $decision) [DO NOT say anything else, simply say 'done']"

    fun unknownTool(name: String): String = "error (unknown tool: $name)"
}

/** The web's `formatMessage` / `formatHistory` / … — see the module KDoc. */
object VoiceContextFormatters {

    /** `getAgentLabel`: a known flavor's display label, else "coding agent". */
    fun agentLabel(flavor: String?): String =
        if (AgentFlavor.isKnown(flavor)) Flavors.label(flavor) else DEFAULT_VOICE_AGENT_LABEL

    /** Web `formatPlainText`. */
    private fun plainText(role: String?, text: String, agentLabel: String): String =
        if (role == "assistant") {
            "$agentLabel: \n<text>$text</text>"
        } else {
            "User sent message: \n<text>$text</text>"
        }

    /**
     * Web `formatPermissionRequest`: a pending request in the shape the model
     * reads, `<request_id>` included so it can name the one it decided.
     */
    fun permissionRequest(
        sessionId: String,
        requestId: String,
        toolName: String,
        toolArguments: JsonElement?,
        agentLabel: String,
    ): String = buildString {
        append(agentLabel).append(" is requesting permission to use ").append(toolName)
        append(" (session ").append(sessionId).append("):\n")
        append("<request_id>").append(requestId).append("</request_id>\n")
        append("<tool_name>").append(toolName).append("</tool_name>\n")
        // `JSON.stringify(undefined)` → "undefined"; `JSON.stringify(null)` → "null".
        append("<tool_args>").append(toolArguments?.toString() ?: "undefined").append("</tool_args>")
    }

    /** Web `formatReadyEvent`: the agent finished, with its last words when it has them. */
    fun readyEvent(sessionId: String, lastAssistantText: String? = null): String {
        val trimmed = lastAssistantText?.trim()
        if (!trimmed.isNullOrEmpty()) {
            return "The coding agent finished working in session: $sessionId. " +
                "Summarize this for the human immediately:\n<text>$trimmed</text>"
        }
        return "The coding agent finished working in session: $sessionId. " +
            "Use the latest agent message already present in context and summarize it for the human immediately."
    }

    /** Web `formatSessionHeader` (`voiceContextPlan.ts`) — the first line of the connect bootstrap. */
    fun sessionHeader(session: VoiceContextSession): String {
        val lines = listOfNotNull(
            "THIS IS AN ACTIVE SESSION.",
            "# Session ID: ${session.id}",
            session.projectPath?.takeIf { it.isNotBlank() }?.let { "# Project path: $it" },
            session.title?.takeIf { it.isNotBlank() }?.let { "# Session summary:\n$it" },
        )
        return lines.joinToString("\n\n")
    }

    /**
     * Web `formatMessage`: one message, or `null` when it has nothing
     * speakable (`null` on a non-speakable codex payload, on an empty text and
     * on content that is neither text, an array nor a codex message).
     */
    fun message(message: DecryptedMessage, agentLabel: String): String? {
        val (wrappedRole, wrappedContent) = unwrapRoleWrappedContent(message.content)
        val (roleOverride, content) = unwrapOutputContent(wrappedContent)
        val role = roleOverride ?: wrappedRole

        if (isNonSpeakableAgentPayload(wrappedContent) || isNonSpeakableAgentPayload(content)) return null

        val speakable = if (content !is JsonArray) extractSpeakableFromContent(content) else null
        if (speakable != null) {
            return plainText(if (role == "user") "user" else "assistant", speakable, agentLabel)
        }

        val items = content as? JsonArray ?: return null
        val lines = mutableListOf<String>()
        val hasToolUse = items.any { itemType(it) == "tool_use" }
        val isAssistant = when {
            role == "assistant" -> true
            role == "user" -> false
            // `hasToolUse || content.some(item => item.type === 'text' && content.length === 1 === false)`
            else -> hasToolUse || (items.size != 1 && items.any { itemType(it) == "text" })
        }

        for (item in items) {
            val obj = item as? JsonObject ?: continue
            when (obj["type"].asString()) {
                "text" -> {
                    val text = obj["text"].asString() ?: ""
                    if (text.isNotEmpty()) {
                        lines += plainText(if (isAssistant) "assistant" else "user", text, agentLabel)
                    }
                }
                // `VOICE_CONFIG.DISABLE_TOOL_CALLS` is false and `LIMITED_TOOL_CALLS` is
                // true on the web: the tool's name, never its arguments.
                "tool_use" -> {
                    val name = obj["name"].asString()?.takeIf { it.isNotEmpty() } ?: "unknown"
                    lines += "$agentLabel is using $name"
                }
            }
        }

        if (lines.isEmpty()) return null
        return lines.joinToString("\n\n")
    }

    /** Web `extractSpeakableFromContent`. */
    private fun extractSpeakableFromContent(content: JsonElement?): String? {
        when (content) {
            null, JsonNull -> return null
            is JsonPrimitive -> {
                if (!content.isString) return null
                val text = content.content
                return text.trim().takeIf { it.isNotEmpty() }
            }
            is JsonObject -> {
                if (content["type"].asString() == "text") {
                    val text = content["text"].asString() ?: ""
                    return text.trim().takeIf { it.isNotEmpty() }
                }
                // Codex / stream-json agent messages: { type: 'codex', data: { type: 'message', message: '...' } }
                if (content["type"].asString() == "codex") {
                    val data = content["data"] as? JsonObject ?: return null
                    if (data["type"].asString() == "message") {
                        val text = data["message"].asString() ?: ""
                        return text.trim().takeIf { it.isNotEmpty() }
                    }
                }
                return null
            }
            is JsonArray -> {
                val parts = content.mapNotNull { item ->
                    val obj = item as? JsonObject ?: return@mapNotNull null
                    if (obj["type"].asString() != "text") return@mapNotNull null
                    obj["text"].asString()?.trim()?.takeIf { it.isNotEmpty() }
                }
                if (parts.isEmpty()) return null
                return parts.joinToString("\n\n")
            }
        }
    }

    /** Web `isNonSpeakableAgentPayload`: codex runtime events carry no words for the human. */
    private fun isNonSpeakableAgentPayload(content: JsonElement?): Boolean {
        val obj = content as? JsonObject ?: return false
        if (obj["type"].asString() != "codex") return false
        val data = obj["data"] as? JsonObject ?: return false
        return when (data["type"].asString()) {
            "ready", "tool-call", "tool-call-result", "event" -> true
            else -> false
        }
    }

    /** Web `unwrapRoleWrappedContent`: the `{ role, content }` envelope, and its normalized role. */
    private fun unwrapRoleWrappedContent(content: JsonElement): Pair<String?, JsonElement> {
        val record = unwrapRoleWrappedRecordEnvelope(content) ?: return null to content
        return normalizeRole(record["role"].asString()) to (record["content"] ?: JsonNull)
    }

    /**
     * Web `unwrapOutputContent`: a `{ type: 'output', data: { type, message } }`
     * wrapper carries the real message content and its role.
     */
    private fun unwrapOutputContent(content: JsonElement): Pair<String?, JsonElement> {
        val obj = content as? JsonObject ?: return null to content
        if (obj["type"].asString() != "output") return null to content
        val data = obj["data"] as? JsonObject ?: return null to content
        if (data["type"].asString() == null) return null to content
        val message = data["message"] as? JsonObject ?: return null to content
        val messageContent = message["content"] ?: return null to content
        val roleOverride = when (data["type"].asString()) {
            "assistant" -> "assistant"
            "user" -> "user"
            else -> null
        }
        return roleOverride to messageContent
    }

    private fun normalizeRole(role: String?): String? = when (role) {
        "agent", "assistant" -> "assistant"
        "user" -> "user"
        else -> null
    }

    /** `unwrapRoleWrappedRecordEnvelope` (`shared/src/messages.ts`). */
    private fun unwrapRoleWrappedRecordEnvelope(value: JsonElement): JsonObject? {
        if (isRoleWrappedRecord(value)) return value as JsonObject
        val obj = value as? JsonObject ?: return null
        (obj["message"] as? JsonObject)?.let { if (isRoleWrappedRecord(it)) return it }
        (obj["data"] as? JsonObject)?.let { data ->
            (data["message"] as? JsonObject)?.let { if (isRoleWrappedRecord(it)) return it }
        }
        (obj["payload"] as? JsonObject)?.let { payload ->
            (payload["message"] as? JsonObject)?.let { if (isRoleWrappedRecord(it)) return it }
        }
        return null
    }

    private fun isRoleWrappedRecord(value: JsonElement?): Boolean {
        val obj = value as? JsonObject ?: return false
        return obj["role"].asString() != null && obj.containsKey("content")
    }

    private fun itemType(element: JsonElement): String? = (element as? JsonObject)?.get("type").asString()

    /** `formatNewMessages`: the messages that arrived, prefixed with their session. */
    fun newMessages(sessionId: String, messages: List<DecryptedMessage>, agentLabel: String): String? {
        val formatted = messages
            .sortedBy { it.seq ?: 0L }
            .mapNotNull { message(it, agentLabel) }
        if (formatted.isEmpty()) return null
        return "New messages in session: $sessionId\n\n" + formatted.joinToString("\n\n")
    }

    /** `formatHistory`: the last [VOICE_MAX_HISTORY_MESSAGES] messages the model can hear about. */
    fun history(sessionId: String, messages: List<DecryptedMessage>, agentLabel: String): String {
        val capped = if (VOICE_MAX_HISTORY_MESSAGES > 0) {
            messages.takeLast(VOICE_MAX_HISTORY_MESSAGES)
        } else {
            messages
        }
        val formatted = capped.mapNotNull { message(it, agentLabel) }
        return "History of messages in session: $sessionId\n\n" + formatted.joinToString("\n\n")
    }

    /** `formatSessionFull`: header + the whole (capped) history — what `reportSession` pushes. */
    fun sessionFull(
        session: VoiceContextSession,
        messages: List<DecryptedMessage>,
        agentLabel: String,
    ): String {
        val lines = mutableListOf<String>()
        lines += "# Session ID: ${session.id}"
        // The web prints `undefined` for a session without a path; matched on purpose.
        lines += "# Project path: ${session.projectPath ?: "undefined"}"
        val title = session.title?.takeIf { it.isNotBlank() }
        if (title != null) {
            lines += "# Session summary:\n$title"
            lines += "## Session Summary"
            lines += title
            lines += ""
        }
        lines += "## Our interaction history so far"
        lines += ""
        lines += history(session.id, messages, agentLabel)
        return lines.joinToString("\n\n")
    }

    /** `extractLastAssistantSpeakable`: the agent's last words, newest first, skipping user rows. */
    fun lastAssistantSpeakable(messages: List<DecryptedMessage>): String? {
        val sorted = messages.sortedBy { it.seq ?: 0L }
        for (i in sorted.indices.reversed()) {
            val message = sorted[i]
            val (wrappedRole, wrappedContent) = unwrapRoleWrappedContent(message.content)
            val (roleOverride, content) = unwrapOutputContent(wrappedContent)
            val role = roleOverride ?: wrappedRole
            if (role == "user") continue
            if (isNonSpeakableAgentPayload(wrappedContent) || isNonSpeakableAgentPayload(content)) continue
            extractSpeakableFromContent(content)?.let { return it }
        }
        return null
    }

    /** `buildSessionVoiceContextPlan`: bootstrap (header + recent messages) + the deferred chunks. */
    fun sessionPlan(
        session: VoiceContextSession,
        messages: List<DecryptedMessage>,
        agentLabel: String = session.agentLabel,
    ): VoiceSessionContextPlan {
        val sorted = messages.sortedBy { it.seq ?: 0L }
        val capped = if (VOICE_MAX_HISTORY_MESSAGES > 0) {
            sorted.takeLast(VOICE_MAX_HISTORY_MESSAGES)
        } else {
            sorted
        }
        val formatted = capped.mapNotNull { message(it, agentLabel) }
        val recentCount = minOf(VOICE_BOOTSTRAP_RECENT_MESSAGES, formatted.size)
        val bootstrapMessages = formatted.takeLast(recentCount)
        val streamMessages = if (recentCount == 0) formatted else formatted.dropLast(recentCount)

        val header = sessionHeader(session)
        val withRecent = if (bootstrapMessages.isEmpty()) {
            header
        } else {
            header + "\n\n## Recent messages\n\n" + bootstrapMessages.joinToString("\n\n")
        }
        val bootstrap = truncateUtf8ByteLength(withRecent, ELEVENLABS_WEBRTC_CONTEXT_MAX_BYTES)

        val streamChunks = chunkTextByBytes(
            streamMessages.map { "[Session history]\n$it" },
            VOICE_CONTEXT_STREAM_CHUNK_MAX_BYTES,
        )

        val truncated = bootstrap.length < withRecent.length ||
            streamMessages.size < formatted.size - recentCount

        var notice: String? = null
        if (streamChunks.isNotEmpty()) {
            notice = "Streaming ${streamChunks.size} context update(s) after connect " +
                "(${streamMessages.size} older messages)."
        }
        if (truncated) {
            notice = listOfNotNull(notice, "Some session context was shortened to fit voice wire limits.")
                .joinToString(" ")
        }

        return VoiceSessionContextPlan(
            bootstrap = bootstrap,
            streamChunks = streamChunks,
            truncated = truncated,
            totalMessages = formatted.size,
            messagesInBootstrap = bootstrapMessages.size,
            messagesStreamed = streamMessages.size,
            notice = notice,
        )
    }

    /** Web `chunkTextByBytes` (`voiceContextPlan.ts`). */
    private fun chunkTextByBytes(parts: List<String>, maxBytes: Int): List<String> {
        val chunks = mutableListOf<String>()
        var current = ""

        fun flush() {
            if (current.isNotBlank()) {
                chunks += current.trim()
                current = ""
            }
        }

        for (part in parts) {
            val candidate = if (current.isEmpty()) part else "$current\n\n$part"
            if (utf8ByteLength(candidate) <= maxBytes) {
                current = candidate
                continue
            }
            flush()
            if (utf8ByteLength(part) <= maxBytes) {
                current = part
            } else {
                chunks += truncateUtf8ByteLength(part, maxBytes)
            }
        }
        flush()
        return chunks
    }

    /**
     * What the transport sends once the handshake completed: the deferred
     * history, the bootstrap, one line per pending request, and the ready line
     * when the agent is idle. All of it is silent context — speaking is the
     * opener's job.
     */
    fun connectContext(context: VoiceSessionContext): VoiceConnectContext {
        val agentLabel = context.session.agentLabel
        val plan = sessionPlan(context.session, context.messages, agentLabel)
        val pending = context.pendingRequests.map { request ->
            permissionRequest(
                sessionId = context.session.id,
                requestId = request.requestId,
                toolName = request.toolName,
                toolArguments = request.arguments,
                agentLabel = agentLabel,
            )
        }
        val ready = if (context.thinking) {
            null
        } else {
            readyEvent(context.session.id, lastAssistantSpeakable(context.messages))
        }
        return VoiceConnectContext(
            streamChunks = plan.streamChunks,
            bootstrap = plan.bootstrap,
            pendingRequests = pending,
            ready = ready,
        )
    }
}

/** `typeof value === 'string'` on the wire (numbers and booleans are not text here). */
private fun JsonElement?.asString(): String? = (this as? JsonPrimitive)?.takeIf { it.isString }?.content

/**
 * Turns successive [VoiceSessionContext] snapshots into the events the web's
 * `voiceHooks` fire — the diffing the web does in React effects
 * (`SessionChat.tsx`: new message ids, new request ids, thinking → idle).
 *
 * Sessions are compared by id: a snapshot for another session re-primes
 * instead of reporting its whole history as new.
 */
class VoiceContextTracker {

    private var sessionId: String? = null
    private var messageIds: Set<String> = emptySet()
    private var requestIds: Set<String> = emptySet()
    private var thinking: Boolean = false

    /** Forget everything (web `voiceHooks.onVoiceStopped`). */
    fun reset() {
        sessionId = null
        messageIds = emptySet()
        requestIds = emptySet()
        thinking = false
    }

    /**
     * Take [context] as already reported — the connect bootstrap carried it —
     * and report nothing.
     */
    fun prime(context: VoiceSessionContext) {
        sessionId = context.session.id
        messageIds = context.messages.mapTo(LinkedHashSet()) { it.id }
        requestIds = context.pendingRequests.mapTo(LinkedHashSet()) { it.requestId }
        thinking = context.thinking
    }

    /** What changed since the last [prime] / [diff]; report them, then send them. */
    fun diff(context: VoiceSessionContext): List<VoiceContextEvent> {
        if (sessionId != context.session.id) {
            prime(context)
            return emptyList()
        }
        val events = mutableListOf<VoiceContextEvent>()
        val sessionId = context.session.id

        // Web `prevIds` → current ids: a row that drops out of the window and
        // comes back is reported again, exactly like the web's id diff.
        val previousIds = messageIds
        val newMessages = context.messages.filter { it.id !in previousIds }
        messageIds = context.messages.mapTo(LinkedHashSet()) { it.id }
        if (newMessages.isNotEmpty()) events += VoiceContextEvent.Messages(sessionId, newMessages)

        val previousRequests = requestIds
        requestIds = context.pendingRequests.mapTo(LinkedHashSet()) { it.requestId }
        for (request in context.pendingRequests) {
            if (request.requestId !in previousRequests) {
                events += VoiceContextEvent.PermissionRequested(sessionId, request)
            }
        }

        val wasThinking = thinking
        thinking = context.thinking
        if (wasThinking && !context.thinking) {
            events += VoiceContextEvent.Ready(sessionId, VoiceContextFormatters.lastAssistantSpeakable(context.messages))
        }

        return events
    }
}