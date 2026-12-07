package app.hapi.data

import app.hapi.data.api.HapiApi
import app.hapi.data.auth.AuthEvents
import app.hapi.data.auth.AuthInterceptor
import app.hapi.data.auth.CredentialStore
import app.hapi.data.auth.HubUrls
import app.hapi.data.auth.TokenAuthenticator
import app.hapi.data.net.EndpointRewriteInterceptor
import app.hapi.data.net.HubEndpointRouter
import app.hapi.data.net.Ipv4PreferredDns
import java.io.Closeable
import java.io.File
import java.util.concurrent.TimeUnit
import okhttp3.Cache
import okhttp3.Dispatcher
import okhttp3.Dns
import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrl
import okhttp3.OkHttpClient

/**
 * Everything needed to talk to one paired hub, built from plain constructors
 * (no DI framework — `:app`'s AppGraph instantiates one per hub and swaps on
 * active-hub change).
 *
 * Wiring: a base OkHttp client (timeouts only) → [TokenAuthenticator] does
 * `POST /api/auth` on it → the API client layers `AuthInterceptor` (attach
 * JWT) + the authenticator (silent 401 re-auth) on top → [HapiApi] gets the
 * API client, an image variant with a 256 MB disk [Cache] (the hub's
 * generated images are immutable + ETagged), and the bare client for
 * auth/health. All clients share one dispatcher and connection pool.
 *
 * The SSE engine (B-M1c) plugs in beside [api]: it should call
 * [ensureFreshToken] before (re)connecting, since SSE authenticates only at
 * connect time.
 */
class HubSession internal constructor(
    baseUrl: HttpUrl,
    credentialStore: CredentialStore,
    authEvents: AuthEvents? = null,
    /** Directory for the generated-image disk cache; null disables caching (tests). */
    imageCacheDir: File? = null,
    imageCacheMaxBytes: Long = DEFAULT_IMAGE_CACHE_BYTES,
    /** Optional multi-URL failover router; rewrites requests targeting [baseUrl] transparently. */
    val endpointRouter: HubEndpointRouter? = null,
    dns: Dns = Ipv4PreferredDns.INSTANCE,
) : Closeable {
    /** Public production entry point: cleartext hub origins are rejected. */
    constructor(
        hubUrl: String,
        credentialStore: CredentialStore,
        authEvents: AuthEvents? = null,
        imageCacheDir: File? = null,
        imageCacheMaxBytes: Long = DEFAULT_IMAGE_CACHE_BYTES,
        endpointRouter: HubEndpointRouter? = null,
        dns: Dns = Ipv4PreferredDns.INSTANCE,
    ) : this(
        baseUrl = requireHttpsBaseUrl(hubUrl),
        credentialStore = credentialStore,
        authEvents = authEvents,
        imageCacheDir = imageCacheDir,
        imageCacheMaxBytes = imageCacheMaxBytes,
        endpointRouter = endpointRouter,
        dns = dns,
    )

    private val baseUrl: HttpUrl = baseUrl.newBuilder()
        .encodedPath("/")
        .query(null)
        .fragment(null)
        .build()

    /** Normalized hub origin. */
    val hubUrl: String = this.baseUrl.toString().removeSuffix("/")

    private val apiDispatcher: Dispatcher = Dispatcher().apply {
        maxRequestsPerHost = API_MAX_REQUESTS_PER_HOST
    }

    /**
     * Separate dispatcher for Coil / generated-media fetches so opening a
     * session with 5+ images never saturates the API concurrency budget and
     * stalls message sends, approvals, or stop requests.
     */
    private val imageDispatcher: Dispatcher = Dispatcher()

    private fun isHubOrigin(url: HttpUrl): Boolean =
        endpointRouter?.isAllowedOrigin(url) ?: HubEndpointRouter.sameOrigin(baseUrl, url)

    private val baseClient: OkHttpClient = OkHttpClient.Builder()
        .dispatcher(apiDispatcher)
        .dns(dns)
        .followSslRedirects(false)
        .apply {
            if (endpointRouter != null) {
                addInterceptor(EndpointRewriteInterceptor(this@HubSession.baseUrl, endpointRouter))
            }
        }
        .connectTimeout(CONNECT_TIMEOUT_SECONDS, TimeUnit.SECONDS)
        // Reads must outlive the hub's 30 s RPC-relay timeout so RPC-wrapped
        // endpoints fail with the hub's JSON envelope, not a client timeout.
        .readTimeout(READ_TIMEOUT_SECONDS, TimeUnit.SECONDS)
        .writeTimeout(WRITE_TIMEOUT_SECONDS, TimeUnit.SECONDS)
        // HTTP/2 PING keep-alive prevents mobile 4G/5G NATs (60–120 s idle
        // timeout) from silently dropping idle pooled TCP sockets.
        .pingInterval(PING_INTERVAL_SECONDS, TimeUnit.SECONDS)
        .build()

    /**
     * Auth/health client that never follows HTTP redirects so `POST /api/auth`
     * (carrying the durable access token or passkey session in its body) can
     * never be redirected to a third-party host or captive portal.
     */
    private val authClient: OkHttpClient = baseClient.newBuilder()
        .followRedirects(false)
        .followSslRedirects(false)
        .build()

    /** Exposed for the SSE engine ([ensureFreshToken]) and sign-out cache clearing. */
    val authenticator: TokenAuthenticator = TokenAuthenticator(
        hubUrl = this.hubUrl,
        credentialStore = credentialStore,
        authClient = authClient,
        authEvents = authEvents,
        isAllowedOrigin = ::isHubOrigin,
    )

    internal val apiClient: OkHttpClient = baseClient.newBuilder()
        .addInterceptor(AuthInterceptor(authenticator::currentJwt, ::isHubOrigin))
        .authenticator(authenticator)
        .build()

    private val imageCache: Cache? = imageCacheDir?.let { Cache(it, imageCacheMaxBytes) }

    /**
     * Authed client with the generated-image disk cache and its own
     * [Dispatcher]. Public so `:app` can hand it to an image-loading pipeline
     * (Coil) — `/generated-images/:id` URLs then load with the JWT attached
     * and hit the shared ETag cache without competing with REST API slots.
     */
    val imageClient: OkHttpClient = apiClient.newBuilder()
        .dispatcher(imageDispatcher)
        .apply { imageCache?.let { cache(it) } }
        .build()

    val api: HapiApi = HapiApi(
        baseUrl = baseUrl,
        client = apiClient,
        imageClient = imageClient,
        authClient = authClient,
    )

    /**
     * Proactively refreshes the JWT when < 10 min of lifetime remains
     * (SSE pre-connect). Returns the JWT to use, or null when refresh failed.
     */
    suspend fun ensureFreshToken(): String? = authenticator.ensureFreshToken()

    /**
     * Evicts idle pooled TCP/HTTP2 connections (called on network change/loss
     * and when returning from extended backgrounding so subsequent requests
     * never hit zombie sockets tied to an expired NAT mapping or old interface).
     */
    fun evictConnections() {
        baseClient.connectionPool.evictAll()
    }

    /** Cancels in-flight calls and releases pooled resources. */
    override fun close() {
        apiDispatcher.cancelAll()
        apiDispatcher.executorService.shutdown()
        imageDispatcher.cancelAll()
        imageDispatcher.executorService.shutdown()
        baseClient.connectionPool.evictAll()
        imageCache?.close()
    }

    companion object {
        /** 256 MB, per the generated-image caching guidance in rest.md. */
        const val DEFAULT_IMAGE_CACHE_BYTES: Long = 256L * 1024 * 1024
        internal const val API_MAX_REQUESTS_PER_HOST = 16
        internal const val PING_INTERVAL_SECONDS = 20L
        private const val CONNECT_TIMEOUT_SECONDS = 10L
        private const val READ_TIMEOUT_SECONDS = 60L
        private const val WRITE_TIMEOUT_SECONDS = 60L

        private fun requireHttpsBaseUrl(raw: String): HttpUrl = HubUrls.normalize(raw)
            ?.toHttpUrl()
            ?: throw IllegalArgumentException("Invalid HTTPS hub URL: $raw")
    }
}
