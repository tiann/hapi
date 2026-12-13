package app.hapi.data.auth

import okhttp3.HttpUrl
import okhttp3.Interceptor
import okhttp3.Response

/**
 * Adds `Authorization: Bearer <jwt>` to hub-origin requests on the hub client
 * (`docs/api/client-contract/auth.md#sending-the-token`).
 *
 * Requests whose origin is not permitted by [isAllowedOrigin] (e.g., third-party
 * URLs fetched through a shared image pipeline) pass through without attaching
 * the hub's JWT.
 *
 * No header is added when no JWT is known yet (fresh pairing before the first
 * exchange) — the resulting middleware 401 flows into [TokenAuthenticator],
 * which performs the exchange and retries. Requests that already carry an
 * `Authorization` header (an authenticator retry) pass through untouched.
 */
class AuthInterceptor(
    private val jwtProvider: () -> String?,
    private val isAllowedOrigin: (HttpUrl) -> Boolean = { true },
) : Interceptor {

    override fun intercept(chain: Interceptor.Chain): Response {
        val request = chain.request()
        if (!isAllowedOrigin(request.url)) return chain.proceed(request)
        if (request.header("Authorization") != null) return chain.proceed(request)
        val jwt = jwtProvider() ?: return chain.proceed(request)
        return chain.proceed(
            request.newBuilder().header("Authorization", "Bearer $jwt").build()
        )
    }
}
