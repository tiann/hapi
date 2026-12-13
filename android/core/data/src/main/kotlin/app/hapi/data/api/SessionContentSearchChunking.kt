package app.hapi.data.api

import app.hapi.protocol.wire.HapiJson
import app.hapi.protocol.wire.SessionContentSearchResponse
import app.hapi.protocol.wire.SessionContentSearchResult
import kotlinx.serialization.encodeToString

/** Scoped-search batching and ordering as in `web/src/api/client.ts`. */
internal object SessionContentSearchChunking {
    // Leave room for the query, limit and the rest of the body under the hub's request cap.
    const val SCOPE_CHUNK_BYTES = 192 * 1024

    private val resultOrder = compareByDescending<SessionContentSearchResult> { it.session.updatedAt }
        .thenByDescending { it.match.seq }
        .thenByDescending { it.match.createdAt }
        .thenBy { it.session.id }

    fun chunkSessionIds(sessionIds: List<String>): List<List<String>> {
        val chunks = mutableListOf<List<String>>()
        var current = mutableListOf<String>()
        var bytes = 2 // []
        for (id in sessionIds) {
            val itemBytes = HapiJson.encodeToString(id).encodeToByteArray().size
            if (current.isNotEmpty() && bytes + 1 + itemBytes > SCOPE_CHUNK_BYTES) {
                chunks += current
                current = mutableListOf()
                bytes = 2
            }
            if (current.isNotEmpty()) bytes++ // comma
            current += id
            bytes += itemBytes
        }
        if (current.isNotEmpty()) chunks += current
        return chunks
    }

    fun merge(responses: List<SessionContentSearchResponse>, limit: Int): SessionContentSearchResponse =
        SessionContentSearchResponse(
            results = responses.flatMap { it.results }.sortedWith(resultOrder).take(limit),
            hasPotentiallyIncompleteResults = responses.any { it.hasPotentiallyIncompleteResults },
        )
}
