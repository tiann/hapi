package app.hapi.companion.feature.settings

import androidx.datastore.core.DataStore
import androidx.datastore.preferences.core.MutablePreferences
import androidx.datastore.preferences.core.Preferences
import androidx.datastore.preferences.core.booleanPreferencesKey
import androidx.datastore.preferences.core.edit
import androidx.datastore.preferences.core.emptyPreferences
import androidx.datastore.preferences.core.floatPreferencesKey
import androidx.datastore.preferences.core.intPreferencesKey
import androidx.datastore.preferences.core.stringPreferencesKey
import java.io.IOException
import kotlin.math.abs
import kotlin.math.roundToInt
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.catch
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.update

enum class PinInProgressMode(val storageKey: String) {
    OFF("off"),
    JOBS("jobs"),
    ALL("all");

    companion object {
        fun fromStorageKey(raw: String?): PinInProgressMode = when (raw) {
            "jobs" -> JOBS
            "all", "true" -> ALL
            else -> OFF
        }
    }
}

/**
 * Status detail for session rows (web `hapi-session-list-status-mode`:
 * `'standard' | 'detailed'`, default `'standard'`). Origin/main renders the
 * standard row only; the detailed variant joins when the upstream list-lens
 * PRs land, so this stays preference-only until then.
 */
enum class SessionListStatusMode(val storageKey: String) {
    STANDARD("standard"),
    DETAILED("detailed");

    companion object {
        /** Unknown/corrupt stored values degrade to [STANDARD]. */
        fun fromStorageKey(raw: String?): SessionListStatusMode =
            entries.firstOrNull { it.storageKey == raw } ?: STANDARD
    }
}

/**
 * Where the top status column sits (web `hapi-status-stack-mode`:
 * `'inline' | 'float'`, default `'inline'`).
 *
 * [INLINE] gives the strips and cards their own band above the page: the list
 * starts below them and nothing is ever covered. [FLOAT] lets the same blocks
 * sit **over** the page, which therefore keeps its full height — the price is
 * that the strips cover the first rows of the list while one is up. The blocks
 * still stack, so they cannot cover each other, and the floating column takes
 * no touch: a row underneath a strip is still a row a finger reaches.
 */
enum class StatusStackMode(val storageKey: String) {
    INLINE("inline"),
    FLOAT("float");

    companion object {
        /** Unknown/absent stored values read as [INLINE] — a stale value cannot leave the column unplaced. */
        fun fromStorageKey(raw: String?): StatusStackMode =
            entries.firstOrNull { it.storageKey == raw } ?: INLINE
    }
}

/**
 * In-app font scale tiers (web `hapi-font-scale`: 0.8 | 0.9 | 1 | 1.1 | 1.2 |
 * 1.3, default 1).
 *
 * Since P6c the factor is applied once for the whole app, as the composition's
 * font scale ([app.hapi.companion.ui.theme.HapiFontScale]): settings pages, the
 * session list, the home and the new-session form follow it exactly as the chat
 * does — the web's global root `rem` — and it *multiplies* the platform's
 * accessibility scale rather than replacing it.
 */
enum class AppFontScale(val factor: Float) {
    XS(0.8f),
    S(0.9f),
    M(1.0f),
    L(1.1f),
    XL(1.2f),
    XXL(1.3f);

    /** Locale-invariant display label, e.g. `130%`. */
    val label: String get() = "${(factor * 100).roundToInt()}%"

    companion object {
        /**
         * Nearest tier to a raw (possibly corrupt/out-of-range) stored factor;
         * equidistant raws resolve toward the smaller factor. Null = absent.
         */
        fun fromFactor(raw: Float?): AppFontScale =
            entries.minWithOrNull(compareBy({ abs(it.factor - (raw?.takeIf(Float::isFinite) ?: M.factor)) }, { it.factor })) ?: M
    }
}

/** Bounds for the session preview limit (web input `min=1 max=99`). */
object SessionPreviewLimit {
    const val MIN: Int = 1
    const val MAX: Int = 99

    /** Stored/typed values outside the range snap back into it. */
    fun coerce(raw: Int): Int = raw.coerceIn(MIN, MAX)
}

/**
 * Per-field visibility for session metadata (web `hapi-session-header-metadata`
 * JSON blob: eleven booleans, defaults below). Web gates the items of its
 * chat header with these, and so does Android: the header's second line is
 * the agent (← `agent`) and the one further item that comes first in the
 * web's phone order and is switched on (`ChatViewModel.buildHeader`); the
 * web's session-list rows consume nothing, and neither do Android's.
 */
data class SessionHeaderMetadata(
    val showLabels: Boolean = true,
    val agent: Boolean = true,
    /** The project (repository path) under the title (web `project`); on a phone the first choice after the agent. */
    val project: Boolean = true,
    val machine: Boolean = true,
    val lastActive: Boolean = true,
    val model: Boolean = true,
    val reasoning: Boolean = true,
    val fastMode: Boolean = true,
    val createdAt: Boolean = false,
    val updatedAt: Boolean = false,
    val worktree: Boolean = true,
)

/**
 * Display settings (P2 web `/settings/display`, scoped to the roadmap slice:
 * session-list preferences, header metadata, font scale). Defaults mirror the
 * web hooks field-for-field.
 */
data class DisplaySettings(
    /** Sessions kept in the list preview (web `hapi-session-preview-limit`, default 8). */
    val sessionPreviewLimit: Int = DEFAULT_SESSION_PREVIEW_LIMIT,
    /**
     * Show a separate In progress section at the top (`off | jobs | all`, default `off`).
     *
     * The active-only lens is **not** here: Web removed the Display switch and
     * keeps the filter in the session list's own menu (P6b), so Android reads
     * `SessionListOrderPrefs`' status. [SHOW_ACTIVE_ONLY_KEY] stays declared
     * because backup import and the first list read still fold the old key into
     * that status.
     */
    val pinInProgressMode: PinInProgressMode = PinInProgressMode.OFF,
    /** Keep unread sessions visible beyond the preview limit in expanded groups (web default `true`). */
    val keepUnreadSessionsVisible: Boolean = true,
    /** Smaller icons and tighter row spacing without project subtitle line. */
    val compactRows: Boolean = false,
    /** Presence indicator badge on session icon corner (web default `true`). */
    val showPresenceBadge: Boolean = true,
    /**
     * Smooth list indicators (web `hapi-smooth-list-indicators`, default on):
     * the breathing dots and the spinner keep moving; off holds them at one
     * still colour, the strictest power saving the web page offers.
     */
    val smoothIndicators: Boolean = true,
    /** Prefetch active & top recent sessions in the background for faster opening. */
    val eagerLoading: Boolean = false,
    /** Prefetch all sessions in the list for instant opening everywhere. */
    val baselineMode: Boolean = false,
    /** Row status detail (web `hapi-session-list-status-mode`, default standard). */
    val sessionListStatusMode: SessionListStatusMode = SessionListStatusMode.STANDARD,
    /** Where the top status strips sit — their own band, or over the page (web `hapi-status-stack-mode`). */
    val statusStackMode: StatusStackMode = StatusStackMode.INLINE,
    /** Session metadata visibility gates. */
    val headerMetadata: SessionHeaderMetadata = SessionHeaderMetadata(),
    /** App-wide in-app text scale (web `hapi-font-scale`, default 1); rides the composition's font scale. */
    val fontScale: AppFontScale = AppFontScale.M,
    /** Show an app-icon badge for unread sessions (Web default: off). */
    val appBadgeEnabled: Boolean = false,
) {
    val pinInProgressSessions: Boolean
        get() = pinInProgressMode != PinInProgressMode.OFF

    companion object {
        const val DEFAULT_SESSION_PREVIEW_LIMIT: Int = 8
    }
}

/**
 * Display-preferences persistence. Interface + DataStore implementation +
 * in-memory fake (NewSessionPrefs precedent); settings UI writes, the session
 * list / typography read.
 */
interface DisplayPrefs {
    /** Current settings; emits again on every change. */
    val settings: Flow<DisplaySettings>

    /** Applies [transform] to the current persisted settings atomically. */
    suspend fun update(transform: (DisplaySettings) -> DisplaySettings)
}

/** Pure-state fake for JVM tests and previews. */
class InMemoryDisplayPrefs(initial: DisplaySettings = DisplaySettings()) : DisplayPrefs {
    private val state = MutableStateFlow(initial)
    override val settings: StateFlow<DisplaySettings> = state.asStateFlow()
    override suspend fun update(transform: (DisplaySettings) -> DisplaySettings) {
        state.update(transform)
    }
}

/**
 * DataStore-backed implementation over the app-wide `hapi_prefs` store
 * (ThemePrefs precedent). Unlike the web's localStorage hooks there is no
 * "delete the key when the value equals the default" convention — keys
 * persist once written and reads always resolve through the default table.
 * Out-of-range/corrupt values degrade in-field (clamped preview limit, tier-
 * snapped font scale, unknown status mode → standard), never crash.
 */
class DataStoreDisplayPrefs(private val dataStore: DataStore<Preferences>) : DisplayPrefs {

    override val settings: Flow<DisplaySettings> = dataStore.data
        .catch { error -> if (error is IOException) emit(emptyPreferences()) else throw error }
        .map(::read)
        .distinctUntilChanged()

    override suspend fun update(transform: (DisplaySettings) -> DisplaySettings) {
        dataStore.edit { prefs ->
            write(prefs, transform(read(prefs)))
        }
    }

    companion object {
        internal fun read(prefs: Preferences): DisplaySettings {
            val rawMode = prefs[PIN_IN_PROGRESS_MODE_KEY]
            val pinMode = if (rawMode != null) {
                PinInProgressMode.fromStorageKey(rawMode)
            } else if (prefs[PIN_IN_PROGRESS_KEY] == true) {
                PinInProgressMode.ALL
            } else {
                PinInProgressMode.OFF
            }
            return DisplaySettings(
                sessionPreviewLimit = SessionPreviewLimit.coerce(
                    prefs[SESSION_PREVIEW_LIMIT_KEY] ?: DisplaySettings.DEFAULT_SESSION_PREVIEW_LIMIT,
                ),
                pinInProgressMode = pinMode,
                keepUnreadSessionsVisible = prefs[KEEP_UNREAD_KEY] ?: true,
                compactRows = prefs[COMPACT_ROWS_KEY] ?: false,
                showPresenceBadge = prefs[SHOW_PRESENCE_BADGE_KEY] ?: true,
                smoothIndicators = prefs[SMOOTH_LIST_INDICATORS_KEY] ?: true,
                eagerLoading = prefs[EAGER_LOADING_KEY] ?: false,
                baselineMode = prefs[BASELINE_MODE_KEY] ?: false,
                sessionListStatusMode = SessionListStatusMode.fromStorageKey(prefs[STATUS_MODE_KEY]),
                statusStackMode = StatusStackMode.fromStorageKey(prefs[STATUS_STACK_MODE_KEY]),
                headerMetadata = SessionHeaderMetadata(
                    showLabels = prefs[HEADER_SHOW_LABELS_KEY] ?: true,
                    agent = prefs[HEADER_AGENT_KEY] ?: true,
                    project = prefs[HEADER_PROJECT_KEY] ?: true,
                    machine = prefs[HEADER_MACHINE_KEY] ?: true,
                    lastActive = prefs[HEADER_LAST_ACTIVE_KEY] ?: true,
                    model = prefs[HEADER_MODEL_KEY] ?: true,
                    reasoning = prefs[HEADER_REASONING_KEY] ?: true,
                    fastMode = prefs[HEADER_FAST_MODE_KEY] ?: true,
                    createdAt = prefs[HEADER_CREATED_AT_KEY] ?: false,
                    updatedAt = prefs[HEADER_UPDATED_AT_KEY] ?: false,
                    worktree = prefs[HEADER_WORKTREE_KEY] ?: true,
                ),
                fontScale = AppFontScale.fromFactor(prefs[FONT_SCALE_KEY]),
                appBadgeEnabled = prefs[APP_BADGE_KEY] ?: false,
            )
        }

        internal fun write(prefs: MutablePreferences, next: DisplaySettings) {
            prefs[SESSION_PREVIEW_LIMIT_KEY] = SessionPreviewLimit.coerce(next.sessionPreviewLimit)
            prefs[PIN_IN_PROGRESS_MODE_KEY] = next.pinInProgressMode.storageKey
            prefs[PIN_IN_PROGRESS_KEY] = next.pinInProgressSessions
            prefs[KEEP_UNREAD_KEY] = next.keepUnreadSessionsVisible
            prefs[COMPACT_ROWS_KEY] = next.compactRows
            prefs[SHOW_PRESENCE_BADGE_KEY] = next.showPresenceBadge
            // Web stores "false" and removes the key for the default (on); the
            // stored key is written only when it differs, so a fresh install
            // and a Web export both read as on.
            if (next.smoothIndicators) prefs.remove(SMOOTH_LIST_INDICATORS_KEY)
            else prefs[SMOOTH_LIST_INDICATORS_KEY] = false
            prefs[EAGER_LOADING_KEY] = next.eagerLoading
            prefs[BASELINE_MODE_KEY] = next.baselineMode
            prefs[STATUS_MODE_KEY] = next.sessionListStatusMode.storageKey
            prefs[STATUS_STACK_MODE_KEY] = next.statusStackMode.storageKey
            prefs[HEADER_SHOW_LABELS_KEY] = next.headerMetadata.showLabels
            prefs[HEADER_AGENT_KEY] = next.headerMetadata.agent
            prefs[HEADER_PROJECT_KEY] = next.headerMetadata.project
            prefs[HEADER_MACHINE_KEY] = next.headerMetadata.machine
            prefs[HEADER_LAST_ACTIVE_KEY] = next.headerMetadata.lastActive
            prefs[HEADER_MODEL_KEY] = next.headerMetadata.model
            prefs[HEADER_REASONING_KEY] = next.headerMetadata.reasoning
            prefs[HEADER_FAST_MODE_KEY] = next.headerMetadata.fastMode
            prefs[HEADER_CREATED_AT_KEY] = next.headerMetadata.createdAt
            prefs[HEADER_UPDATED_AT_KEY] = next.headerMetadata.updatedAt
            prefs[HEADER_WORKTREE_KEY] = next.headerMetadata.worktree
            prefs[FONT_SCALE_KEY] = next.fontScale.factor
            if (next.appBadgeEnabled) prefs[APP_BADGE_KEY] = true else prefs.remove(APP_BADGE_KEY)
        }

        val SESSION_PREVIEW_LIMIT_KEY: Preferences.Key<Int> = intPreferencesKey("session_preview_limit")
        /**
         * The removed Display "Active sessions only" switch's key (web
         * `hapi-show-active-sessions-only`). Nothing writes it any more — the
         * filter lives in the session list's menu — but a pre-P6b install still
         * has it stored, and [app.hapi.companion.feature.sessions.SessionListOrderPrefs]
         * folds it into the modern status on read (and drops it on the next
         * write), exactly like the Web's legacy fallback.
         */
        val SHOW_ACTIVE_ONLY_KEY: Preferences.Key<Boolean> = booleanPreferencesKey("show_active_sessions_only")
        val PIN_IN_PROGRESS_KEY: Preferences.Key<Boolean> = booleanPreferencesKey("pin_in_progress_sessions")
        val PIN_IN_PROGRESS_MODE_KEY: Preferences.Key<String> = stringPreferencesKey("pin_in_progress_mode")
        val KEEP_UNREAD_KEY: Preferences.Key<Boolean> = booleanPreferencesKey("keep_unread_sessions_visible")
        val COMPACT_ROWS_KEY: Preferences.Key<Boolean> = booleanPreferencesKey("session_list_compact_rows")
        val SHOW_PRESENCE_BADGE_KEY: Preferences.Key<Boolean> = booleanPreferencesKey("session_list_show_presence_badge")
        /** Web `hapi-smooth-list-indicators`: stored only while it is off (the default is on). */
        val SMOOTH_LIST_INDICATORS_KEY: Preferences.Key<Boolean> = booleanPreferencesKey("session_list_smooth_indicators")
        val EAGER_LOADING_KEY: Preferences.Key<Boolean> = booleanPreferencesKey("session_list_eager_loading")
        val BASELINE_MODE_KEY: Preferences.Key<Boolean> = booleanPreferencesKey("session_list_baseline_mode")
        val STATUS_MODE_KEY: Preferences.Key<String> = stringPreferencesKey("session_list_status_mode")
        /** Web `hapi-status-stack-mode`; stored always, an unknown stored value reads as inline. */
        val STATUS_STACK_MODE_KEY: Preferences.Key<String> = stringPreferencesKey("status_stack_mode")
        val APP_BADGE_KEY: Preferences.Key<Boolean> = booleanPreferencesKey("app_badge_enabled")
        val FONT_SCALE_KEY: Preferences.Key<Float> = floatPreferencesKey("font_scale")
        val HEADER_SHOW_LABELS_KEY: Preferences.Key<Boolean> = booleanPreferencesKey("session_header_metadata_show_labels")
        val HEADER_AGENT_KEY: Preferences.Key<Boolean> = booleanPreferencesKey("session_header_metadata_agent")
        val HEADER_PROJECT_KEY: Preferences.Key<Boolean> = booleanPreferencesKey("session_header_metadata_project")
        val HEADER_MACHINE_KEY: Preferences.Key<Boolean> = booleanPreferencesKey("session_header_metadata_machine")
        val HEADER_LAST_ACTIVE_KEY: Preferences.Key<Boolean> = booleanPreferencesKey("session_header_metadata_last_active")
        val HEADER_MODEL_KEY: Preferences.Key<Boolean> = booleanPreferencesKey("session_header_metadata_model")
        val HEADER_REASONING_KEY: Preferences.Key<Boolean> = booleanPreferencesKey("session_header_metadata_reasoning")
        val HEADER_FAST_MODE_KEY: Preferences.Key<Boolean> = booleanPreferencesKey("session_header_metadata_fast_mode")
        val HEADER_CREATED_AT_KEY: Preferences.Key<Boolean> = booleanPreferencesKey("session_header_metadata_created_at")
        val HEADER_UPDATED_AT_KEY: Preferences.Key<Boolean> = booleanPreferencesKey("session_header_metadata_updated_at")
        val HEADER_WORKTREE_KEY: Preferences.Key<Boolean> = booleanPreferencesKey("session_header_metadata_worktree")
    }
}
