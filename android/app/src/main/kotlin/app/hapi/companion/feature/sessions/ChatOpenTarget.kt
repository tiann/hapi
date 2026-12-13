package app.hapi.companion.feature.sessions

/** Optional one-shot destination within a chat. Search hits need both message fields. */
data class ChatOpenTarget(
    val messageId: String? = null,
    val messageQuery: String? = null,
    val pendingRequestId: String? = null,
) {
    internal fun normalized(): ChatOpenTarget? {
        val id = messageId?.trim()?.takeIf { it.isNotEmpty() }
        val query = messageQuery?.trim()?.takeIf { it.isNotEmpty() }
        val requestId = pendingRequestId?.trim()?.takeIf { it.isNotEmpty() }
        return when {
            id != null && query != null -> ChatOpenTarget(id, query, requestId)
            requestId != null -> ChatOpenTarget(pendingRequestId = requestId)
            else -> null
        }
    }
}
