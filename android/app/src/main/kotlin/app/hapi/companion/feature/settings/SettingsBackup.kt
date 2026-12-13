package app.hapi.companion.feature.settings

import androidx.datastore.core.DataStore
import androidx.datastore.preferences.core.MutablePreferences
import androidx.datastore.preferences.core.Preferences
import androidx.datastore.preferences.core.edit
import app.hapi.companion.di.DataStoreSessionGroupDisplayPrefs
import app.hapi.companion.feature.chat.composer.DataStoreDictationPrefs
import app.hapi.companion.feature.chat.composer.DataStoreMentionPrefs
import app.hapi.companion.feature.directorybrowser.DataStoreDirectoryBrowserPrefs
import app.hapi.companion.feature.files.DirectorySortPrefs
import app.hapi.companion.feature.files.MarkdownPreviewPrefs
import app.hapi.companion.feature.sessions.DataStoreFuePrefs
import app.hapi.companion.feature.sessions.DataStoreSessionExportFormatStore
import app.hapi.companion.feature.sessions.FueFeature
import app.hapi.companion.feature.sessions.SessionGroupDisplayPrefs
import app.hapi.companion.feature.sessions.SessionListOrderPrefs
import app.hapi.companion.feature.sessions.sessionListStatusFromSettings
import app.hapi.companion.feature.settings.WebSettingsKey.*
import app.hapi.companion.feature.terminal.DataStoreTerminalFontPrefs
import app.hapi.companion.feature.terminal.TerminalFontSizes
import app.hapi.companion.ui.theme.ColorThemePreset
import app.hapi.data.store.MachineLabelStore
import app.hapi.protocol.chat.SessionExportFormat
import app.hapi.protocol.wire.SessionListOrder
import app.hapi.protocol.wire.SessionListSort
import java.time.Instant
import kotlinx.coroutines.flow.first
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.doubleOrNull
import kotlinx.serialization.json.put

const val SETTINGS_BACKUP_FORMAT = "hapi-web-settings"
const val SETTINGS_BACKUP_VERSION = 1
internal const val MAX_SETTINGS_BACKUP_BYTES = 1024 * 1024

@Serializable
data class SettingsBackupFile(
    val format: String = SETTINGS_BACKUP_FORMAT,
    val version: Int = SETTINGS_BACKUP_VERSION,
    val exportedAt: String = "",
    val settings: Map<String, String> = emptyMap(),
)

/** Transfers only the local v1 allowlist; neither Hub settings nor credentials are in scope. */
internal class SettingsBackupGateway(
    private val hubUrl: String,
    private val dataStore: DataStore<Preferences>,
    private val nowIso: () -> String = { Instant.now().toString() },
) {
    suspend fun exportJson(): String {
        // The whole export observes one revision and propagates I/O failures instead of inventing defaults.
        val prefs = dataStore.data.first()
        val theme = ThemePrefs.read(prefs)
        val language = LanguagePrefs.read(prefs)
        val display = DataStoreDisplayPrefs.read(prefs)
        val chat = DataStoreChatPrefs.read(prefs)
        val order = SessionListOrderPrefs.readOrder(prefs)
        val groupDisplay = DataStoreSessionGroupDisplayPrefs.read(prefs, hubUrl)
        val voice = DataStoreVoicePrefs.read(prefs)
        val shortcuts = ChatShortcuts.decodeJson(prefs[DataStoreChatShortcutsPrefs.SHORTCUTS_KEY])
        val residual = SettingsBackupPassthrough.read(prefs)

        val map = buildMap {
            for ((key, value) in residual) if (key.webOnly) put(key, value)
            // Machine names are a native setting now (P6n): the cache is
            // transferred as it stands, so a reinstall keeps the labels a
            // machine that is offline would otherwise lose.
            prefs[MachineLabelStore.LABELS_KEY]?.let { put(MACHINE_LABELS, it) }
            put(APPEARANCE, theme.mode.storageKey)
            put(COLOR_THEME, theme.preset.storageKey)
            val colors = ThemePrefs.readColors(prefs)
            if (colors.isNotEmpty()) put(THEME_COLORS, SettingsBackupValueCodecs.themeColors(colors))
            if (language != AppLanguage.SYSTEM) put(LANGUAGE, language.storageKey)
            put(FONT_SCALE, if (display.fontScale == AppFontScale.M) "1" else display.fontScale.factor.toString())
            DataStoreTerminalFontPrefs.read(prefs)?.let { put(TERMINAL_FONT_SIZE, it.toString()) }
            put(SESSION_PREVIEW_LIMIT, display.sessionPreviewLimit.toString())
            put(PIN_IN_PROGRESS, display.pinInProgressMode.storageKey)
            put(KEEP_UNREAD, display.keepUnreadSessionsVisible.toString())
            put(COMPACT_ROWS, display.compactRows.toString())
            put(SHOW_PRESENCE_BADGE, display.showPresenceBadge.toString())
            // P6h: the smooth-indicators switch is native now, so its Web key is
            // a real one (written here, not kept as an opaque residual).
            put(SMOOTH_LIST_INDICATORS, display.smoothIndicators.toString())
            put(EAGER_LOADING, display.eagerLoading.toString())
            put(BASELINE_LOADING, display.baselineMode.toString())
            put(SESSION_STATUS_MODE, display.sessionListStatusMode.storageKey)
            put(HEADER_METADATA, encodeHeaderMetadata(display.headerMetadata))
            put(APP_BADGE, display.appBadgeEnabled.toString())
            put(CODE_WRAP, (prefs[CodeWrapPrefs.WRAP_KEY] ?: false).toString())
            if (prefs[MarkdownPreviewPrefs.SOURCE_KEY] == true) put(MARKDOWN_MODE, "source")
            put(COMPOSER_ENTER, chat.enterBehavior.storageKey)
            put(REASONING_COLLAPSED, chat.reasoningCollapsed.toString())
            put(EXPLORATION_COLLAPSED, chat.toolCardsCollapsed.toString())
            put(TOOL_CARD_MODE, chat.toolCardDisplayMode.storageKey)
            put(TOOL_GROUP_BACKGROUND, exportSurfaceColor(chat.toolGroupBackground, residual[TOOL_GROUP_BACKGROUND]))
            put(USER_MESSAGE_BACKGROUND, exportSurfaceColor(chat.userMessageBackground, residual[USER_MESSAGE_BACKGROUND]))
            put(CONCISE_CHAT, chat.conciseView.toString())
            SettingsBackupValueCodecs.encodeToolbar(chat.composerToolbarLayout, residual[COMPOSER_TOOLBAR])?.let { put(COMPOSER_TOOLBAR, it) }
            put(SESSION_EXPORT_FORMAT, SessionExportFormat.fromStorageValue(prefs[DataStoreSessionExportFormatStore.KEY]).storageValue)
            prefs[DataStoreDictationPrefs.PROVIDER_KEY]?.let { put(TRANSCRIPTION_PROVIDER, it) }
            prefs[DataStoreDictationPrefs.LANGUAGE_KEY]?.let { put(VOICE_LANGUAGE, it) }
            put(TRANSCRIPTION_MODE, normalizeVoiceTranscriptionMode(voice.transcriptionMode))
            put(VOICE_MODE, voice.voiceMode.storageKey)
            voice.backend?.let { put(VOICE_BACKEND, it) }
            if (voice.proactiveOpening) put(VOICE_PROACTIVE, "true")
            voice.elevenLabsVoiceId?.let { put(ELEVENLABS_VOICE, it) }
            voice.geminiVoiceId?.let { put(GEMINI_VOICE, it) }
            voice.qwenVoiceId?.let { put(QWEN_VOICE, it) }
            SettingsBackupValueCodecs.encodeVoicePersonality(voice, residual[VOICE_PERSONALITY])?.let { put(VOICE_PERSONALITY, it) }
            if (shortcuts != ChatShortcuts.DEFAULT) put(CHAT_SHORTCUTS, ChatShortcuts.encodeJson(shortcuts))
            put(SESSION_SORT, order.sort.storageKey)
            put(SESSION_ACTIVE_FIRST, order.activeFirst.toString())
            put(SESSION_STATUS, SessionListOrderPrefs.readStatus(prefs).storageKey)
            put(SESSION_UNREAD_ONLY, SessionListOrderPrefs.readUnreadOnly(prefs).toString())
            // Acknowledged first-sighting badges (web `useFue` writes '1'): only the
            // acknowledged ones are present, as on the web.
            for (feature in DataStoreFuePrefs.read(prefs)) put(fueKey(feature), "1")
            // P6q: the `@` list's inactive fold — `true` when folded, absent when
            // unfolded, as the web's localStorage key has it.
            if (DataStoreMentionPrefs.readInactiveCollapsed(prefs)) put(MENTION_INACTIVE_COLLAPSED, "true")
            put(DIRECTORY_SORT, SettingsBackupValueCodecs.directorySort(DirectorySortPrefs.read(prefs)))
            put(SHOW_HIDDEN, if (prefs[DataStoreDirectoryBrowserPrefs.SHOW_HIDDEN_KEY] == true) "1" else "0")
            if (groupDisplay.names.isNotEmpty() || groupDisplay.pinned.isNotEmpty()) {
                put(GROUP_SETTINGS, SessionGroupDisplayPrefs.encode(groupDisplay))
            }
        }

        val file = SettingsBackupFile(exportedAt = nowIso(), settings = map.mapKeys { it.key.storageKey })
        return prettyJson.encodeToString(SettingsBackupFile.serializer(), file)
    }

    /** Parse without touching any store. A successful v1 import replaces, rather than merges. */
    suspend fun importJson(rawJson: String): PendingAppLanguage {
        val apply = prepareImport(rawJson)
        val committed = dataStore.edit { apply(it) }
        return checkNotNull(LanguagePrefs.pending(committed))
    }

    private fun prepareImport(rawJson: String): (MutablePreferences) -> Unit {
        val settings = readSettings(rawJson)
        fun bool(key: WebSettingsKey, default: Boolean = false) = settings[key]?.toBooleanStrictOrNull() ?: default
        fun nonBlank(key: WebSettingsKey) = settings[key]?.takeIf { it.isNotBlank() }

        val themeMode = ThemeMode.fromStorageKey(settings[APPEARANCE])
        val themePreset = ColorThemePreset.fromStorageKey(settings[COLOR_THEME])
        val colors = SettingsBackupValueCodecs.themeColors(settings[THEME_COLORS])
        val language = AppLanguage.fromStorageKey(settings[LANGUAGE])
        val defaultDisplay = DisplaySettings()
        val display = DisplaySettings(
            sessionPreviewLimit = settings[SESSION_PREVIEW_LIMIT]?.toIntOrNull()
                ?.let(SessionPreviewLimit::coerce) ?: defaultDisplay.sessionPreviewLimit,
            pinInProgressMode = PinInProgressMode.fromStorageKey(settings[PIN_IN_PROGRESS]),
            keepUnreadSessionsVisible = bool(KEEP_UNREAD, defaultDisplay.keepUnreadSessionsVisible),
            compactRows = bool(COMPACT_ROWS),
            showPresenceBadge = bool(SHOW_PRESENCE_BADGE, defaultDisplay.showPresenceBadge),
            smoothIndicators = bool(SMOOTH_LIST_INDICATORS, defaultDisplay.smoothIndicators),
            eagerLoading = bool(EAGER_LOADING),
            baselineMode = bool(BASELINE_LOADING),
            sessionListStatusMode = SessionListStatusMode.fromStorageKey(settings[SESSION_STATUS_MODE]),
            headerMetadata = decodeHeaderMetadata(settings[HEADER_METADATA]),
            fontScale = AppFontScale.fromFactor(settings[FONT_SCALE]?.toFloatOrNull()),
            appBadgeEnabled = bool(APP_BADGE),
        )
        val sessionStatus = sessionListStatusFromSettings(settings[SESSION_STATUS], bool(LEGACY_ACTIVE_ONLY))
        val unreadOnly = bool(SESSION_UNREAD_ONLY)
        val order = SessionListOrder(
            sort = SessionListSort.fromStorageKey(settings[SESSION_SORT]),
            activeFirst = bool(SESSION_ACTIVE_FIRST, SessionListOrder.Default.activeFirst),
        )
        val defaultChat = ChatSettings()
        val chat = ChatSettings(
            enterBehavior = ComposerEnterBehavior.fromStorageKey(settings[COMPOSER_ENTER]),
            reasoningCollapsed = bool(REASONING_COLLAPSED, defaultChat.reasoningCollapsed),
            toolCardsCollapsed = bool(EXPLORATION_COLLAPSED, defaultChat.toolCardsCollapsed),
            toolGroupBackground = parseSurfaceColor(settings[TOOL_GROUP_BACKGROUND]),
            userMessageBackground = parseSurfaceColor(settings[USER_MESSAGE_BACKGROUND]),
            conciseView = bool(CONCISE_CHAT),
            toolCardDisplayMode = SettingsBackupValueCodecs.toolCardMode(settings[TOOL_CARD_MODE], settings[LEGACY_TOOL_GROUPING], settings[LEGACY_TERMINAL_TOOL_MODE]),
            composerToolbarLayout = SettingsBackupValueCodecs.decodeToolbar(settings[COMPOSER_TOOLBAR]),
        )
        val codeWrap = bool(CODE_WRAP)
        val markdownSource = (settings[MARKDOWN_MODE] == "source").takeIf { it }
        val directorySort = SettingsBackupValueCodecs.directorySort(settings[DIRECTORY_SORT])
        val showHidden = settings[SHOW_HIDDEN] == "1"
        val terminalSize = TerminalFontSizes.parse(settings[TERMINAL_FONT_SIZE])
        val exportFormat = SessionExportFormat.fromStorageValue(settings[SESSION_EXPORT_FORMAT])
        val dictationProvider = nonBlank(TRANSCRIPTION_PROVIDER)
        val dictationLanguage = nonBlank(VOICE_LANGUAGE)
        val voice = SettingsBackupValueCodecs.applyVoicePersonality(VoiceSettings(), settings[VOICE_PERSONALITY]).copy(
            voiceMode = VoiceInputMode.fromStorageKey(settings[VOICE_MODE]),
            backend = nonBlank(VOICE_BACKEND),
            proactiveOpening = bool(VOICE_PROACTIVE),
            transcriptionMode = normalizeVoiceTranscriptionMode(settings[TRANSCRIPTION_MODE]),
            elevenLabsVoiceId = nonBlank(ELEVENLABS_VOICE) ?: nonBlank(LEGACY_ELEVENLABS_VOICE),
            geminiVoiceId = nonBlank(GEMINI_VOICE),
            qwenVoiceId = nonBlank(QWEN_VOICE),
        )
        val shortcuts = ChatShortcuts.decodeJson(settings[CHAT_SHORTCUTS])
        val shortcutsJson = shortcuts.takeUnless { it == ChatShortcuts.DEFAULT }?.let { ChatShortcuts.encodeJson(it) }
        val groups = SessionGroupDisplayPrefs.decode(settings[GROUP_SETTINGS])
        // Only a readable string map is a label cache; anything else imports as
        // no cache at all (the export then writes nothing for it).
        val machineLabels = MachineLabelStore.sanitize(settings[MACHINE_LABELS])
        val residual = SettingsBackupPassthrough.prepare(settings)

        return { prefs ->
            ThemePrefs.writeTransferable(prefs, themeMode, themePreset, colors)
            LanguagePrefs.commit(prefs, language)
            DataStoreDisplayPrefs.write(prefs, display)
            SessionListOrderPrefs.writeFilters(prefs, sessionStatus, unreadOnly)
            SessionListOrderPrefs.writeOrder(prefs, order)
            DataStoreChatPrefs.write(prefs, chat)
            prefs[CodeWrapPrefs.WRAP_KEY] = codeWrap
            prefs.setOrRemove(MarkdownPreviewPrefs.SOURCE_KEY, markdownSource)
            DirectorySortPrefs.write(prefs, directorySort)
            prefs[DataStoreDirectoryBrowserPrefs.SHOW_HIDDEN_KEY] = showHidden
            DataStoreTerminalFontPrefs.write(prefs, terminalSize)
            prefs[DataStoreSessionExportFormatStore.KEY] = exportFormat.storageValue
            prefs.setOrRemove(DataStoreDictationPrefs.PROVIDER_KEY, dictationProvider)
            prefs.setOrRemove(DataStoreDictationPrefs.LANGUAGE_KEY, dictationLanguage)
            DataStoreVoicePrefs.writeTransferable(prefs, voice)
            prefs.setOrRemove(DataStoreChatShortcutsPrefs.SHORTCUTS_KEY, shortcutsJson)
            DataStoreFuePrefs.write(
                prefs,
                buildSet {
                    for (feature in FueFeature.entries) if (settings[fueKey(feature)] == "1") add(feature)
                },
            )
            DataStoreMentionPrefs.writeInactiveCollapsed(prefs, settings[MENTION_INACTIVE_COLLAPSED] == "true")
            DataStoreSessionGroupDisplayPrefs.write(prefs, hubUrl, groups)
            prefs.setOrRemove(MachineLabelStore.LABELS_KEY, machineLabels)
            SettingsBackupPassthrough.write(prefs, residual)
        }
    }

    private companion object {
        /** The Web settings key of one first-sighting acknowledgement (`hapi.fue.v1.<feature>`). */
        fun fueKey(feature: FueFeature): WebSettingsKey = when (feature) {
            FueFeature.SESSION_LIST_VIEW_MENU -> FUE_SESSION_LIST_VIEW_MENU
            FueFeature.SESSION_LIST_SEARCH_SCOPE -> FUE_SESSION_LIST_SEARCH_SCOPE
            FueFeature.RICH_COMPOSER_MENTIONS -> FUE_RICH_COMPOSER_MENTIONS
            FueFeature.SCRATCHLIST_TOGGLE -> FUE_SCRATCHLIST_TOGGLE
            FueFeature.COMPOSER_TERMINAL_TO_AGENT -> FUE_COMPOSER_TERMINAL_TO_AGENT
            FueFeature.SESSION_TITLE_LOCK -> FUE_SESSION_TITLE_LOCK
        }

        fun <T : Any> MutablePreferences.setOrRemove(key: Preferences.Key<T>, value: T?) {
            if (value == null) remove(key) else this[key] = value
        }

        val prettyJson = Json {
            prettyPrint = true
            encodeDefaults = true
        }
        val jsonNumber = Regex("""-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?""")

        fun readSettings(raw: String): Map<WebSettingsKey, String> {
            require(raw.length <= MAX_SETTINGS_BACKUP_BYTES && raw.toByteArray().size <= MAX_SETTINGS_BACKUP_BYTES) {
                "HAPI settings file is too large"
            }
            val obj = Json.parseToJsonElement(raw) as? JsonObject
                ?: throw IllegalArgumentException("Not a HAPI settings file")
            requireValidJsonLiterals(obj)
            val version = (obj["version"] as? JsonPrimitive)?.takeUnless { it.isString }?.doubleOrNull
            val settings = obj["settings"] as? JsonObject
            require(obj.string("format") == SETTINGS_BACKUP_FORMAT && version == SETTINGS_BACKUP_VERSION.toDouble() && settings != null) {
                "Not a HAPI settings file"
            }
            // Like Web, exportedAt is informational and non-string values are absent.
            return buildMap { for (key in WebSettingsKey.entries) settings.string(key.storageKey)?.let { put(key, it) } }
        }

        /** JsonElement decoding can represent a bare token as an unquoted JsonPrimitive. */
        fun requireValidJsonLiterals(element: JsonElement) {
            val pending = ArrayDeque<JsonElement>()
            pending.add(element)
            while (pending.isNotEmpty()) {
                when (val next = pending.removeLast()) {
                    is JsonObject -> pending.addAll(next.values)
                    is JsonArray -> pending.addAll(next)
                    is JsonPrimitive -> require(next.isString || next.content in setOf("true", "false", "null") || jsonNumber.matches(next.content)) {
                        "Not a HAPI settings file"
                    }
                }
            }
        }

        /** Web's stored value: the bare default, `preset:<id>`, or `custom:#rrggbb`. */
        fun exportSurfaceColor(color: ChatSurfaceColor, residual: String?): String = when {
            color.isCustom -> color.storageKey
            color == ChatSurfaceColor.DEFAULT -> residual ?: "default"
            else -> "preset:${color.storageKey}"
        }

        /** A custom hex now round-trips natively; a malformed one still lands in the residual. */
        fun parseSurfaceColor(raw: String?): ChatSurfaceColor = ChatSurfaceColor.fromStorageKey(raw?.removePrefix("preset:"))

        fun encodeHeaderMetadata(meta: SessionHeaderMetadata): String = buildJsonObject {
            put("showLabels", meta.showLabels)
            put("agent", meta.agent)
            put("project", meta.project)
            put("machine", meta.machine)
            put("lastActive", meta.lastActive)
            put("model", meta.model)
            put("reasoning", meta.reasoning)
            put("fastMode", meta.fastMode)
            put("createdAt", meta.createdAt)
            put("updatedAt", meta.updatedAt)
            put("worktree", meta.worktree)
        }.toString()

        fun decodeHeaderMetadata(raw: String?): SessionHeaderMetadata {
            val default = SessionHeaderMetadata()
            val obj = raw?.asSettingsObject() ?: return default
            fun bool(key: String, fallback: Boolean): Boolean =
                (obj[key] as? JsonPrimitive)?.takeUnless { it.isString }?.booleanOrNull ?: fallback
            return SessionHeaderMetadata(
                showLabels = bool("showLabels", default.showLabels),
                agent = bool("agent", default.agent),
                project = bool("project", default.project),
                machine = bool("machine", default.machine),
                lastActive = bool("lastActive", default.lastActive),
                model = bool("model", default.model),
                reasoning = bool("reasoning", default.reasoning),
                fastMode = bool("fastMode", default.fastMode),
                createdAt = bool("createdAt", default.createdAt),
                updatedAt = bool("updatedAt", default.updatedAt),
                worktree = bool("worktree", default.worktree),
            )
        }
    }
}
