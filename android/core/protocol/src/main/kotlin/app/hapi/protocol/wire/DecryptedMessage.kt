package app.hapi.protocol.wire

import kotlinx.serialization.KSerializer
import kotlinx.serialization.Serializable
import kotlinx.serialization.SerializationException
import kotlinx.serialization.builtins.serializer
import kotlinx.serialization.descriptors.SerialDescriptor
import kotlinx.serialization.encoding.Decoder
import kotlinx.serialization.encoding.Encoder
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonDecoder
import kotlinx.serialization.json.JsonEncoder
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject

/**
 * First-paint preview truncation metadata (`R3-12`) returned when messages are
 * fetched with `previewMode=1`. Absent / null on full messages and older hubs.
 */
@Serializable
data class TruncatedContentMeta(
    val originalBytes: Long,
    val fields: List<String>,
)

/**
 * One stored chat message as returned by `GET /api/sessions/:id/messages` and
 * the `message-received` SSE event. Mirrors `DecryptedMessageSchema`
 * (`shared/src/schemas.ts`).
 *
 * [content] is the raw role-wrapped envelope — decoding it into renderable
 * blocks is the chat-pipeline milestone (`docs/api/client-contract/messages.md`),
 * not a wire concern.
 *
 * [invokedAt] is tri-state on purpose (`docs/api/client-contract/pagination.md`):
 * explicit `null` = the message is still queued; a number = when the agent
 * consumed it; **absent** = already invoked (pre-V8 hubs omit the field). A
 * plain `Long?` would silently merge "queued" with "legacy invoked", so this
 * class carries a hand-written serializer.
 */
@Serializable(with = DecryptedMessageSerializer::class)
data class DecryptedMessage(
    val id: String,
    val seq: Long? = null,
    val localId: String? = null,
    val content: JsonElement = JsonNull,
    val createdAt: Long,
    val invokedAt: OptionalField<Long?> = OptionalField.Absent,
    val scheduledAt: Long? = null,
    val deliveryState: String? = null,
    /**
     * A live dispatch is still unconfirmed, but is not an invitation to
     * resend (wire `deliveryPending: z.literal(true).optional()`,
     * `shared/src/schemas.ts`). The hub persists `delivery_state =
     * 'dispatching'` and serves the flag on those rows (`hub/src/store/
     * messages.ts`); null on ordinary rows and older hubs. Never `false` on
     * the wire — decoded only when literally true, written only when true.
     */
    val deliveryPending: Boolean? = null,
    val contentRevision: Long? = null,
    /** Server-computed content fingerprint when requested with `withRowHashes=1`. */
    val rowHash: String? = null,
    /** Present when the hub truncated collapsible content under `previewMode=1` (`R3-12`). */
    val truncatedContent: TruncatedContentMeta? = null,
) {
    /** `invokedAt` collapsed to a plain value (both absent and `null` → null). */
    val invokedAtOrNull: Long? get() = invokedAt.valueOrNull()

    /** Display position: `invokedAt ?? createdAt` (see pagination.md "Position key"). */
    val positionAt: Long get() = invokedAtOrNull ?: createdAt
}

internal object DecryptedMessageSerializer : KSerializer<DecryptedMessage> {
    override val descriptor: SerialDescriptor =
        SerialDescriptor("app.hapi.protocol.wire.DecryptedMessage", JsonObject.serializer().descriptor)

    override fun deserialize(decoder: Decoder): DecryptedMessage {
        val input = decoder as? JsonDecoder
            ?: throw SerializationException("DecryptedMessage supports JSON only")
        val obj = input.decodeJsonElement() as? JsonObject
            ?: throw SerializationException("DecryptedMessage must be a JSON object")
        return DecryptedMessage(
            contentRevision = obj["contentRevision"]?.longOrNull,
            id = obj["id"].stringOrNull
                ?: throw SerializationException("DecryptedMessage.id must be a string"),
            seq = obj["seq"].longOrNull,
            localId = obj["localId"].stringOrNull,
            content = obj["content"] ?: JsonNull,
            createdAt = obj["createdAt"].longOrNull
                ?: throw SerializationException("DecryptedMessage.createdAt must be a number"),
            invokedAt = if (obj.containsKey("invokedAt")) {
                OptionalField.Present(obj["invokedAt"].longOrNull)
            } else {
                OptionalField.Absent
            },
            scheduledAt = obj["scheduledAt"].longOrNull,
            deliveryState = obj["deliveryState"].stringOrNull,
            deliveryPending = if (obj["deliveryPending"].boolOrNull == true) true else null,
            rowHash = obj["rowHash"].stringOrNull,
            truncatedContent = parseTruncatedContent(obj["truncatedContent"]),
        )
    }

    private fun parseTruncatedContent(element: JsonElement?): TruncatedContentMeta? {
        val obj = element as? JsonObject ?: return null
        val originalBytes = obj["originalBytes"].longOrNull ?: return null
        if (originalBytes < 0L) return null
        val fieldsArray = obj["fields"] as? JsonArray ?: return null
        val fields = fieldsArray.mapNotNull { it.stringOrNull }
        return TruncatedContentMeta(originalBytes = originalBytes, fields = fields)
    }

    override fun serialize(encoder: Encoder, value: DecryptedMessage) {
        val output = encoder as? JsonEncoder
            ?: throw SerializationException("DecryptedMessage supports JSON only")
        output.encodeJsonElement(buildJsonObject {
            value.contentRevision?.let { put("contentRevision", JsonPrimitive(it)) }
            put("id", JsonPrimitive(value.id))
            put("seq", value.seq?.let(::JsonPrimitive) ?: JsonNull)
            put("localId", value.localId?.let(::JsonPrimitive) ?: JsonNull)
            put("content", value.content)
            put("createdAt", JsonPrimitive(value.createdAt))
            if (value.invokedAt is OptionalField.Present) {
                put("invokedAt", value.invokedAt.value?.let(::JsonPrimitive) ?: JsonNull)
            }
            value.scheduledAt?.let { put("scheduledAt", JsonPrimitive(it)) }
            value.deliveryState?.let { put("deliveryState", JsonPrimitive(it)) }
            if (value.deliveryPending == true) put("deliveryPending", JsonPrimitive(true))
            value.rowHash?.let { put("rowHash", JsonPrimitive(it)) }
            value.truncatedContent?.let { meta ->
                put(
                    "truncatedContent",
                    buildJsonObject {
                        put("originalBytes", JsonPrimitive(meta.originalBytes))
                        put(
                            "fields",
                            buildJsonArray {
                                meta.fields.forEach { add(JsonPrimitive(it)) }
                            },
                        )
                    },
                )
            }
        })
    }
}

/**
 * User-message attachment descriptor (`AttachmentMetadataSchema`). Also the
 * shape sent back in `POST /sessions/:id/messages` bodies.
 */
@Serializable
data class AttachmentMetadata(
    val id: String,
    val filename: String,
    val mimeType: String,
    val size: Long,
    val path: String,
    val previewUrl: String? = null,
    /**
     * The hub holds a preview whose inline base64 it left off this message
     * page (`stripLargeInlineImagePreviews`) — a stored row read back for a
     * retry carries the mark and no [previewUrl]. Never encoded when false
     * (`HapiJson` skips defaults).
     */
    val hasPreview: Boolean = false,
)
