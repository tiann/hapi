package app.hapi.data.net

import app.hapi.data.api.await
import java.io.Closeable
import java.io.IOException
import java.io.InterruptedIOException
import java.net.SocketTimeoutException
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.TimeUnit
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import okhttp3.Call
import okhttp3.EventListener
import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import okhttp3.Interceptor
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response

/**
 * Seamless multi-URL failover router for a single logical hub.
 *
 * All persistence keys (credentials, snapshots, drafts, image cache, navigation
 * identity) stay bound to [primaryUrl] (`HubProfile.id`); only the transport
 * origin switches dynamically between `[primaryUrl] + fallbackUrls` without
 * tearing down `HubGraph` or leaving the active chat screen.
 *
 * Failover rules:
 * - Consecutive network-layer failures / timeouts / gateway errors (502–504)
 *   reaching [failureThreshold] (default 3) rotate to the next endpoint and
 *   invoke [onEndpointChanged] so callers evict connection pools and reconnect
 *   SSE streams.
 * - HTTP 4xx business responses prove the endpoint is reachable and reset the
 *   failure streak rather than triggering failover.
 * - While on a fallback URL, an out-of-band probe hits `primaryUrl + "/health"`
 *   every [failbackIntervalMs] (default 3 min, 5 s timeout); after
 *   [failbackSuccessesRequired] (default 2) consecutive healthy probes, the
 *   router smoothly fails back to [primaryUrl].
 */
class HubEndpointRouter(
    primaryUrl: String,
    fallbackUrls: List<String> = emptyList(),
    private val healthProbe: suspend (String) -> Boolean = { url -> defaultHealthProbe(url) },
    private val scope: CoroutineScope? = null,
    private val failureThreshold: Int = DEFAULT_FAILURE_THRESHOLD,
    private val failbackIntervalMs: Long = DEFAULT_FAILBACK_INTERVAL_MS,
    private val failbackSuccessesRequired: Int = DEFAULT_FAILBACK_SUCCESSES_REQUIRED,
    private val healthProbeTimeoutMs: Long = DEFAULT_HEALTH_PROBE_TIMEOUT_MS,
    private val onEndpointChanged: (String) -> Unit = {},
) : Closeable {

    val primaryUrl: String = normalizeOrigin(primaryUrl)?.toString()?.removeSuffix("/")
        ?: primaryUrl.trim().trimEnd('/')

    private val lock = Any()
    private var endpoints: List<String> = buildEndpoints(this.primaryUrl, fallbackUrls)
    private var endpointOrigins: List<HttpUrl> = endpoints.mapNotNull { it.toHttpUrlOrNull() }
    private var activeIndex: Int = 0
    private var consecutiveFailures: Int = 0
    private var primaryHealthyStreak: Int = 0
    private var failbackJob: Job? = null
    private var foreground: Boolean = true
    private var closed: Boolean = false

    private val _activeBaseUrl = MutableStateFlow(this.primaryUrl)

    /** Currently active transport origin (always normalized without trailing slash). */
    val activeBaseUrl: StateFlow<String> = _activeBaseUrl.asStateFlow()

    val currentBaseUrl: String get() = _activeBaseUrl.value

    val isOnFallback: Boolean get() = currentBaseUrl != primaryUrl

    fun currentEndpoints(): List<String> = synchronized(lock) { endpoints }

    /**
     * Returns true iff [url] matches the scheme/host/port of [primaryUrl] or one
     * of this profile's configured fallback origins. Used to keep bearer JWTs
     * and silent 401 re-auth strictly bound to this hub profile.
     */
    fun isAllowedOrigin(url: HttpUrl): Boolean = synchronized(lock) {
        endpointOrigins.any { sameOrigin(it, url) }
    }

    /**
     * Dynamically updates the fallback URL list (e.g., after editing in Settings)
     * without recreating `HubGraph`. If the currently active fallback was removed,
     * switches back to [primaryUrl].
     */
    fun updateFallbacks(fallbackUrls: List<String>) {
        var switchedTo: String? = null
        synchronized(lock) {
            if (closed) return
            val current = endpoints[activeIndex]
            val nextEndpoints = buildEndpoints(primaryUrl, fallbackUrls)
            endpoints = nextEndpoints
            endpointOrigins = nextEndpoints.mapNotNull { it.toHttpUrlOrNull() }
            val preservedIndex = nextEndpoints.indexOf(current)
            if (preservedIndex >= 0) {
                activeIndex = preservedIndex
            } else {
                activeIndex = 0
                consecutiveFailures = 0
                primaryHealthyStreak = 0
                _activeBaseUrl.value = primaryUrl
                cancelFailbackLocked()
                switchedTo = primaryUrl
            }
            if (activeIndex > 0) {
                startFailbackLoopLocked()
            } else {
                cancelFailbackLocked()
            }
        }
        switchedTo?.let(onEndpointChanged)
    }

    /** Pauses out-of-band primary health probes while backgrounded; resumes on foreground. */
    fun setForeground(isForeground: Boolean) {
        synchronized(lock) {
            if (closed || foreground == isForeground) return
            foreground = isForeground
            if (!foreground) {
                cancelFailbackLocked()
            } else if (activeIndex > 0) {
                startFailbackLoopLocked()
            }
        }
    }

    /** Resets the consecutive-failure counter for [endpointUrl] when it is active. */
    fun recordSuccess(endpointUrl: String = currentBaseUrl) {
        val normalized = endpointUrl.trimEnd('/')
        synchronized(lock) {
            if (closed) return
            if (endpoints[activeIndex] == normalized) {
                consecutiveFailures = 0
            }
        }
    }

    /**
     * Records an HTTP status code observed from [endpointUrl].
     * 4xx business errors and 2xx/3xx prove endpoint reachability (reset streak);
     * 502/503/504 gateway failures count toward failover.
     */
    fun recordHttpResponse(statusCode: Int, endpointUrl: String = currentBaseUrl): Boolean {
        return if (statusCode in GATEWAY_FAILURE_CODES) {
            recordNetworkFailure(endpointUrl)
        } else {
            recordSuccess(endpointUrl)
            false
        }
    }

    /**
     * Records a network-layer failure (DNS, connect/read timeout, TCP reset,
     * TLS failure, or gateway 502–504) for [endpointUrl]. Returns `true` if
     * this failure triggered a failover rotation to the next endpoint.
     */
    fun recordNetworkFailure(endpointUrl: String = currentBaseUrl): Boolean {
        val normalized = endpointUrl.trimEnd('/')
        var switchedTo: String? = null
        synchronized(lock) {
            if (closed) return false
            if (endpoints[activeIndex] != normalized) return false
            if (endpoints.size <= 1) return false
            consecutiveFailures += 1
            if (consecutiveFailures < failureThreshold) return false
            activeIndex = (activeIndex + 1) % endpoints.size
            consecutiveFailures = 0
            primaryHealthyStreak = 0
            val nextUrl = endpoints[activeIndex]
            _activeBaseUrl.value = nextUrl
            switchedTo = nextUrl
            if (activeIndex > 0) {
                startFailbackLoopLocked()
            } else {
                cancelFailbackLocked()
            }
        }
        switchedTo?.let(onEndpointChanged)
        return switchedTo != null
    }

    /**
     * Performs a single out-of-band health probe against [primaryUrl].
     * When on a fallback URL, [failbackSuccessesRequired] consecutive healthy
     * probes smoothly fail back to [primaryUrl]. Returns `true` if the probe
     * succeeded.
     */
    suspend fun probePrimaryOnce(): Boolean {
        val shouldProbe = synchronized(lock) { !closed && activeIndex > 0 }
        if (!shouldProbe) return false
        val healthy = try {
            withTimeoutOrNull(healthProbeTimeoutMs) { healthProbe(primaryUrl) } == true
        } catch (cancellation: CancellationException) {
            throw cancellation
        } catch (_: Throwable) {
            false
        }
        var switchedBackToPrimary = false
        synchronized(lock) {
            if (closed || activeIndex == 0) return healthy
            if (healthy) {
                primaryHealthyStreak += 1
                if (primaryHealthyStreak >= failbackSuccessesRequired) {
                    activeIndex = 0
                    consecutiveFailures = 0
                    primaryHealthyStreak = 0
                    _activeBaseUrl.value = primaryUrl
                    cancelFailbackLocked()
                    switchedBackToPrimary = true
                }
            } else {
                primaryHealthyStreak = 0
            }
        }
        if (switchedBackToPrimary) {
            onEndpointChanged(primaryUrl)
        }
        return healthy
    }

    /** Clears failure streak on network switch so fresh routes start clean. */
    fun onNetworkRouteChanged() {
        synchronized(lock) {
            if (closed) return
            consecutiveFailures = 0
        }
    }

    override fun close() {
        synchronized(lock) {
            closed = true
            cancelFailbackLocked()
        }
    }

    private fun startFailbackLoopLocked() {
        val targetScope = scope ?: return
        if (!foreground) return
        if (failbackJob?.isActive == true) return
        failbackJob = targetScope.launch {
            while (isActive) {
                delay(failbackIntervalMs)
                if (!isOnFallback) break
                probePrimaryOnce()
            }
        }
    }

    private fun cancelFailbackLocked() {
        failbackJob?.cancel()
        failbackJob = null
    }

    companion object {
        const val DEFAULT_FAILURE_THRESHOLD = 3
        const val DEFAULT_FAILBACK_INTERVAL_MS = 3L * 60_000L
        const val DEFAULT_FAILBACK_SUCCESSES_REQUIRED = 2
        const val DEFAULT_HEALTH_PROBE_TIMEOUT_MS = 5_000L
        private val GATEWAY_FAILURE_CODES = setOf(502, 503, 504)

        internal fun sameOrigin(a: HttpUrl, b: HttpUrl): Boolean =
            a.scheme.equals(b.scheme, ignoreCase = true)
                && a.host.equals(b.host, ignoreCase = true)
                && a.port == b.port

        private fun normalizeOrigin(raw: String): HttpUrl? {
            val parsed = raw.trim().toHttpUrlOrNull() ?: return null
            if (!parsed.scheme.equals("https", ignoreCase = true) && !parsed.scheme.equals("http", ignoreCase = true)) {
                return null
            }
            return parsed.newBuilder()
                .username("")
                .password("")
                .encodedPath("/")
                .query(null)
                .fragment(null)
                .build()
        }

        private fun buildEndpoints(primary: String, fallbacks: List<String>): List<String> {
            val primaryHttp = normalizeOrigin(primary)
            val normalizedPrimary = primaryHttp?.toString()?.removeSuffix("/") ?: primary.trim().trimEnd('/')
            // An HTTPS primary must never downgrade to a cleartext HTTP fallback.
            val requireHttps = primaryHttp?.isHttps ?: normalizedPrimary.startsWith("https://", ignoreCase = true)
            val result = ArrayList<String>(1 + fallbacks.size)
            result.add(normalizedPrimary)
            for (raw in fallbacks) {
                val parsed = normalizeOrigin(raw) ?: continue
                if (requireHttps && !parsed.isHttps) continue
                val origin = parsed.toString().removeSuffix("/")
                if (origin !in result) {
                    result.add(origin)
                }
            }
            return result
        }

        private val defaultProbeClient: OkHttpClient by lazy {
            OkHttpClient.Builder()
                .dns(Ipv4PreferredDns.INSTANCE)
                .followRedirects(false)
                .followSslRedirects(false)
                .connectTimeout(DEFAULT_HEALTH_PROBE_TIMEOUT_MS, TimeUnit.MILLISECONDS)
                .readTimeout(DEFAULT_HEALTH_PROBE_TIMEOUT_MS, TimeUnit.MILLISECONDS)
                .callTimeout(DEFAULT_HEALTH_PROBE_TIMEOUT_MS, TimeUnit.MILLISECONDS)
                .build()
        }

        internal suspend fun defaultHealthProbe(baseUrl: String): Boolean = withContext(Dispatchers.IO) {
            val url = "${baseUrl.trimEnd('/')}/health"
            val request = Request.Builder().url(url).get().build()
            try {
                defaultProbeClient.newCall(request).await().use { response ->
                    response.isSuccessful
                }
            } catch (cancellation: CancellationException) {
                throw cancellation
            } catch (_: Throwable) {
                false
            }
        }
    }
}

/**
 * OkHttp interceptor that dynamically rewrites requests targeting
 * [primaryHttpUrl]'s scheme/host/port to [router]'s current active base URL,
 * and reports transport outcomes back to [router] to drive automatic failover.
 * Install it with [routeThrough]: it is also the client's event listener,
 * because only the final failure tells a call timeout from a cancel.
 */
class EndpointRewriteInterceptor internal constructor(
    private val primaryHttpUrl: HttpUrl,
    private val router: HubEndpointRouter,
) : EventListener(), Interceptor {

    /** Endpoint of each canceled call whose final failure is still to come. */
    private val canceledCalls = ConcurrentHashMap<Call, String>()

    override fun intercept(chain: Interceptor.Chain): Response {
        val original = chain.request()
        val matchesPrimary = sameOrigin(original.url, primaryHttpUrl)
        val activeBase = if (matchesPrimary) router.currentBaseUrl else null
        val activeHttpUrl = activeBase?.toHttpUrlOrNull()

        val requestToSend = if (matchesPrimary && activeHttpUrl != null && !sameOrigin(original.url, activeHttpUrl)) {
            val rewrittenUrl = original.url.newBuilder()
                .scheme(activeHttpUrl.scheme)
                .host(activeHttpUrl.host)
                .port(activeHttpUrl.port)
                .build()
            original.newBuilder().url(rewrittenUrl).build()
        } else {
            original
        }

        return try {
            val response = chain.proceed(requestToSend)
            if (activeBase != null) {
                router.recordHttpResponse(response.code, activeBase)
            }
            response
        } catch (io: IOException) {
            if (activeBase != null) {
                val call = chain.call()
                if (!call.isCanceled()) {
                    router.recordNetworkFailure(activeBase)
                } else if (call.timeout().timeoutNanos() > 0L) {
                    // Without a call timeout this can only be a cancel. OkHttp also
                    // drops the event listener for WebSocket calls, which have none.
                    canceledCalls[call] = activeBase
                }
            }
            throw io
        }
    }

    override fun callFailed(call: Call, ioe: IOException) {
        val endpoint = canceledCalls.remove(call) ?: return
        // OkHttp cancels a call that runs into its callTimeout, and reports it here
        // as "timeout"; a cancel by the caller keeps its own exception.
        if (ioe is InterruptedIOException && ioe !is SocketTimeoutException && ioe.message == "timeout") {
            router.recordNetworkFailure(endpoint)
        }
    }

    private fun sameOrigin(a: HttpUrl, b: HttpUrl): Boolean =
        HubEndpointRouter.sameOrigin(a, b)
}

/** Sends this client's hub requests to [router]'s active endpoint and reports how they went. */
fun OkHttpClient.Builder.routeThrough(router: HubEndpointRouter, primaryHttpUrl: HttpUrl): OkHttpClient.Builder {
    val interceptor = EndpointRewriteInterceptor(primaryHttpUrl, router)
    return addInterceptor(interceptor).eventListener(interceptor)
}
