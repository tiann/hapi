package app.hapi.companion.feature.settings

import app.hapi.data.api.ApiError
import app.hapi.data.auth.HubRegistry
import app.hapi.data.auth.JwtPeek
import app.hapi.protocol.wire.HubHealthResponse
import app.hapi.protocol.wire.HubSettingsResponse
import app.hapi.companion.ui.theme.ColorThemePreset
import kotlin.coroutines.cancellation.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharingStarted
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.flowOf
import kotlinx.coroutines.flow.stateIn
import kotlinx.coroutines.launch

/** Namespace whose JWT belongs to the hub owner (usage/storage visible). */
const val OWNER_NAMESPACE: String = "default"

/**
 * Owner gate for the usage/storage entries: peeks the (unverified) `ns` claim
 * — the web twin is `getNamespaceFromToken(token) === 'default'`
 * (`SettingsNav.tsx`). Fails closed: no JWT / undecodable / missing claim all
 * hide the owner-only rows; the endpoints' own 403 stays the real enforcement.
 */
fun isOwnerNamespace(jwt: String?): Boolean =
    jwt != null && JwtPeek.peek(jwt)?.ns == OWNER_NAMESPACE

/** About-section hub probe (`GET /health`). */
sealed interface HubInfoState {
    data object Loading : HubInfoState
    data class Loaded(val health: HubHealthResponse) : HubInfoState
    data class Failed(val message: String?) : HubInfoState
}

/**
 * Settings-home state: appearance + language prefs (DataStore-backed), the
 * owner gate, and the About hub probe. Plain constructor for JVM tests;
 * Navigation hosts it behind a per-hub lifecycle holder. The hub directory
 * passes [probeHealth] = false — it needs only the owner gate, so opening the
 * hub itself fires no `/health` request (the General subpage's holder does).
 */
data class CursorRetrySetting(val enabled: Boolean? = null, val pending: Boolean = false, val error: String? = null)

/** Hub-wide `followUpDefault` (`"steer"` / `"queue"`); [value] null ⇒ not advertised (older hub) or not loaded. */
data class FollowUpDefaultSetting(val value: String? = null, val pending: Boolean = false, val error: String? = null)

/** Which session-summary switch is being written; each is its own one-field PUT. */
enum class SessionSummaryField { CONTRACT }

/**
 * The hub's two session-summary switches (web Settings → General). `known`
 * is false until the hub has answered (or after it refused): the section
 * renders only when the values are known — web renders nothing while its
 * query has no data.
 */
data class SessionSummaryState(
    val contract: Boolean? = null,
    val inChat: Boolean? = null,
    val pending: Boolean = false,
    val error: String? = null,
) {
    val known: Boolean get() = contract != null && inChat != null

    fun checked(field: SessionSummaryField): Boolean? = when (field) {
        SessionSummaryField.CONTRACT -> contract
    }
}

/** The summary view of one hub-settings response (both switches absent on an older hub). */
private fun HubSettingsResponse?.toSummaryState(error: String? = null): SessionSummaryState? =
    this?.let {
        SessionSummaryState(
            contract = it.sessionSummaryContract,
            inChat = it.sessionSummaryInChat,
            error = error,
        )
    }

class SettingsViewModel(
    private val themePrefs: ThemePrefs,
    private val languagePrefs: LanguagePrefs,
    /** Active hub origin, shown in About. */
    val hubUrl: String,
    /** Current JWT for the active hub (blocking-safe: called on a worker). */
    private val currentJwt: suspend () -> String?,
    private val fetchHealth: suspend () -> HubHealthResponse,
    private val scope: CoroutineScope,
    /** Kick off the About hub probe eagerly (default) or skip it. */
    probeHealth: Boolean = true,
    private val fetchCursorRetry: (suspend () -> Boolean?)? = null,
    private val updateCursorRetry: (suspend (Boolean) -> Boolean?)? = null,
    private val fetchFollowUpDefault: (suspend () -> String?)? = null,
    private val updateFollowUpDefault: (suspend (String) -> String?)? = null,
    /** `GET /api/hub-settings`; fetched once the owner check passes. */
    private val fetchSessionSummaries: (suspend () -> HubSettingsResponse?)? = null,
    /** `PUT /api/hub-settings {sessionSummaryContract}` — one field per request (hub contract). */
    private val setSummaryContract: (suspend (Boolean) -> HubSettingsResponse?)? = null,
    /** Ordered fallback origins configured for this hub. */
    fallbackUrlsFlow: Flow<List<String>> = flowOf(emptyList()),
    /** Currently active transport origin reported by `HubEndpointRouter`. */
    activeBaseUrlFlow: Flow<String> = flowOf(hubUrl),
    /** Persists updated fallback URLs for this hub; null hides the edit row. */
    private val saveFallbackUrls: (suspend (List<String>) -> Unit)? = null,
) {

    val fallbackUrls: StateFlow<List<String>> = fallbackUrlsFlow
        .stateIn(scope, SharingStarted.Eagerly, emptyList())

    val activeBaseUrl: StateFlow<String> = activeBaseUrlFlow
        .stateIn(scope, SharingStarted.Eagerly, hubUrl)

    val canEditFallbackUrls: Boolean = saveFallbackUrls != null

    val themeSettings: StateFlow<ThemeSettings> = themePrefs.settings
        .stateIn(scope, SharingStarted.Eagerly, ThemeSettings())

    val language: StateFlow<AppLanguage> = languagePrefs.language
        .stateIn(scope, SharingStarted.Eagerly, AppLanguage.SYSTEM)

    private val mutableIsOwner = MutableStateFlow(false)

    /** True when the active hub's JWT namespace is [OWNER_NAMESPACE]. */
    val isOwner: StateFlow<Boolean> = mutableIsOwner.asStateFlow()

    private val mutableHubInfo = MutableStateFlow<HubInfoState>(HubInfoState.Loading)

    val hubInfo: StateFlow<HubInfoState> = mutableHubInfo.asStateFlow()

    private val retrySetting = MutableStateFlow(CursorRetrySetting())
    val cursorRetry: StateFlow<CursorRetrySetting> = retrySetting.asStateFlow()

    private val followUpSetting = MutableStateFlow(FollowUpDefaultSetting())
    val followUpDefault: StateFlow<FollowUpDefaultSetting> = followUpSetting.asStateFlow()

    private val mutableSessionSummaries = MutableStateFlow(SessionSummaryState())
    /** The two session-summary switches; `enabled == null` hides the section (web: no data). */
    val sessionSummaries: StateFlow<SessionSummaryState> = mutableSessionSummaries.asStateFlow()

    init {
        scope.launch {
            mutableIsOwner.value = isOwnerNamespace(runCatching { currentJwt() }.getOrNull())
            if (probeHealth && mutableIsOwner.value) {
                refreshCursorRetry()
                refreshSessionSummaries()
                // Best-effort: a failed read (or an older hub) leaves the row hidden.
                followUpSetting.value = FollowUpDefaultSetting(runCatching { fetchFollowUpDefault?.invoke() }.getOrNull())
            }
        }
        if (probeHealth) {
            scope.launch { loadHubInfo() }
        }
    }

    fun refreshCursorRetry() {
        val fetch = fetchCursorRetry ?: return
        if (!mutableIsOwner.value) return
        val previous = retrySetting.value
        if (previous.pending || !retrySetting.compareAndSet(previous, previous.copy(pending = true))) return
        scope.launch { runRetryRequest { fetch() } }
    }

    fun setCursorRetry(enabled: Boolean) {
        val update = updateCursorRetry ?: return
        val previous = retrySetting.value
        if (!mutableIsOwner.value || previous.enabled == null || previous.enabled == enabled || previous.pending) return
        if (!retrySetting.compareAndSet(previous, previous.copy(pending = true))) return
        scope.launch { runRetryRequest(reconcileFailure = true) { update(enabled) } }
    }

    /** Owner-only write; a failure re-reads the hub value and shows the error. */
    fun setFollowUpDefault(value: String) {
        val update = updateFollowUpDefault ?: return
        val previous = followUpSetting.value
        if (!mutableIsOwner.value || previous.value == null || previous.value == value || previous.pending) return
        followUpSetting.value = previous.copy(pending = true, error = null)
        scope.launch {
            followUpSetting.value = try {
                FollowUpDefaultSetting(value = update(value))
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (error: Exception) {
                // The hub may have applied the write before the response was lost.
                val confirmed = try {
                    fetchFollowUpDefault?.invoke()
                } catch (cancelled: CancellationException) {
                    throw cancelled
                } catch (_: Exception) {
                    null
                }
                previous.copy(value = confirmed ?: previous.value, pending = false, error = error.message.orEmpty())
            }
        }
    }

    private suspend fun runRetryRequest(reconcileFailure: Boolean = false, request: suspend () -> Boolean?) {
        retrySetting.value = try {
            CursorRetrySetting(enabled = request())
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (error: Exception) {
            if (error is ApiError && (error.status == 403 || error.status == 404)) CursorRetrySetting()
            else {
                val confirmed = if (reconcileFailure) {
                    try {
                        fetchCursorRetry?.invoke()
                    } catch (cancelled: CancellationException) {
                        throw cancelled
                    } catch (_: Exception) {
                        null
                    }
                } else null
                CursorRetrySetting(enabled = confirmed, error = error.message.orEmpty())
            }
        }
    }

    fun setThemeMode(mode: ThemeMode) {
        scope.launch { themePrefs.setMode(mode) }
    }

    fun setDynamicColor(enabled: Boolean) {
        scope.launch { themePrefs.setDynamicColor(enabled) }
    }

    fun setPreset(preset: ColorThemePreset) {
        scope.launch { themePrefs.setPreset(preset) }
    }

    fun setLanguage(language: AppLanguage) {
        scope.launch { languagePrefs.setLanguage(language) }
    }

    fun retryHubInfo() {
        mutableHubInfo.value = HubInfoState.Loading
        scope.launch { loadHubInfo() }
    }

    /** Parses comma-separated fallback URLs and persists them for this hub. */
    fun updateFallbackUrlsInput(rawInput: String) {
        val saver = saveFallbackUrls ?: return
        val parsed = HubRegistry.parseFallbackUrlsInput(rawInput)
        scope.launch { saver(parsed) }
    }

    /** Owner-gated `GET /api/hub-settings`; one request in flight at a time. */
    fun refreshSessionSummaries() {
        val fetch = fetchSessionSummaries ?: return
        if (!mutableIsOwner.value) return
        val previous = mutableSessionSummaries.value
        if (previous.pending || !mutableSessionSummaries.compareAndSet(previous, previous.copy(pending = true))) return
        scope.launch { runSummaryRequest { fetch() } }
    }

    /**
     * `PUT /api/hub-settings` with exactly one field — the hub rejects more
     * ("Update one hub setting per request"). Same contract as
     * [setCursorRetry]: one request in flight at a time, a no-op while the
     * hub's values are unknown, and a failed save keeps the last confirmed
     * values.
     *
     * Only the emit switch is exposed: web's "Show status summaries in chat"
     * has no Android counterpart (the transcript never reads
     * `sessionSummaryInChat`), so it is decoded but not written from here.
     */
    fun setSessionSummary(field: SessionSummaryField, enabled: Boolean) {
        val update = when (field) {
            SessionSummaryField.CONTRACT -> setSummaryContract
        } ?: return
        val previous = mutableSessionSummaries.value
        if (!mutableIsOwner.value || !previous.known || previous.checked(field) == enabled || previous.pending) return
        if (!mutableSessionSummaries.compareAndSet(previous, previous.copy(pending = true))) return
        scope.launch { runSummaryRequest(reconcileFailure = true) { update(enabled) } }
    }

    private suspend fun runSummaryRequest(reconcileFailure: Boolean = false, request: suspend () -> HubSettingsResponse?) {
        val confirmed: HubSettingsResponse? = try {
            request()
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (error: Exception) {
            if (error is ApiError && (error.status == 403 || error.status == 404)) {
                // Not this hub's owner (any more) or an older hub: hide the
                // section instead of showing switches that cannot work.
                mutableSessionSummaries.value = SessionSummaryState()
                return
            }
            // Like the Cursor switch: a failed save re-reads the hub so the
            // switches show what is actually set, then says why the save failed.
            val fresh: HubSettingsResponse? = if (reconcileFailure) {
                try {
                    fetchSessionSummaries?.invoke()
                } catch (cancelled: CancellationException) {
                    throw cancelled
                } catch (_: Exception) {
                    null
                }
            } else null
            mutableSessionSummaries.value = fresh.toSummaryState(error = error.message.orEmpty())
                ?: SessionSummaryState(error = error.message.orEmpty())
            return
        }
        mutableSessionSummaries.value = confirmed.toSummaryState() ?: SessionSummaryState()
    }

    private suspend fun loadHubInfo() {
        mutableHubInfo.value = try {
            HubInfoState.Loaded(fetchHealth())
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            HubInfoState.Failed(e.message)
        }
    }
}
