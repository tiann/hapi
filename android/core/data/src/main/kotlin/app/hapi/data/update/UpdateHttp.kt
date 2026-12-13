package app.hapi.data.update

import app.hapi.data.api.await
import java.io.IOException
import kotlin.coroutines.cancellation.CancellationException
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response

/**
 * The one way this package talks to GitHub: a bare GET with the headers the
 * REST API asks for and no credentials at all (the distribution repository is
 * public, and a token in a client binary is a token given away), whose every
 * non-answer becomes an [UpdateFailure] rather than an `IOException` the page
 * would have to interpret.
 */

/** GitHub's REST media type; the version header pins the response shape. */
internal const val GITHUB_ACCEPT: String = "application/vnd.github+json"

/** The pinned REST API revision (`X-GitHub-Api-Version`). */
internal const val GITHUB_API_VERSION: String = "2022-11-28"

/** GitHub's unauthenticated per-IP quota header. */
private const val RATE_LIMIT_REMAINING = "X-RateLimit-Remaining"

/**
 * Classifies a non-2xx answer: `429 Too Many Requests` *is* rate limiting
 * whatever its headers say, and a `403` is rate limiting when GitHub says the
 * quota is spent (header) or its body says so; every other status is kept as it
 * came, because `403` is also what a private or blocked repository answers.
 */
internal fun classifyHttpFailure(status: Int, rateLimitRemaining: String?, body: String): UpdateFailure {
    val spent = rateLimitRemaining?.trim() == "0"
    val mentionsLimit = body.contains("rate limit", ignoreCase = true) ||
        body.contains("secondary rate", ignoreCase = true)
    return when {
        status == 429 -> UpdateFailure.RateLimited
        status == 403 && (spent || mentionsLimit) -> UpdateFailure.RateLimited
        else -> UpdateFailure.Http(status)
    }
}

/** A GET that suspends, and whose failure is already classified. */
internal suspend fun OkHttpClient.get(request: Request): Response =
    try {
        newCall(request).await()
    } catch (cancelled: CancellationException) {
        throw cancelled
    } catch (_: IOException) {
        throw UpdateFailureException(UpdateFailure.Offline)
    }

/**
 * A GET read whole as text. The body read stays inside the classification: a
 * connection dropped halfway through the answer is [UpdateFailure.Offline],
 * not a truncated parse.
 */
internal suspend fun OkHttpClient.fetchText(request: Request): String = get(request).use { response ->
    val text = try {
        response.body?.string().orEmpty()
    } catch (cancelled: CancellationException) {
        throw cancelled
    } catch (_: IOException) {
        throw UpdateFailureException(UpdateFailure.Offline)
    }
    if (!response.isSuccessful) {
        throw UpdateFailureException(
            classifyHttpFailure(response.code, response.header(RATE_LIMIT_REMAINING), text),
        )
    }
    text
}
