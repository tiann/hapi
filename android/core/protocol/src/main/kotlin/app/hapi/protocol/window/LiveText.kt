package app.hapi.protocol.window

import app.hapi.protocol.chat.AGENT_MESSAGE_PAYLOAD_TYPE
import app.hapi.protocol.chat.AgentReasoningBlock
import app.hapi.protocol.chat.AgentTextBlock
import app.hapi.protocol.chat.VisibleChatBlock
import app.hapi.protocol.chat.unwrapRoleWrappedRecordEnvelope
import app.hapi.protocol.wire.LiveTextKind
import app.hapi.protocol.wire.SyncEvent
import app.hapi.protocol.wire.arrayOrNull
import app.hapi.protocol.wire.objOrNull
import app.hapi.protocol.wire.stringOrNull
import kotlinx.serialization.json.JsonElement

/** One answer or reasoning block the agent is still writing. */
data class LiveTextStream(
    val id: String,
    val kind: LiveTextKind,
    val text: String,
    /** Length received on this connection. After a reconnect [text] is longer until the hub has sent the old part again. */
    val received: Int = text.length,
    val isStale: Boolean = false,
) {
    /** The stream as a transcript block, under the stream's id. */
    fun toBlock(): VisibleChatBlock = when (kind) {
        LiveTextKind.Text ->
            AgentTextBlock(id = id, localId = null, createdAt = 0, invokedAt = null, text = text, meta = null)
        LiveTextKind.Reasoning ->
            AgentReasoningBlock(id = id, localId = null, createdAt = 0, invokedAt = null, text = text, meta = null)
    }
}

/**
 * The open live streams of one session (`docs/api/client-contract/sse.md`,
 * "Live text"). Never stored: the completed message is the only record.
 */
data class LiveText(val streams: List<LiveTextStream> = emptyList()) {
    fun apply(delta: SyncEvent.MessageDelta): LiveText {
        val index = streams.indexOfFirst { it.id == delta.streamId }
        val current = streams.getOrNull(index)
        if (delta.offset == 0) {
            if (current != null && current.isStale && current.text.startsWith(delta.text)) {
                return replace(index, current.copy(received = delta.text.length, isStale = false))
            }
            val stream = LiveTextStream(delta.streamId, delta.kind, delta.text)
            return if (index < 0) copy(streams = streams + stream) else replace(index, stream)
        }
        if (current == null) return this
        val known = current.received - delta.offset
        // Text is missing: wait for the next full copy.
        if (known < 0) return end(delta.streamId)
        if (known >= delta.text.length) return this
        val new = delta.text.substring(known)
        val text = if (current.text.startsWith(new, current.received)) current.text
            else current.text.substring(0, current.received) + new
        return replace(index, current.copy(text = text, received = current.received + new.length))
    }

    fun end(streamId: String): LiveText = copy(streams = streams.filter { it.id != streamId })

    /**
     * After a reconnect the hub sends every open stream again. Keeping the
     * old text until then avoids a blink; [removeStale] drops the rest.
     */
    fun markStale(): LiveText = copy(streams = streams.map { it.copy(isStale = true) })

    fun removeStale(): LiveText = copy(streams = streams.filterNot { it.isStale })

    /** Streams that [messages] replace, with the id of the message. */
    fun replacements(messages: List<WindowMessage>): Map<String, String> {
        if (streams.isEmpty()) return emptyMap()
        val open = streams.mapTo(HashSet()) { it.id }
        return buildMap {
            for (message in messages) {
                for (id in completedLiveStreamIds(message.wire.content)) if (id in open) put(id, message.id)
            }
        }
    }

    private fun replace(index: Int, stream: LiveTextStream): LiveText =
        copy(streams = streams.toMutableList().also { it[index] = stream })
}

/** Port of `getCompletedLiveStreamIds`: the live streams this message replaces. */
fun completedLiveStreamIds(content: JsonElement?): List<String> {
    val record = unwrapRoleWrappedRecordEnvelope(content)?.takeIf { it.role == "agent" } ?: return emptyList()
    val payload = record.content.objOrNull ?: return emptyList()
    val data = payload["data"].objOrNull ?: return emptyList()
    return when (payload["type"].stringOrNull) {
        "output" -> data["liveStreamIds"].arrayOrNull?.mapNotNull { it.stringOrNull }.orEmpty()
        AGENT_MESSAGE_PAYLOAD_TYPE ->
            if (data["type"].stringOrNull !in setOf("message", "reasoning")) emptyList()
            else listOfNotNull(data["id"].stringOrNull?.takeIf(String::isNotBlank))
        else -> emptyList()
    }
}
