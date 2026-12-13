package app.hapi.companion.feature.sessions

import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.datastore.core.DataStore
import androidx.datastore.preferences.core.MutablePreferences
import androidx.datastore.preferences.core.Preferences
import androidx.datastore.preferences.core.booleanPreferencesKey
import androidx.datastore.preferences.core.edit
import androidx.datastore.preferences.core.emptyPreferences
import java.io.IOException
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.catch
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch

/**
 * The features that advertise themselves on first sight (web `useFue`,
 * `web/src/lib/use-fue.ts`): a pulsing dot on the affordance, then — once it
 * is used — one explainer that the operator dismisses; acknowledged is
 * forever (until storage is cleared).
 *
 * The ids are the web's own feature ids, and [storageKey] is the whole
 * localStorage key the web writes (`'1'` once acknowledged, absent otherwise),
 * so a settings backup carries a dismissed explainer across clients instead of
 * showing it again on the other one.
 */
enum class FueFeature(val storageKey: String) {
    /** The session list's sort & filter button — web `SessionListViewMenu.tsx`. */
    SESSION_LIST_VIEW_MENU("hapi.fue.v1.session-list-view-menu"),

    /** The search field's scope endcap — web `SessionList.tsx:1028`. */
    SESSION_LIST_SEARCH_SCOPE("hapi.fue.v1.session-list-search-scope"),

    /**
     * The composer's `@`-mention support — web `HappyComposer.tsx:718`. The
     * explainer is the composer's own (the affordance is the field), so it is
     * engaged as soon as the composer is live, as on the web.
     */
    RICH_COMPOSER_MENTIONS("hapi.fue.v1.rich-composer-mentions"),

    /**
     * The composer's scratchlist mode switch — web `ComposerButtons.tsx:440`.
     * Its badge and the entry counter share one corner and never show
     * together: the operator is being told what the feature is, *or* how many
     * drafts are stashed (web `FueDot`'s doc comment).
     */
    SCRATCHLIST_TOGGLE("hapi.fue.v1.scratchlist-toggle"),

    /**
     * The composer's terminal entry — web `ComposerButtons.tsx:516`
     * (`TerminalButton`, #2011): the page it opens explains To agent /
     * Selection to agent, so the explainer comes first and the tap that
     * dismisses it is the tap that navigates.
     */
    COMPOSER_TERMINAL_TO_AGENT("hapi.fue.v1.composer-terminal-to-agent"),

    /**
     * The rename dialog's title padlock — web `RenameSessionDialog.tsx:43`:
     * locking a title stops agent activity from renaming it.
     */
    SESSION_TITLE_LOCK("hapi.fue.v1.session-title-lock");

    companion object {
        fun fromStorageKey(key: String): FueFeature? = entries.firstOrNull { it.storageKey == key }
    }
}

/**
 * Web `useFue`'s three states: the badge is drawn for everything but
 * [ACKNOWLEDGED], it pulses only while [UNSEEN], and the explainer is shown
 * while [ENGAGING] — from the first use of the affordance until the operator
 * dismisses it. No timer: reading speed varies.
 */
enum class FueStatus { UNSEEN, ENGAGING, ACKNOWLEDGED }

/**
 * One feature's state on this device: acknowledged beats everything (the web's
 * `dismiss` is terminal and writes the key in the same step), then a live
 * engagement, else unseen.
 */
fun FueFeature.status(acknowledged: Set<FueFeature>, engaging: FueFeature?): FueStatus = when {
    this in acknowledged -> FueStatus.ACKNOWLEDGED
    engaging == this -> FueStatus.ENGAGING
    else -> FueStatus.UNSEEN
}

/**
 * First-sighting acknowledgements (web `useFue`'s `acknowledged` state).
 * Independent of every upstream onboarding: [FueFeature]s name their own
 * features, and nothing else reads these.
 */
interface FuePrefs {
    /** The acknowledged features; emits again on every change (web's storage event twin). */
    val acknowledged: Flow<Set<FueFeature>>

    /** Terminal for [feature]: its dot and its explainer are gone for good. */
    suspend fun acknowledge(feature: FueFeature)
}

/** Pure-state fake for tests and previews. */
class InMemoryFuePrefs(initial: Set<FueFeature> = emptySet()) : FuePrefs {
    private val state = MutableStateFlow(initial)
    override val acknowledged: Flow<Set<FueFeature>> = state
    override suspend fun acknowledge(feature: FueFeature) {
        state.update { it + feature }
    }
}

/**
 * App-wide persistence over the `hapi_prefs` DataStore. An absent key is
 * "unseen" (the web's own encoding: only an acknowledged feature has a value),
 * so a feature reset — or a default that changes — reaches everyone.
 */
class DataStoreFuePrefs(private val dataStore: DataStore<Preferences>) : FuePrefs {

    override val acknowledged: Flow<Set<FueFeature>> = dataStore.data
        .catch { error -> if (error is IOException) emit(emptyPreferences()) else throw error }
        .map(::read)
        .distinctUntilChanged()

    override suspend fun acknowledge(feature: FueFeature) {
        dataStore.edit { prefs -> prefs[key(feature)] = true }
    }

    companion object {
        /** The DataStore key of one feature's acknowledgement. */
        fun key(feature: FueFeature): Preferences.Key<Boolean> = booleanPreferencesKey(feature.storageKey)

        /** Every acknowledged feature in [prefs] (one read for the whole set). */
        fun read(prefs: Preferences): Set<FueFeature> =
            FueFeature.entries.filterTo(LinkedHashSet()) { prefs[key(it)] == true }

        /** Writes the whole set — the settings backup's side (nothing else writes two keys at once). */
        fun write(prefs: MutablePreferences, features: Set<FueFeature>) {
            for (feature in FueFeature.entries) {
                val key = key(feature)
                if (feature in features) prefs[key] = true else prefs.remove(key)
            }
        }
    }
}

/**
 * One feature's first-sighting state as a screen holds it — the native twin of
 * web `useFue`'s return value: [status] to draw the badge and the explainer
 * from, [engage] on the first touch of the affordance, and [acknowledge] from
 * the explainer's "Got it"/✕.
 */
data class FueState(
    val feature: FueFeature,
    val status: FueStatus,
    val engage: () -> Unit,
    val acknowledge: () -> Unit,
)

/**
 * Collects [prefs] into [FueState] for one [feature]. [prefs] null (tests and
 * previews without an app graph) is [FueStatus.ACKNOWLEDGED]: there is nowhere
 * to remember a dismissal, so a badge there would be one the operator can
 * never put down — the composer's and the padlock's badges are simply not
 * drawn.
 *
 * Terminal, as on the web: [FueState.acknowledge] writes the store in the same
 * step it hides the explainer, and no timer dismisses anything — reading speed
 * varies.
 *
 * An engagement asked for before the store's first read (a composer that
 * engages on mount, on a feature the operator acknowledged long ago) waits for
 * it: the explainer never flashes over a feature that is already dismissed.
 */
@Composable
fun rememberFue(feature: FueFeature, prefs: FuePrefs?): FueState {
    var acknowledged by remember(prefs) { mutableStateOf(emptySet<FueFeature>()) }
    var requested by remember(feature) { mutableStateOf(false) }
    // A host with no store is "loaded" at once: there is nothing to read.
    var loaded by remember(prefs) { mutableStateOf(prefs == null) }
    val scope = rememberCoroutineScope()
    LaunchedEffect(prefs) {
        val store = prefs ?: return@LaunchedEffect
        store.acknowledged.collect { known ->
            acknowledged = known
            loaded = true
        }
    }
    val engaging = requested && loaded
    val status = if (prefs == null) {
        FueStatus.ACKNOWLEDGED
    } else {
        feature.status(acknowledged, if (engaging) feature else null)
    }
    return FueState(
        feature = feature,
        status = status,
        // First touch only: an acknowledgement is terminal, and a second touch
        // while the explainer shows changes nothing.
        engage = { if (!engaging && feature !in acknowledged) requested = true },
        acknowledge = {
            requested = false
            prefs?.let { store -> scope.launch { store.acknowledge(feature) } }
        },
    )
}
