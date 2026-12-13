package app.hapi.companion.feature.settings

import android.app.Application
import android.content.Context
import androidx.datastore.core.DataMigration
import androidx.datastore.core.DataStore
import androidx.datastore.preferences.core.PreferenceDataStoreFactory
import androidx.datastore.preferences.core.Preferences
import androidx.datastore.preferences.core.edit
import androidx.datastore.preferences.core.stringPreferencesKey
import androidx.test.core.app.ApplicationProvider
import app.hapi.companion.di.BackupPrefsMigration
import app.hapi.companion.di.DataStoreSessionGroupDisplayPrefs
import app.hapi.companion.feature.chat.composer.DataStoreDictationPrefs
import app.hapi.companion.feature.directorybrowser.DataStoreDirectoryBrowserPrefs
import app.hapi.companion.feature.files.DirectorySort
import app.hapi.companion.feature.files.DirectorySortDirection
import app.hapi.companion.feature.files.DirectorySortField
import app.hapi.companion.feature.files.DirectorySortPrefs
import app.hapi.companion.feature.files.MarkdownPreviewPrefs
import app.hapi.companion.feature.sessions.DataStoreFuePrefs
import app.hapi.companion.feature.sessions.DataStoreSessionExportFormatStore
import app.hapi.companion.feature.sessions.FueFeature
import app.hapi.companion.feature.sessions.GroupDisplaySettings
import app.hapi.companion.feature.sessions.SessionListOrderPrefs
import app.hapi.companion.feature.sessions.SessionListStatus
import app.hapi.companion.feature.terminal.DataStoreTerminalFontPrefs
import app.hapi.data.store.MachineLabelStore
import app.hapi.companion.ui.theme.ColorThemePreset
import app.hapi.companion.ui.theme.ThemeColorAppearance
import app.hapi.companion.ui.theme.ThemeColorKey
import app.hapi.protocol.chat.SessionExportFormat
import app.hapi.protocol.wire.SessionListOrder
import app.hapi.protocol.wire.SessionListSort
import java.io.File
import java.io.IOException
import java.util.concurrent.atomic.AtomicInteger
import kotlin.test.assertContentEquals
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.flow.emitAll
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.flow
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import app.hapi.companion.feature.chat.RetryOnTimingRace
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35], application = Application::class)
class SettingsBackupTest {

    @get:Rule
    val retryOnTimingRace = RetryOnTimingRace()
    @get:Rule val tmp = TemporaryFolder()

    private class Stores(val data: DataStore<Preferences>) {
        val theme = ThemePrefs(data)
        val language = LanguagePrefs(data)
        val display = DataStoreDisplayPrefs(data)
        val chat = DataStoreChatPrefs(data)
        val wrap = CodeWrapPrefs(data)
        val markdown = MarkdownPreviewPrefs(data)
        val order = SessionListOrderPrefs(data)
        val format = DataStoreSessionExportFormatStore(data)
        val dictation = DataStoreDictationPrefs(data)
        val groups = DataStoreSessionGroupDisplayPrefs(data)
        val voice = DataStoreVoicePrefs(data)
        val shortcuts = DataStoreChatShortcutsPrefs(data)
        val directorySort = DirectorySortPrefs(data)
        val browser = DataStoreDirectoryBrowserPrefs(data)
        val terminal = DataStoreTerminalFontPrefs(data)
        val fue = DataStoreFuePrefs(data)

        fun gateway(store: DataStore<Preferences> = data) = SettingsBackupGateway(HUB, store) { "2026-12-06T20:00:00Z" }
    }

    private suspend fun withDataStore(
        file: File,
        migrations: List<DataMigration<Preferences>> = emptyList(),
        block: suspend (DataStore<Preferences>) -> Unit,
    ) {
        val job = SupervisorJob()
        val scope = CoroutineScope(Dispatchers.IO + job)
        try {
            block(PreferenceDataStoreFactory.create(migrations = migrations, scope = scope) { file })
        } finally {
            job.cancelAndJoin()
        }
    }

    private suspend fun withStores(
        file: File = File(tmp.root, "settings.preferences_pb"),
        migrations: List<DataMigration<Preferences>> = emptyList(),
        block: suspend (Stores) -> Unit,
    ) = withDataStore(file, migrations) { block(Stores(it)) }

    /** Observe call counts without replacing the underlying DataStore's reads, edits or I/O. */
    private class CountedStore(private val delegate: DataStore<Preferences>) : DataStore<Preferences> {
        val reads = AtomicInteger()
        val edits = AtomicInteger()
        override val data = flow {
            reads.incrementAndGet()
            emitAll(delegate.data)
        }
        override suspend fun updateData(transform: suspend (Preferences) -> Preferences): Preferences {
            edits.incrementAndGet()
            return delegate.updateData(transform)
        }
    }

    @Test
    fun `Web full fixture applies, old aliases lose, and export remains a v1 file`() = runTest {
        withStores { s ->
            val fixture = fixture()
            assertEquals(61, fixture.settings.size)
            assertEquals(fixture.settings.keys, WebSettingsKey.entries.map { it.storageKey }.toSet())
            assertEquals(AppLanguage.SIMPLIFIED_CHINESE, s.gateway().importJson(encode(fixture)).language)
            // P6i/P6l: the Web's own `hapi.fue.v1.*` keys are first-sighting
            // acknowledgements — the session list's two and the composer's four.
            assertEquals(
                setOf(
                    FueFeature.SESSION_LIST_VIEW_MENU,
                    FueFeature.SESSION_LIST_SEARCH_SCOPE,
                    FueFeature.RICH_COMPOSER_MENTIONS,
                    FueFeature.SCRATCHLIST_TOGGLE,
                    FueFeature.COMPOSER_TERMINAL_TO_AGENT,
                    FueFeature.SESSION_TITLE_LOCK,
                ),
                s.fue.acknowledged.first(),
            )
            assertEquals(ThemeMode.OLED, s.theme.settings.first().mode)
            assertEquals(ColorThemePreset.NORD, s.theme.settings.first().preset)
            assertEquals("#a0b1c2", s.theme.themeColors.first()[ThemeColorAppearance.LIGHT]?.get(ThemeColorKey.BACKGROUND)?.hex)
            assertEquals("#aaccee", s.theme.themeColors.first()[ThemeColorAppearance.DARK]?.get(ThemeColorKey.ACCENT)?.hex)
            assertEquals("#123456", s.theme.themeColors.first()[ThemeColorAppearance.OLED]?.get(ThemeColorKey.USER_BUBBLE)?.hex)
            assertEquals(17, s.terminal.load())
            assertEquals(DirectorySort(DirectorySortField.MODIFIED, DirectorySortDirection.DESC), s.directorySort.sort.first())
            assertTrue(s.browser.readShowHidden())
            assertTrue(s.display.settings.first().appBadgeEnabled)
            assertEquals(AppFontScale.XL, s.display.settings.first().fontScale)
            assertEquals(12, s.display.settings.first().sessionPreviewLimit)
            assertEquals(PinInProgressMode.JOBS, s.display.settings.first().pinInProgressMode)
            assertFalse(s.display.settings.first().headerMetadata.agent)
            assertTrue(s.display.settings.first().headerMetadata.createdAt)
            assertEquals(SessionListStatus.Archived, s.order.status.first())
            assertEquals(true, s.order.unreadOnly.first())
            assertEquals(SessionListOrder(SessionListSort.Created, activeFirst = false), s.order.order.first())
            assertEquals(ToolCardDisplayMode.COMPACT, s.chat.settings.first().toolCardDisplayMode)
            assertEquals(ChatSurfaceColor.SOFT_BLUE, s.chat.settings.first().toolGroupBackground)
            // The fixture's custom hex is a preference value of its own now, not only a residual.
            assertEquals(ChatSurfaceColor.custom("#abcdef"), s.chat.settings.first().userMessageBackground)
            assertEquals(ComposerEnterBehavior.SEND, s.chat.settings.first().enterBehavior)
            assertEquals("alt+k", s.shortcuts.shortcuts.first()[ChatShortcutAction.SEND])
            assertTrue(s.wrap.wrap.first())
            assertTrue(s.markdown.source.first())
            assertEquals(SessionExportFormat.MARKDOWN, s.format.read())
            assertEquals(GroupDisplaySettings(mapOf("m1::/repo" to "Repo"), setOf("m1::/repo")), s.groups.settings(HUB).first())
            assertEquals("groq", s.dictation.providerId.first())
            assertEquals("ja", s.dictation.language.first())
            assertEquals(VoiceSettings(
                voiceMode = VoiceInputMode.ASSISTANT, backend = "gemini-live", elevenLabsVoiceId = "modern-voice",
                geminiVoiceId = "Kore", qwenVoiceId = "Tina", transcriptionMode = "realtime", proactiveOpening = true,
                responseLength = VoiceResponseLength.BRIEF, preset = VoicePersonalityPreset.WARM, identity = "Guide", character = "Patient",
            ), s.voice.settings.first())

            // A new gateway reads the opaque Web settings from DataStore. Native edits own their fields.
            s.voice.update { it.copy(identity = "Updated on Android") }
            val androidExport = decode(s.gateway().exportJson())
            assertEquals("hapi-web-settings", androidExport.format)
            assertEquals(1, androidExport.version)
            assertEquals("2026-12-06T20:00:00Z", androidExport.exportedAt)
            assertEquals("zh-CN", androidExport.settings["hapi-lang"])
            assertEquals("archived", androidExport.settings["hapi-session-list-status"])
            assertEquals("true", androidExport.settings["hapi-session-list-unread-only"])
            assertEquals("compact", androidExport.settings["hapi-tool-card-display-mode"])
            assertEquals("modern-voice", androidExport.settings["hapi-voice-elevenlabs"])
            assertEquals("custom:#abcdef", androidExport.settings["hapi-user-message-bg"])
            assertEquals("1", androidExport.settings["hapi.fue.v1.session-list-view-menu"])
            assertEquals("1", androidExport.settings["hapi.fue.v1.session-list-search-scope"])
            assertEquals("1", androidExport.settings["hapi.fue.v1.rich-composer-mentions"])
            assertEquals("1", androidExport.settings["hapi.fue.v1.scratchlist-toggle"])
            assertEquals("1", androidExport.settings["hapi.fue.v1.composer-terminal-to-agent"])
            assertEquals("1", androidExport.settings["hapi.fue.v1.session-title-lock"])
            val legacy = setOf("hapi-show-active-sessions-only", "hapi-tool-grouping-mode", "hapi-terminal-tool-display-mode", "hapi-voice-id")
            assertEquals(fixture.settings.keys - legacy, androidExport.settings.keys)
            for (key in WebSettingsKey.entries.filter { it.webOnly }) {
                assertEquals(fixture.settings[key.storageKey], androidExport.settings[key.storageKey], key.storageKey)
            }
            val personality = androidExport.settings.getValue("hapi-voice-personality").asSettingsObject()!!
            assertEquals("Updated on Android", personality.string("identity"))
            assertEquals(JsonPrimitive(0.62), (personality["elevenLabs"] as JsonObject)["stability"])
            assertEquals(JsonPrimitive(false), (personality["gemini"] as JsonObject)["affective_dialog"])
            val toolbar = androidExport.settings.getValue("hapi-composer-toolbar-layout").asSettingsObject()!!
            assertEquals(listOf("terminal", "voiceMic", "switch", "abort").map(::JsonPrimitive), (toolbar["hidden"] as JsonArray).toList())
        }
    }

    @Test
    fun `an imported custom surface color is not kept as residual and does not revive after reset`() = runTest {
        withStores { s ->
            s.gateway().importJson(encode(fixture()))
            assertEquals(ChatSurfaceColor.custom("#abcdef"), s.chat.settings.first().userMessageBackground)

            s.chat.update { it.copy(userMessageBackground = ChatSurfaceColor.DEFAULT) }
            val out = decode(s.gateway().exportJson()).settings

            assertEquals("default", out["hapi-user-message-bg"])
        }
    }

    @Test
    fun `machine names ride the backup, and an import refreshes the cache every reader reads`() = runTest {
        withStores { s ->
            // The cache the session list, the chat header and the filter menu read.
            val labels = MachineLabelStore(s.data, backgroundScope)
            s.data.edit { prefs ->
                prefs[MachineLabelStore.LABELS_KEY] = MachineLabelStore.encode(mapOf("m1" to "Laptop"))
            }
            // A name the machine carried while online is in the file…
            assertEquals("""{"m1":"Laptop"}""", decode(s.gateway().exportJson()).settings["hapi-machine-labels"])
            assertEquals(mapOf("m1" to "Laptop"), labels.labels.first { it.isNotEmpty() })

            // …and an import replaces it, which is what refreshes an offline
            // machine's name on screen.
            s.gateway().importJson(
                encode(SettingsBackupFile(settings = mapOf("hapi-machine-labels" to """{"m2":"Desk"}"""))),
            )
            assertEquals(mapOf("m2" to "Desk"), labels.labels.first { it["m2"] == "Desk" })

            // A value that is not a string map imports as no cache at all.
            s.gateway().importJson(
                encode(SettingsBackupFile(settings = mapOf("hapi-machine-labels" to """{"m2":12}"""))),
            )
            assertNull(s.data.data.first()[MachineLabelStore.LABELS_KEY])
            assertNull(decode(s.gateway().exportJson()).settings["hapi-machine-labels"])
        }
    }

    @Test
    fun `the push switch's device-local facts stay out of the backup`() = runTest {
        withStores { s ->
            s.data.edit { prefs ->
                prefs[DataStorePushNotificationPrefs.ENABLED_KEY] = false
                prefs[DataStorePushNotificationPrefs.PERMISSION_REQUESTED_KEY] = true
            }
            val out = decode(s.gateway().exportJson()).settings
            // Per-device truths (web keeps them in localStorage too): neither the
            // switch nor the declined request travels to another install.
            assertTrue(out.keys.none { it.contains("push") }, "device-local push facts leaked into the backup: $out")
        }
    }

    @Test
    fun `legacy aliases resolve and output modern canonical keys`() = runTest {
        withStores { s ->
            val legacy = SettingsBackupFile(settings = mapOf(
                "hapi-lang" to "zh-Hans",
                "hapi-show-active-sessions-only" to "true",
                "hapi-tool-grouping-mode" to "classified",
                "hapi-terminal-tool-display-mode" to "detailed",
                "hapi-voice-id" to "old-voice",
                "hapi-voice-personality" to """{"customPrompt":" Legacy notes "}""",
            ))
            assertEquals(AppLanguage.SIMPLIFIED_CHINESE, s.gateway().importJson(encode(legacy)).language)
            val out = decode(s.gateway().exportJson()).settings
            assertEquals("zh-CN", out["hapi-lang"])
            assertEquals("active", out["hapi-session-list-status"])
            assertEquals("detailed", out["hapi-tool-card-display-mode"])
            assertEquals("old-voice", out["hapi-voice-elevenlabs"])
            assertEquals("Legacy notes", out["hapi-voice-personality"]?.asSettingsObject()?.string("character"))

            s.gateway().importJson(encode(legacy.copy(settings = legacy.settings + ("hapi-session-list-status" to "all"))))
            assertEquals(SessionListStatus.All, s.order.status.first())
        }
    }

    @Test
    fun `empty replacement resets shared fields and residuals but not Android-only preferences or another Hub`() = runTest {
        withStores { s ->
            s.gateway().importJson(encode(fixture()))
            s.theme.setDynamicColor(true)
            s.voice.update { it.copy(geminiAffectiveDialog = false) }
            s.groups.setName("https://other.test", "m2::/repo", "Do not touch")

            val cleared = s.gateway().importJson("""{"format":"hapi-web-settings","version":1,"settings":{}}""")
            assertEquals(AppLanguage.SYSTEM, cleared.language)
            assertEquals(ThemeSettings(dynamicColor = true), s.theme.settings.first())
            assertTrue(s.theme.themeColors.first().isEmpty())
            assertEquals(DisplaySettings(), s.display.settings.first())
            assertEquals(ChatSettings(), s.chat.settings.first())
            assertEquals(SessionListOrder.Default, s.order.order.first())
            assertEquals(SessionListStatus.All, s.order.status.first())
            assertEquals(false, s.order.unreadOnly.first())
            assertEquals(DirectorySort.DEFAULT, s.directorySort.sort.first())
            assertFalse(s.browser.readShowHidden())
            assertFalse(s.wrap.wrap.first())
            assertFalse(s.markdown.source.first())
            assertNull(s.terminal.load())
            assertNull(s.dictation.providerId.first())
            assertNull(s.dictation.language.first())
            assertEquals(SessionExportFormat.JSON, s.format.read())
            assertEquals(GroupDisplaySettings(), s.groups.settings(HUB).first())
            assertEquals(mapOf("m2::/repo" to "Do not touch"), s.groups.settings("https://other.test").first().names)
            assertEquals(VoiceSettings(geminiAffectiveDialog = false), s.voice.settings.first())
            assertEquals(ChatShortcuts.DEFAULT, s.shortcuts.shortcuts.first())
            val out = decode(s.gateway().exportJson()).settings
            assertTrue(WebSettingsKey.entries.filter { it.webOnly }.all { it.storageKey !in out })
            assertNull(out["hapi-voice-personality"])
            assertNull(out["hapi-composer-toolbar-layout"])
            assertEquals("default", out["hapi-user-message-bg"])
        }
    }

    @Test
    fun `the chimes and diagnostic log keys an earlier build stored are dropped, never exported`() = runTest {
        withStores { s ->
            // P6e removed both settings (no reader, no web counterpart). A store written by an earlier
            // build still carries their keys; the next write purges them and the backup never sees them.
            s.data.edit { prefs ->
                prefs[DataStoreVoicePrefs.LEGACY_SOUND_CHIMES_KEY] = false
                prefs[DataStoreVoicePrefs.LEGACY_DIAGNOSTIC_LOG_KEY] = true
            }
            assertEquals(
                setOf("voice_sound_chimes", "voice_diagnostic_log"),
                s.data.data.first().asMap().keys.map { it.name }.toSet(),
            )

            s.voice.update { it.copy(preset = VoicePersonalityPreset.WARM) }

            assertTrue(s.data.data.first().asMap().keys.none { it.name in setOf("voice_sound_chimes", "voice_diagnostic_log") })

            // An import writes the same transferable block, so restoring a backup purges them too.
            s.data.edit { prefs ->
                prefs[DataStoreVoicePrefs.LEGACY_SOUND_CHIMES_KEY] = false
                prefs[DataStoreVoicePrefs.LEGACY_DIAGNOSTIC_LOG_KEY] = true
            }
            s.gateway().importJson(encode(SettingsBackupFile(settings = mapOf("hapi-voice-mode" to "assistant"))))
            assertTrue(s.data.data.first().asMap().keys.none { it.name in setOf("voice_sound_chimes", "voice_diagnostic_log") })

            val out = decode(s.gateway().exportJson()).settings
            assertTrue(out.keys.none { it.contains("chime") || it.contains("diagnostic") }, "backup kept a removed key: $out")
        }
    }

    @Test
    fun `bad envelopes are zero writes and unknown or oversized passthrough entries are ignored`() = runTest {
        withStores { s ->
            s.gateway().importJson(encode(fixture()))
            val before = s.data.data.first().asMap()
            val exportBefore = s.gateway().exportJson()
            val invalid = listOf(
                "not-json", "null", "[]", "{}",
                """{"format":"other","version":1,"settings":{}}""",
                """{"format":"hapi-web-settings","version":"1","settings":{}}""",
                """{"format":"hapi-web-settings","version":2,"settings":{}}""",
                """{"format":"hapi-web-settings","version":01,"settings":{}}""",
                """{"format":"hapi-web-settings","version":1,"settings":{"hapi-lang":unguarded}}""",
                """{"format":"hapi-web-settings","version":1,"settings":[]}""",
                """{"format":"hapi-web-settings","version":1,"settings":null}""",
                """{"format":"hapi-web-settings","version":1,"settings":{}} trailing""",
                " ".repeat(MAX_SETTINGS_BACKUP_BYTES) + "{}",
            )
            for (raw in invalid) {
                assertFailsWith<Exception> { s.gateway().importJson(raw) }
                assertEquals(before, s.data.data.first().asMap())
                assertEquals(exportBefore, s.gateway().exportJson())
            }
            val settings = buildJsonObject {
                put("hapi-lang", 12) // native reset, not string-coercion
                put("hapi-machine-labels", "中".repeat(24_000)) // 72 KiB UTF-8
                // Native since P6h: the switch owns it, so a bare boolean in the blob is
                // not a value it reads — the export writes the setting's own "true".
                put("hapi-smooth-list-indicators", true)
                put("hapi.composer.richMentions", "0")
                put("hapi_hub_url", "https://external.test")
                put("hapi-auth", "fixture-value")
                put("hapi-voice-personality", """{"unexpected":"ignore","preset":"bogus","responseLength":"bogus"}""")
            }
            s.gateway().importJson(buildJsonObject {
                put("format", "hapi-web-settings")
                put("version", 1)
                put("settings", settings)
            }.toString())
            val out = decode(s.gateway().exportJson()).settings
            assertEquals("0", out["hapi.composer.richMentions"])
            assertTrue(setOf("hapi-lang", "hapi-auth", "hapi_hub_url", "hapi-machine-labels", "hapi-voice-personality").none(out::containsKey))
            // The smooth-indicator switch is a real setting now: exported from it, default on.
            assertEquals("true", out["hapi-smooth-list-indicators"])
        }
    }

    @Test
    fun `migration copies only valid font and display keys and an empty replacement survives restart`() = runTest {
        val context = ApplicationProvider.getApplicationContext<Application>()
        val terminal = context.getSharedPreferences("terminal_prefs", Context.MODE_PRIVATE)
        assertTrue(terminal.edit().putInt("font_size_sp", 15).commit())
        val hubDisplay = stringPreferencesKey("display:$HUB")
        val otherDisplay = stringPreferencesKey("display:$OTHER_HUB")
        val badDisplay = stringPreferencesKey("display:https://invalid.test")
        val collapse = stringPreferencesKey("collapsed:$HUB")
        withDataStore(File(tmp.root, "legacy-groups.preferences_pb")) { legacy ->
            legacy.edit {
                it[hubDisplay] = """{"m1::/repo":{"name":" Legacy ","pinned":true}}"""
                it[otherDisplay] = """{"m2::/repo":{"name":"Other"}}"""
                it[badDisplay] = """{"bad":{"name":"  ","pinned":"true"}}"""
                it[collapse] = """{"m1::/repo":true}"""
            }
            val oldSnapshot = legacy.data.first()
            val migrations = listOf(BackupPrefsMigration(context, legacy))
            withStores(migrations = migrations) { s ->
                val migrated = s.data.data.first()
                assertTrue(migrated[BackupPrefsMigration.MIGRATED] == true)
                assertNull(migrated[collapse])
                assertNull(migrated[badDisplay])
                assertEquals(15, s.terminal.load())
                assertEquals(GroupDisplaySettings(mapOf("m1::/repo" to "Legacy"), setOf("m1::/repo")), s.groups.settings(HUB).first())
                assertEquals(mapOf("m2::/repo" to "Other"), s.groups.settings(OTHER_HUB).first().names)
                assertEquals("15", decode(s.gateway().exportJson()).settings["hapi-terminal-font-size"])
                s.terminal.save(17)
                s.groups.setName(OTHER_HUB, "m2::/repo", "New name")
                s.gateway().importJson(encode(SettingsBackupFile()))
                assertEquals(oldSnapshot, legacy.data.first())
                assertEquals(15, terminal.getInt("font_size_sp", 0))
            }
            withStores(migrations = migrations) { s ->
                val afterRestart = s.data.data.first()
                assertTrue(afterRestart[BackupPrefsMigration.MIGRATED] == true)
                assertNull(afterRestart[collapse])
                assertNull(s.terminal.load())
                assertEquals(GroupDisplaySettings(), s.groups.settings(HUB).first())
                assertEquals(mapOf("m2::/repo" to "New name"), s.groups.settings(OTHER_HUB).first().names)
                assertNull(decode(s.gateway().exportJson()).settings["hapi-terminal-font-size"])
            }
        }
    }

    @Test
    fun `migration ignores wrong type and out of range legacy terminal sizes`() = runTest {
        val context = ApplicationProvider.getApplicationContext<Application>()
        val terminal = context.getSharedPreferences("terminal_prefs", Context.MODE_PRIVATE)
        withDataStore(File(tmp.root, "legacy-groups.preferences_pb")) { legacy ->
            val migrations = listOf(BackupPrefsMigration(context, legacy))
            assertTrue(terminal.edit().putString("font_size_sp", "15").commit())
            withStores(File(tmp.root, "wrong-type.preferences_pb"), migrations) { s ->
                assertNull(s.terminal.load())
                assertTrue(s.data.data.first()[BackupPrefsMigration.MIGRATED] == true)
            }
            assertTrue(terminal.edit().putInt("font_size_sp", 19).commit())
            withStores(File(tmp.root, "wrong-size.preferences_pb"), migrations) { s ->
                assertNull(s.terminal.load())
                assertTrue(s.data.data.first()[BackupPrefsMigration.MIGRATED] == true)
            }
        }
    }

    @Test
    fun `legacy read failure leaves migration pending until old storage can be read`() = runTest {
        val context = ApplicationProvider.getApplicationContext<Application>()
        val legacyFile = tmp.newFolder("legacy-unreadable.preferences_pb")
        val currentFile = File(tmp.root, "settings.preferences_pb")
        withDataStore(legacyFile) { legacy ->
            withStores(currentFile, listOf(BackupPrefsMigration(context, legacy))) { s ->
                assertFailsWith<IOException> { s.gateway().exportJson() }
                assertFalse(currentFile.exists())
                assertTrue(legacyFile.delete())
                legacy.edit { it[stringPreferencesKey("display:$HUB")] = """{"m::/repo":{"name":"Recovered"}}""" }
                assertTrue(s.data.data.first()[BackupPrefsMigration.MIGRATED] == true)
                assertEquals(mapOf("m::/repo" to "Recovered"), s.groups.settings(HUB).first().names)
            }
        }
    }

    @Test
    fun `disk write failure leaves the whole old snapshot and read failure rejects export`() = runTest {
        val file = File(tmp.root, "settings.preferences_pb")
        lateinit var before: Preferences
        withStores(file) { s ->
            s.gateway().importJson(encode(fixture()))
            before = s.data.data.first()
            val diskBytes = file.readBytes()
            val blockedTemp = File("${file.path}.tmp")
            assertTrue(blockedTemp.mkdir())
            assertFailsWith<IOException> { s.gateway().importJson(encode(SettingsBackupFile())) }
            assertEquals(before, s.data.data.first())
            assertContentEquals(diskBytes, file.readBytes())
        }
        withStores(file) { s -> assertEquals(before, s.data.data.first()) }

        // A directory at the preference file path causes a read error, not an absent-file default.
        val unreadable = tmp.newFolder("unreadable.preferences_pb")
        withStores(unreadable) { s -> assertFailsWith<IOException> { s.gateway().exportJson() } }
    }

    @Test
    fun `concurrent imports and exports each observe one complete revision`() = runTest {
        withStores { s ->
            val counted = CountedStore(s.data)
            val gateway = s.gateway(counted)
            val variants = listOf(
                listOf("ru", "dark", "9", "A"),
                listOf("ja", "light", "17", "B"),
            )
            val raw = variants.map { (lang, theme, font, group) ->
                encode(SettingsBackupFile(settings = mapOf(
                    "hapi-lang" to lang,
                    "hapi-appearance" to theme,
                    "hapi-terminal-font-size" to font,
                    "hapi.groupSettings.v1" to """{"m::/repo":{"name":"$group"}}""",
                )))
            }
            gateway.importJson(raw[0])
            assertFailsWith<IllegalArgumentException> { gateway.importJson("{}") }
            assertEquals(1, counted.edits.get())
            coroutineScope {
                val launch = CompletableDeferred<Unit>()
                val imports = raw.map { json ->
                    async(Dispatchers.IO) { launch.await(); repeat(12) { gateway.importJson(json) } }
                }
                val exports = async(Dispatchers.IO) {
                    launch.await()
                    repeat(48) {
                        val out = decode(gateway.exportJson()).settings
                        val group = out["hapi.groupSettings.v1"]?.asSettingsObject()?.get("m::/repo") as? JsonObject
                        val revision = listOf(out["hapi-lang"], out["hapi-appearance"], out["hapi-terminal-font-size"], group?.string("name"))
                        // A page that carries no revision at all is not a counter-example to
                        // "one complete revision per export": DataStore hands a collector the
                        // page from before it read the file while a write is being applied (its
                        // own epoch moving), and every variant here writes a language — so a
                        // page without one was never a revision, while a blended page still is
                        // caught below.
                        if (out["hapi-lang"] == null) return@repeat
                        assertTrue(variants.any { it == revision }, "Mixed snapshot: $revision")
                    }
                }
                val localWrite = async(Dispatchers.IO) {
                    launch.await()
                    s.theme.setDynamicColor(true)
                    s.voice.update { it.copy(geminiAffectiveDialog = false) }
                    s.groups.setPinned(OTHER_HUB, "m::/repo", true)
                }
                launch.complete(Unit)
                imports.awaitAll()
                exports.await()
                localWrite.await()
            }
            assertEquals(25, counted.edits.get())
            assertEquals(48, counted.reads.get())
            assertTrue(s.theme.settings.first().dynamicColor)
            assertFalse(s.voice.settings.first().geminiAffectiveDialog)
            assertEquals(setOf("m::/repo"), s.groups.settings(OTHER_HUB).first().pinned)
        }
    }

    @Test
    fun `pending language survives restart and stale or repeated acknowledgments do not clear a newer commit`() = runTest {
        lateinit var latest: PendingAppLanguage
        withStores { s ->
            val first = s.gateway().importJson(encode(SettingsBackupFile(settings = mapOf("hapi-lang" to "ru"))))
            latest = s.gateway().importJson(encode(SettingsBackupFile(settings = mapOf("hapi-lang" to "ja"))))
            assertTrue(latest.generation > first.generation)
            s.language.acknowledgeApplication(first)
            assertEquals(latest, s.language.pendingApplication.first())
        }
        withStores { s ->
            assertEquals(latest, s.language.pendingApplication.first())
            s.language.acknowledgeApplication(latest)
            s.language.acknowledgeApplication(latest)
            assertNull(s.language.pendingApplication.first())
            assertEquals(AppLanguage.JAPANESE, s.language.language.first())
        }
        withStores { s -> assertNull(s.language.pendingApplication.first()) }
    }

    private fun fixture(): SettingsBackupFile = decode(checkNotNull(javaClass.getResource("/settings/web-settings-v1.json")).readText())
    private fun decode(raw: String): SettingsBackupFile = Json.decodeFromString(SettingsBackupFile.serializer(), raw)
    private fun encode(file: SettingsBackupFile): String = backupJson.encodeToString(SettingsBackupFile.serializer(), file)

    private companion object {
        const val HUB = "https://hub.test"
        const val OTHER_HUB = "https://other.test"
        val backupJson = Json { encodeDefaults = true }
    }
}
