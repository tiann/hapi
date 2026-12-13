package app.hapi.companion.feature.settings

import app.hapi.data.api.ApiError
import app.hapi.data.auth.HubRegistry
import app.hapi.data.auth.JwtPeek
import app.hapi.protocol.wire.HubHealthResponse
import app.hapi.protocol.wire.FeaturesResponse
import app.hapi.protocol.wire.UpdateFeaturesRequest
import app.hapi.companion.ui.theme.ColorThemePreset
import app.hapi.protocol.wire.HubSettings
import app.hapi.protocol.wire.UpdateHubSettingsRequest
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

/** General settings hub probe (`GET /health`). */
sealed interface HubInfoState {
    data object Loading : HubInfoState
    data class Loaded(val health: HubHealthResponse) : HubInfoState
    data class Failed(val message: String?) : HubInfoState
}

/**
 * Owner-only hub settings (`GET/PUT /api/hub-settings`, the web general
 * page's switches). Absent until the owner check resolves; Failed hides the
 * sections (web renders nothing when the query has no data).
 */
sealed interface HubSettingsState {
    data object Loading : HubSettingsState
    data class Loaded(val settings: HubSettings) : HubSettingsState
    data class Failed(val message: String?) : HubSettingsState
}

/** [FeaturesResponse] as the General page holds it (web `useFeatures`). */
sealed interface HubFeaturesState {
    data object Loading : HubFeaturesState
    data class Loaded(val features: FeaturesResponse) : HubFeaturesState
    data class Failed(val message: String?) : HubFeaturesState
}

/**
 * Settings-home state: appearance + language prefs (DataStore-backed), the
 * owner gate, and the Hub health probe. Plain constructor for JVM tests;
 * Navigation hosts it behind a per-hub lifecycle holder. The hub directory
 * passes [probeHealth] = false — it needs only the owner gate, so opening the
 * hub itself fires no `/health` request (the General subpage's holder does).
 */
data class CursorRetrySetting(val enabled: Boolean? = null, val pending: Boolean = false, val error: String? = null)

class SettingsViewModel(
    private val themePrefs: ThemePrefs,
    private val languagePrefs: LanguagePrefs,
    /** Active hub origin, shown in About. */
    val hubUrl: String,
    /** Current JWT for the active hub (blocking-safe: called on a worker). */
    private val authValueProvider: suspend () -> String?,
    private val fetchHealth: suspend () -> HubHealthResponse,
    /** Owner-only `GET /api/hub-settings`; fetched once the owner check passes. */
    private val fetchHubSettings: suspend () -> HubSettings,
    /** Owner-only `PUT /api/hub-settings`. */
    private val putHubSettings: suspend (UpdateHubSettingsRequest) -> HubSettings,
    private val scope: CoroutineScope,
    /** Kick off the Hub health probe eagerly (default) or skip it. */
    probeHealth: Boolean = true,
    private val fetchCursorRetry: (suspend () -> Boolean?)? = null,
    private val updateCursorRetry: (suspend (Boolean) -> Boolean?)? = null,
    /** `GET /api/features` — the GitHub PR awareness; null where there is none to ask. */
    private val fetchFeatures: (suspend () -> FeaturesResponse)? = null,
    /** `PATCH /api/features`. */
    private val patchFeatures: (suspend (UpdateFeaturesRequest) -> FeaturesResponse)? = null,
    /** Ordered fallback origins configured for this hub (OPT-20). */
    fallbackUrlsFlow: Flow<List<String>> = flowOf(emptyList()),
    /** Currently active transport origin reported by `HubEndpointRouter` (OPT-20). */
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

    private val mutableHubSettings = MutableStateFlow<HubSettingsState?>(null)

    /** Null until the owner check resolves; sections render only when [HubSettingsState.Loaded]. */
    val hubSettings: StateFlow<HubSettingsState?> = mutableHubSettings.asStateFlow()

    /** Last save failure, for a snackbar; null clears on the next success. */
    val hubSettingsSaveError = MutableStateFlow<String?>(null)

    private val mutableHubFeatures = MutableStateFlow<HubFeaturesState?>(null)

    /** The hub's features, once the owner check passes; null before that or where there is none to ask. */
    val hubFeatures: StateFlow<HubFeaturesState?> = mutableHubFeatures.asStateFlow()

    /** The GitHub PR awareness switch is out with a change. */
    val githubPrAwarenessPending = MutableStateFlow(false)

    /** Why the last change to the GitHub PR awareness failed; null clears on the next success. */
    val githubPrAwarenessError = MutableStateFlow<String?>(null)

    @Volatile private var hubSettingsMutationInFlight = false
    private val retrySetting = MutableStateFlow(CursorRetrySetting())
    val cursorRetry: StateFlow<CursorRetrySetting> = retrySetting.asStateFlow()

    init {
        scope.launch {
            mutableIsOwner.value = isOwnerNamespace(runCatching { authValueProvider() }.getOrNull())
            if (probeHealth && mutableIsOwner.value) refreshCursorRetry()
        }
        if (probeHealth) {
            scope.launch { loadHubInfo() }
        }
        scope.launch {
            if (isOwner.value) loadHubSettings() else mutableIsOwner.collect { owner ->
                if (owner && mutableHubSettings.value == null) loadHubSettings()
            }
        }
        scope.launch {
            if (isOwner.value) loadHubFeatures() else mutableIsOwner.collect { owner ->
                if (owner && mutableHubFeatures.value == null) loadHubFeatures()
            }
        }
    }

    /**
     * The hub's GitHub PR awareness, on or off (web `usePatchFeatures`). Success replaces the features
     * with the hub's answer and clears the error; failure keeps the last known value and surfaces the
     * message under the switch. One change at a time: a second tap while one is out is dropped.
     */
    fun setGithubPrAwareness(enabled: Boolean) {
        val patch = patchFeatures ?: return
        if (!mutableIsOwner.value || githubPrAwarenessPending.value) return
        githubPrAwarenessPending.value = true
        scope.launch {
            try {
                mutableHubFeatures.value = HubFeaturesState.Loaded(patch(UpdateFeaturesRequest(enabled)))
                githubPrAwarenessError.value = null
            } catch (c: CancellationException) {
                throw c
            } catch (e: Exception) {
                githubPrAwarenessError.value = e.message ?: e.javaClass.simpleName
            } finally {
                githubPrAwarenessPending.value = false
            }
        }
    }

    private suspend fun loadHubFeatures() {
        val fetch = fetchFeatures ?: return
        mutableHubFeatures.value = HubFeaturesState.Loading
        mutableHubFeatures.value = try {
            HubFeaturesState.Loaded(fetch())
        } catch (c: CancellationException) {
            throw c
        } catch (e: Exception) {
            HubFeaturesState.Failed(e.message)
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

    /**
     * PUT a patch (web: one mutation at a time — a second toggle while a
     * save is running is dropped, matching `if (isPending) return`).
     * Success updates the loaded state and clears the error; failure keeps
     * the last loaded values and surfaces the message.
     */
    fun updateHubSettings(patch: UpdateHubSettingsRequest) {
        if (hubSettingsMutationInFlight) return
        hubSettingsMutationInFlight = true
        scope.launch {
            try {
                val saved = putHubSettings(patch)
                mutableHubSettings.value = HubSettingsState.Loaded(saved)
                hubSettingsSaveError.value = null
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                hubSettingsSaveError.value = e.message ?: e.javaClass.simpleName
            } finally {
                hubSettingsMutationInFlight = false
            }
        }
    }

    private suspend fun loadHubSettings() {
        mutableHubSettings.value = HubSettingsState.Loading
        mutableHubSettings.value = try {
            HubSettingsState.Loaded(fetchHubSettings())
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            HubSettingsState.Failed(e.message)
        }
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
