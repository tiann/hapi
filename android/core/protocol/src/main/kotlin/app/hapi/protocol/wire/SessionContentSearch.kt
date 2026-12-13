package app.hapi.protocol.wire

import kotlinx.serialization.Serializable

/** Message-level search hit (`shared/src/apiTypes.ts`). */
@Serializable
data class SessionContentMatch(
    val messageId: String,
    /** `'user'` | `'assistant'`. */
    val role: String,
    val seq: Long,
    val createdAt: Long,
    val snippet: String,
    val truncated: Boolean,
)

/** Newest matching message for one session in the scoped search. */
@Serializable
data class SessionContentSearchResult(
    val session: SessionSummary,
    val match: SessionContentMatch,
)

@Serializable
data class SessionContentSearchResponse(
    val results: List<SessionContentSearchResult>,
    /** The index may omit some content; this is not a pagination flag. */
    val hasPotentiallyIncompleteResults: Boolean,
)

@Serializable
data class SessionContentMatchesResponse(
    val matches: List<SessionContentMatch>,
    /** Can exceed [matches].size when the response is capped; there is no search cursor. */
    val total: Int,
    /** The index may omit some content; this is not a pagination flag. */
    val hasPotentiallyIncompleteResults: Boolean,
)

/** `POST /api/sessions/content-search` — the scope is explicit, including when empty. */
@Serializable
data class SessionContentSearchRequest(
    val query: String,
    val limit: Int,
    val sessionIds: List<String>,
)
