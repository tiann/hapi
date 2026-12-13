package app.hapi.companion.feature.sessions

import app.hapi.data.api.HapiApi
import app.hapi.protocol.wire.SessionContentSearchResponse
import app.hapi.protocol.wire.SessionContentSearchResult
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext

/**
 * Transport seam over `POST /api/sessions/content-search`
 * (`HapiApi.searchSessionContent`) — the ViewModel's tests fake this, and
 * Navigation wires the hub API for production.
 */
fun interface SessionContentSearchGateway {
    /**
     * @param query the normalized (trimmed, lower-cased) query.
     * @param limit the request bound (`min(100, max(50, scope))`, web
     *   `SessionList.tsx`).
     * @param sessionIds the already-filtered candidate scope — Android
     *   always sends a scope (audit 1 P0: the request range is filtered
     *   first so a full-scope search cannot eat the right hits).
     */
    suspend fun search(query: String, limit: Int, sessionIds: List<String>): SessionContentSearchResponse
}

/**
 * Production gateway. The response body is read and decoded inside the API,
 * off Main (52nd-batch rule); cancellation of the caller closes the socket.
 */
class ApiSessionContentSearchGateway(private val api: HapiApi) : SessionContentSearchGateway {
    override suspend fun search(query: String, limit: Int, sessionIds: List<String>): SessionContentSearchResponse =
        withContext(Dispatchers.IO) { api.searchSessionContent(query, limit, sessionIds) }
}

/** Search-box scope (web `searchMode`): session metadata, or message content. */
enum class SessionSearchMode { METADATA, CONTENT }

/**
 * Message-content search state (web's `contentSearchResponse` +
 * `contentSearchLoading` + `contentSearchError`, as one distinguishable
 * shape). One state per query, exactly as the web effect leaves it:
 * blank text or the metadata scope → [Idle]; under the code-point floor →
 * [TooShort]; the debounce window or an in-flight request → [Loading] (the
 * web turns loading on for the whole window, so no previous target stays
 * clickable); a transport failure → [Error], which is distinct from an
 * empty [Ready] (audit 3); settled hits → [Ready].
 */
sealed interface ContentSearchState {
    /** No content query: blank text, or the metadata scope. */
    data object Idle : ContentSearchState

    /** Query shorter than [CONTENT_SEARCH_MIN_QUERY_CODE_POINTS]. */
    data object TooShort : ContentSearchState

    /** Debounce window or in-flight request. */
    data object Loading : ContentSearchState

    /** Transport failure; the next debounce window retries, as on web. */
    data object Error : ContentSearchState

    /**
     * Settled results — the newest hit per session in the requested scope
     * ([SessionContentSearchResult]) — together with the exact query that
     * produced them. The pairing is atomic: while a new query is still
     * settling, a stale [Ready] can meet the new box text in the uiState
     * combine for one emission, and the rows must still carry the query
     * their hits actually answer (web rides the live text there and gets
     * the same transient; the bound key is simply correct). Not a
     * pagination state: there is no search cursor, and
     * [hasPotentiallyIncompleteResults] says the index itself may have
     * omitted content.
     */
    data class Ready(
        val results: List<SessionContentSearchResult>,
        val hasPotentiallyIncompleteResults: Boolean,
        /** The normalized query this response answered. */
        val query: String,
    ) : ContentSearchState
}

/**
 * One row's content hit, carried so the row can show its snippet (and, in
 * the b version, jump to `messageId` with `messageQuery`).
 */
data class ContentHitUi(
    val messageId: String,
    val messageQuery: String,
    val snippet: String,
    val truncated: Boolean,
)

/** Web debounce before a content-search request fires (`SessionList.tsx`). */
const val CONTENT_SEARCH_DEBOUNCE_MS: Long = 180

/** Web `MIN_CONTENT_SEARCH_QUERY_LENGTH`, counted in code points. */
const val CONTENT_SEARCH_MIN_QUERY_CODE_POINTS: Int = 2

private const val CONTENT_SEARCH_LIMIT_FLOOR: Int = 50
private const val CONTENT_SEARCH_LIMIT_CEILING: Int = 100

/** Web `normalizeSearch`: trim + lower-case is the query's canonical form. */
fun normalizeContentSearchQuery(query: String): String = query.trim().lowercase()

/** Web `Math.min(100, Math.max(50, candidateCount))`. */
internal fun contentSearchLimit(candidateCount: Int): Int =
    minOf(CONTENT_SEARCH_LIMIT_CEILING, maxOf(CONTENT_SEARCH_LIMIT_FLOOR, candidateCount))

/** Web `contentSearchActive`: the content scope with non-blank text. */
fun isContentSearchActive(mode: SessionSearchMode, query: String): Boolean =
    mode == SessionSearchMode.CONTENT && query.isNotBlank()
