package app.hapi.companion.feature.settings

import androidx.annotation.StringRes
import app.hapi.companion.R
import app.hapi.companion.Routes
import app.hapi.protocol.wire.Machine
import app.hapi.protocol.wire.ModelCatalogStatusResponse
import app.hapi.protocol.wire.SqliteStorageUsageResponse
import app.hapi.protocol.wire.UsageSummaryResponse
import kotlin.coroutines.cancellation.CancellationException
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch

/**
 * Inputs to hub-row visibility gates. Today only the owner gate
 * (`ns === 'default'`, the web twin of `OWNER_ONLY_CATEGORIES` in
 * `SettingsNav.tsx`); extend this class — not the entry shape — when a future
 * category needs more context (e.g. a feature flag).
 */
data class SettingsHubState(val isOwner: Boolean)

/**
 * One settings-hub row: a category destination. Rows render in list order as
 * a title and a one-line summary (the web's `SettingsNav`; no icons);
 * `route` is a navigation route handled by the hub screen's `onOpenCategory`.
 *
 * Adding a category (Display, Chat, Voice, Machines, a fork-only feature …)
 * is a single list element in [SettingsHubCatalog.entries] — no hub layout
 * surgery. Keep entries with no content on the current branch OUT of the
 * catalog rather than gating them to `false`: an empty subpage route is worse
 * than an absent row.
 */
class SettingsHubEntry(
    val route: String,
    @StringRes val titleRes: Int,
    @StringRes val descriptionRes: Int? = null,
    val isVisible: (SettingsHubState) -> Boolean = { true },
    /**
     * The web phone index's live summary (`SettingsNav.tsx` `summaries`):
     * what the category is set to right now, in place of [descriptionRes]
     * where it has one. Reads only [SettingsHubSummaries]; null keeps the
     * static description.
     */
    val summary: ((SettingsHubSummaries) -> String?)? = null,
)

/**
 * What the dynamic hub summaries read: each the name of its setting as the
 * page shows it, resolved by the screen (strings need composition). A null
 * field means "not known here" — the row keeps its static description.
 *
 * The last five are the categories whose pages hold live data (web
 * `SettingsNav.tsx` `summaries`' voice/machines/models/storage/usage rows):
 * their lines are composed by the screen from [SettingsHubLiveData], and are
 * null until that data exists (no backend picked yet, the store empty, an
 * owner-only query not answered).
 */
data class SettingsHubSummaries(
    /** General: the current app language, named in its own language. */
    val language: String? = null,
    /** Display: `Light · 100%` — the appearance and the font scale. */
    val appearance: String? = null,
    val fontScalePercent: Int? = null,
    /** Chat: the Enter behavior's label. */
    val enterBehavior: String? = null,
    /** About: `v1.2.3`. */
    val versionName: String? = null,
    /** Voice: the backend in use (`Backend: Gemini Live`). */
    val voice: String? = null,
    /** Machines: how many are online (`3 machines online`). */
    val machines: String? = null,
    /** Models: `5 models shown · 2 gateways`. */
    val models: String? = null,
    /** Storage: `85.2 KB on disk`. */
    val storage: String? = null,
    /** Usage: `4.6M tokens · 7 days`. */
    val usage: String? = null,
) {
    val display: String? get() = appearance?.let { ap -> fontScalePercent?.let { "$ap · $it%" } }
    val about: String? get() = versionName?.let { "v$it" }
}

/**
 * The raw values behind the five live summaries, read from the pages' own
 * sources: Voice from its prefs, Machines from the machine store, and Models,
 * Storage and Usage from the queries those pages run (`getModelCatalog`,
 * `getSqliteStorageUsage`, `getUsageSummary`). A null field means the page
 * has nothing to say yet — the hub row then keeps its static description.
 */
data class SettingsHubLiveData(
    /** Voice `prefs.backend`, e.g. `gemini-live`. */
    val voiceBackend: String? = null,
    /** How many machines the store lists as online now. */
    val machineCount: Int? = null,
    /** How many catalog models are checked for the picker. */
    val modelsShown: Int? = null,
    /** How many gateways the catalog reads from. */
    val gatewayCount: Int? = null,
    /** The hub database's bytes on disk. */
    val storageBytes: Long? = null,
    /** Tokens used over the range the usage page opens on (7 days). */
    val totalTokens: Long? = null,
)

/** Reads those five values off the pages' data; every field degrades to null on its own. */
fun settingsHubLiveData(
    voice: VoiceSettings,
    machines: List<Machine>,
    models: ModelCatalogStatusResponse?,
    storage: SqliteStorageUsageResponse?,
    usage: UsageSummaryResponse?,
): SettingsHubLiveData = SettingsHubLiveData(
    voiceBackend = voice.backend?.takeIf { it.isNotBlank() },
    machineCount = machines.size.takeIf { it > 0 },
    // A catalog with no gateways has not been read yet; its zero models are not news.
    modelsShown = models?.catalog?.takeIf { it.sources.isNotEmpty() }?.models?.count { it.shownInPicker },
    gatewayCount = models?.catalog?.sources?.takeIf { it.isNotEmpty() }?.size,
    storageBytes = storage?.totalBytes,
    totalTokens = usage?.totals?.totalTokens,
)

/** What the owner-only hub pages answered: kept here so a later entry can show it without asking again. */
data class SettingsHubQueryData(
    val models: ModelCatalogStatusResponse? = null,
    val storage: SqliteStorageUsageResponse? = null,
    val usage: UsageSummaryResponse? = null,
)

/**
 * The three owner-only queries behind the hub's live summaries, run as the
 * pages run them: one request each, only for the owner namespace (the rows
 * are hidden otherwise, so a non-owner asks nothing), and a failed request
 * keeps the last snapshot rather than blanking the line — the storage and
 * usage pages' stale policy (`StorageViewModel`: the old figure stays up
 * while the reason is reported there, never here).
 */
class SettingsHubSummaryLoader(
    private val isOwner: Boolean,
    private val fetchModels: suspend () -> ModelCatalogStatusResponse,
    private val fetchStorage: suspend () -> SqliteStorageUsageResponse,
    private val fetchUsage: suspend () -> UsageSummaryResponse,
) {
    private val mutableData = MutableStateFlow(SettingsHubQueryData())
    val data: StateFlow<SettingsHubQueryData> = mutableData.asStateFlow()

    /** Runs every owner-only query once, in parallel; safe to call again (a refresh keeps stale values on failure). */
    suspend fun load() {
        if (!isOwner) return
        coroutineScope {
            launch { fetchInto(fetchModels) { value -> mutableData.update { it.copy(models = value) } } }
            launch { fetchInto(fetchStorage) { value -> mutableData.update { it.copy(storage = value) } } }
            launch { fetchInto(fetchUsage) { value -> mutableData.update { it.copy(usage = value) } } }
        }
    }

    private suspend fun <T> fetchInto(fetch: suspend () -> T, apply: (T) -> Unit) {
        try {
            apply(fetch())
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (_: Exception) {
            // Stale: the previous snapshot stays, as on the pages a weak network keeps drawing.
        }
    }
}

/**
 * Declarative category list behind the settings hub. Mirrors the web's
 * `web/src/routes/settings/categories.ts` where the branch has content, in
 * its order: general (appearance/language/notifications/Hub), passkeys (the
 * web nests it under General; a page of its own here), display (session-list
 * prefs, header metadata, font scale), chat (Enter behavior, collapse
 * defaults, surface colors), shortcuts, voice, machines, the owner-only
 * models, storage and usage dashboards, then about. */
object SettingsHubCatalog {

    val entries: List<SettingsHubEntry> = listOf(
        SettingsHubEntry(
            route = Routes.SETTINGS_GENERAL,
            titleRes = R.string.settings_category_general,
            descriptionRes = R.string.settings_category_general_summary,
            summary = { it.language },
        ),
        // Namespace-scoped, not owner-only: every signed-in namespace manages
        // its own passkeys (web twin: Settings → Passkeys).
        SettingsHubEntry(
            route = Routes.SETTINGS_PASSKEYS,
            titleRes = R.string.settings_passkeys,
            descriptionRes = R.string.settings_passkeys_summary,
        ),
        SettingsHubEntry(
            route = Routes.SETTINGS_DISPLAY,
            titleRes = R.string.settings_category_display,
            descriptionRes = R.string.settings_category_display_summary,
            summary = { it.display },
        ),
        SettingsHubEntry(
            route = Routes.SETTINGS_CHAT,
            titleRes = R.string.settings_category_chat,
            descriptionRes = R.string.settings_category_chat_summary,
            summary = { it.enterBehavior },
        ),
        SettingsHubEntry(
            route = Routes.SETTINGS_SHORTCUTS,
            titleRes = R.string.settings_shortcuts_title,
            descriptionRes = R.string.settings_shortcuts_summary,
        ),
        SettingsHubEntry(
            route = Routes.SETTINGS_VOICE,
            titleRes = R.string.settings_voice_title,
            descriptionRes = R.string.settings_voice_summary,
            summary = { it.voice },
        ),
        // Web order: machines follow voice; the page is a top-level category.
        SettingsHubEntry(
            route = Routes.SETTINGS_MACHINES,
            titleRes = R.string.settings_machines,
            descriptionRes = R.string.settings_machines_summary,
            summary = { it.machines },
        ),
        SettingsHubEntry(
            route = Routes.SETTINGS_MODELS,
            titleRes = R.string.settings_models_title,
            descriptionRes = R.string.settings_models_summary,
            isVisible = { state -> state.isOwner },
            summary = { it.models },
        ),
        // Web order: storage before usage (`categories.ts`).
        SettingsHubEntry(
            route = Routes.SETTINGS_STORAGE,
            titleRes = R.string.settings_storage,
            descriptionRes = R.string.settings_storage_summary,
            isVisible = { state -> state.isOwner },
            summary = { it.storage },
        ),
        SettingsHubEntry(
            route = Routes.SETTINGS_USAGE,
            titleRes = R.string.settings_usage,
            descriptionRes = R.string.settings_usage_summary,
            isVisible = { state -> state.isOwner },
            summary = { it.usage },
        ),
        SettingsHubEntry(
            route = Routes.SETTINGS_ABOUT,
            titleRes = R.string.settings_section_about,
            descriptionRes = R.string.settings_category_about_summary,
            summary = { it.about },
        ),
    )

    /** Rows to render for [state], in catalog order. */
    fun visibleEntries(state: SettingsHubState): List<SettingsHubEntry> =
        entries.filter { entry -> entry.isVisible(state) }
}
