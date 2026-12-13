package app.hapi.companion.feature.settings

import androidx.datastore.preferences.core.PreferenceDataStoreFactory
import app.hapi.protocol.wire.TranscriptionCredentialStatus
import app.hapi.protocol.wire.VoiceCredentialEntry
import app.hapi.protocol.wire.openAiCompatibleCredentialStatus
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.test.runTest
import org.junit.Rule
import org.junit.rules.TemporaryFolder
import java.io.File

/**
 * The General page's push switch (web `PushNotificationsControl` over
 * `usePushNotifications`): the four-state line's precedence, what the switch
 * shows and allows, the two moves against fake hubs, and the local flag's
 * persistence — the flag the registrar's token source reads.
 */
class PushNotificationsSettingTest {

    @get:Rule
    val tmp = TemporaryFolder()

    private fun newScope(): CoroutineScope = CoroutineScope(Dispatchers.IO + SupervisorJob())

    private fun storeFile(name: String): File = File(tmp.root, "$name.preferences_pb")

    @Test
    fun `the line under the switch follows the web order - unsupported, denied, failure, description`() {
        fun notice(supported: Boolean, permission: PushNotificationPermission, requested: Boolean = false, failed: Boolean = false) =
            pushNotificationNotice(supported, permission, requested, failed)

        assertEquals(PushNotificationNotice.UNSUPPORTED, notice(supported = false, permission = PushNotificationPermission.DENIED, failed = true))
        assertEquals(PushNotificationNotice.DENIED, notice(supported = true, permission = PushNotificationPermission.DENIED, failed = true))
        assertEquals(PushNotificationNotice.FAILED, notice(supported = true, permission = PushNotificationPermission.GRANTED, failed = true))
        assertEquals(PushNotificationNotice.DESCRIPTION, notice(supported = true, permission = PushNotificationPermission.GRANTED))
        // Not granted yet is not denied until the user asked from this screen — the switch may still ask.
        assertEquals(PushNotificationNotice.DESCRIPTION, notice(supported = true, permission = PushNotificationPermission.NOT_GRANTED))
        assertEquals(PushNotificationNotice.FAILED, notice(supported = true, permission = PushNotificationPermission.NOT_GRANTED, failed = true))
        assertEquals(PushNotificationNotice.DENIED, notice(supported = true, permission = PushNotificationPermission.NOT_GRANTED, requested = true))
    }

    @Test
    fun `the switch is on only while registered and granted, and off while unsupported, denied or busy`() {
        fun sw(supported: Boolean = true, permission: PushNotificationPermission = PushNotificationPermission.GRANTED, registered: Boolean = true, requested: Boolean = false, failed: Boolean = false, busy: Boolean = false): PushNotificationSwitch {
            val notice = pushNotificationNotice(supported, permission, requested, failed)
            return pushNotificationSwitch(supported, permission, registered, notice, busy)
        }

        assertTrue(sw().checked && sw().enabled)
        assertFalse(sw(registered = false).checked)
        // Web: `isSubscribed` is false until the browser lets notifications through.
        assertFalse(sw(permission = PushNotificationPermission.NOT_GRANTED).checked)
        assertTrue(sw(permission = PushNotificationPermission.NOT_GRANTED).enabled)
        val denied = sw(permission = PushNotificationPermission.DENIED)
        assertFalse(denied.checked || denied.enabled)
        assertFalse(sw(requested = true, permission = PushNotificationPermission.NOT_GRANTED).enabled)
        assertFalse(sw(busy = true).enabled)
        val unsupported = sw(supported = false)
        assertFalse(unsupported.checked || unsupported.enabled)
        // A failure keeps the switch usable so the user can retry.
        assertTrue(sw(failed = true).enabled)
    }

    @Test
    fun `the ui state derives its notice and switch from the same inputs`() {
        val state = PushNotificationsUiState(
            supported = true,
            permission = PushNotificationPermission.NOT_GRANTED,
            registered = true,
            permissionRequested = true,
        )
        assertEquals(PushNotificationNotice.DENIED, state.notice)
        assertFalse(state.toggle.checked)
        assertFalse(state.toggle.enabled)
    }

    @Test
    fun `turning on opens the gate first, then registers every paired hub`() = runTest {
        val calls = mutableListOf<String>()
        val prefs = InMemoryPushNotificationPrefs(initial = false)
        val toggle = PushNotificationsToggle(
            scope = backgroundScope,
            prefs = prefs,
            pairedHubs = { listOf("https://a.example", "https://b.example") },
            registerHub = { hub -> calls += "register $hub"; check(prefs.isEnabled()) },
            unregisterHub = { hub -> calls += "unregister $hub" },
        )

        toggle.setEnabled(true)
        toggle.busy.first { !it }

        assertEquals(listOf("register https://a.example", "register https://b.example"), calls)
        assertTrue(prefs.isEnabled())
        assertFalse(toggle.failed.value)
    }

    @Test
    fun `turning off unregisters from every hub while the gate is open, then closes it`() = runTest {
        val calls = mutableListOf<String>()
        val prefs = InMemoryPushNotificationPrefs(initial = true)
        val toggle = PushNotificationsToggle(
            scope = backgroundScope,
            prefs = prefs,
            pairedHubs = { listOf("https://a.example", "https://b.example") },
            registerHub = { hub -> calls += "register $hub" },
            unregisterHub = { hub ->
                // The DELETE still authenticates through the credential: the gate must still be open here.
                check(prefs.isEnabled())
                calls += "unregister $hub"
            },
        )

        toggle.setEnabled(false)
        toggle.busy.first { !it }

        assertEquals(listOf("unregister https://a.example", "unregister https://b.example"), calls)
        assertFalse(prefs.isEnabled())
    }

    @Test
    fun `an unregister failure keeps the gate open and marks failed so the user can retry`() = runTest {
        val prefs = InMemoryPushNotificationPrefs(initial = true)
        val toggle = PushNotificationsToggle(
            scope = backgroundScope,
            prefs = prefs,
            pairedHubs = { listOf("https://a.example") },
            registerHub = {},
            unregisterHub = { throw IllegalStateException("hub down") },
        )

        toggle.setEnabled(false)
        toggle.busy.first { !it }

        assertTrue(prefs.isEnabled())
        assertTrue(toggle.failed.value)
    }

    @Test
    fun `a failed registration leaves the switch off, and one tap retries it`() = runTest {
        var attempts = 0
        val prefs = InMemoryPushNotificationPrefs(initial = false)
        val toggle = PushNotificationsToggle(
            scope = backgroundScope,
            prefs = prefs,
            pairedHubs = { listOf("https://a.example") },
            registerHub = { if (++attempts == 1) throw IllegalStateException("offline") },
            unregisterHub = {},
        )

        toggle.setEnabled(true)
        toggle.busy.first { !it }
        assertTrue(toggle.failed.value)
        // Web persists "on" only after the hub registration succeeded: a failed
        // move is rolled back, so the switch does not claim push works.
        assertFalse(prefs.isEnabled())

        toggle.setEnabled(true)
        toggle.busy.first { !it }
        assertFalse(toggle.failed.value)
        assertTrue(prefs.isEnabled())
        assertEquals(2, attempts)
    }

    @Test
    fun `a registration that fails halfway rolls back for every hub`() = runTest {
        val registered = mutableListOf<String>()
        val prefs = InMemoryPushNotificationPrefs(initial = false)
        val toggle = PushNotificationsToggle(
            scope = backgroundScope,
            prefs = prefs,
            pairedHubs = { listOf("https://a.example", "https://b.example") },
            registerHub = { hub ->
                registered += hub
                if (hub == "https://b.example") throw IllegalStateException("hub down")
            },
            unregisterHub = {},
        )

        toggle.setEnabled(true)
        toggle.busy.first { !it }

        assertEquals(listOf("https://a.example", "https://b.example"), registered)
        assertTrue(toggle.failed.value)
        assertFalse(prefs.isEnabled())
    }

    @Test
    fun `one move at a time - a second tap while one is out is dropped`() = runTest {
        val gate = kotlinx.coroutines.CompletableDeferred<Unit>()
        val prefs = InMemoryPushNotificationPrefs(initial = false)
        var registrations = 0
        val toggle = PushNotificationsToggle(
            scope = backgroundScope,
            prefs = prefs,
            pairedHubs = { listOf("https://a.example") },
            registerHub = { gate.await(); registrations++ },
            unregisterHub = {},
        )

        toggle.setEnabled(true)
        assertTrue(toggle.busy.value)
        toggle.setEnabled(false)
        toggle.setEnabled(true)
        gate.complete(Unit)
        toggle.busy.first { !it }

        assertEquals(1, registrations)
        assertTrue(prefs.isEnabled())
    }

    @Test
    fun `a declined request persists, so re-entering the page still points at the system settings`() = runTest {
        val file = storeFile("push-permission")
        val firstScope = newScope()
        try {
            val first = DataStorePushNotificationPrefs(PreferenceDataStoreFactory.create(scope = firstScope) { file })
            assertFalse(first.isPermissionRequested())
            // The tap asked the OS; the prompt was declined and the permission stayed ungranted.
            first.markPermissionRequested()
            assertTrue(first.isPermissionRequested())
        } finally {
            firstScope.coroutineContext[Job]?.cancelAndJoin()
        }

        // "Second process": the page is opened again — the standing is a fact, not a composition.
        val secondScope = newScope()
        try {
            val second = DataStorePushNotificationPrefs(PreferenceDataStoreFactory.create(scope = secondScope) { file })
            val state = PushNotificationsUiState(
                supported = true,
                permission = PushNotificationPermission.NOT_GRANTED,
                registered = false,
                permissionRequested = second.isPermissionRequested(),
            )
            assertEquals(PushNotificationNotice.DENIED, state.notice)
            assertFalse(state.toggle.checked)
            // Denied disables the switch: the fix is the system Settings page, not another prompt.
            assertFalse(state.toggle.enabled)
        } finally {
            secondScope.coroutineContext[Job]?.cancelAndJoin()
        }
    }

    @Test
    fun `the flag reads on until turned off and persists off across a cold start`() = runTest {
        val file = storeFile("push")
        val firstScope = newScope()
        try {
            val first = DataStorePushNotificationPrefs(PreferenceDataStoreFactory.create(scope = firstScope) { file })
            assertTrue(first.enabled.first())
            assertTrue(first.isEnabled())
            first.setEnabled(false)
            assertFalse(first.enabled.first())
        } finally {
            firstScope.coroutineContext[Job]?.cancelAndJoin()
        }

        // "Second process": a fresh DataStore over the same file.
        val secondScope = newScope()
        try {
            val second = DataStorePushNotificationPrefs(PreferenceDataStoreFactory.create(scope = secondScope) { file })
            assertFalse(second.isEnabled())
            second.setEnabled(true)
            assertTrue(second.enabled.first())
        } finally {
            secondScope.coroutineContext[Job]?.cancelAndJoin()
        }
    }
}

/** The Voice credentials panel's pure halves (web `transcriptionProviders.ts`, `statusForProvider`, the max-duration check). */
class VoiceCredentialsLogicTest {

    private val compatible = openAiCompatibleCredentialStatus(baseUrl = "https://gateway.invalid/v1", model = "whisper-1")

    @Test
    fun `dictation providers are the curated presets plus legacy ones only while the hub holds their keys`() {
        assertEquals(listOf("elevenlabs", "openai", "groq"), DICTATION_PROVIDER_PRESETS)
        assertEquals(DICTATION_PROVIDER_PRESETS, dictationOnboardProviders(null))
        assertEquals(DICTATION_PROVIDER_PRESETS, dictationOnboardProviders(TranscriptionCredentialStatus()))

        // Deepgram only once configured; the endpoint on any of its three fields (a partial entry stays manageable).
        assertEquals(
            listOf("elevenlabs", "openai", "groq", "deepgram"),
            dictationOnboardProviders(TranscriptionCredentialStatus(deepgram = VoiceCredentialEntry(configured = true))),
        )
        assertEquals(
            listOf("elevenlabs", "openai", "groq", "openai-compatible"),
            dictationOnboardProviders(TranscriptionCredentialStatus(openaiCompatible = compatible)),
        )
        assertEquals(
            listOf("elevenlabs", "openai", "groq", "openai-compatible"),
            dictationOnboardProviders(TranscriptionCredentialStatus(openaiCompatible = openAiCompatibleCredentialStatus(credential = VoiceCredentialEntry(configured = true)))),
        )
        assertFalse(hasOpenAICompatibleCredentials(TranscriptionCredentialStatus(openaiCompatible = openAiCompatibleCredentialStatus(baseUrl = " "))))
        assertEquals(listOf("elevenlabs", "openai", "groq"), dictationOnboardProviders(TranscriptionCredentialStatus(deepgram = VoiceCredentialEntry())))

        assertEquals(ASSISTANT_CREDENTIAL_PROVIDERS, credentialProviders(VoiceInputMode.ASSISTANT, null))
        assertEquals(DICTATION_PROVIDER_PRESETS, credentialProviders(VoiceInputMode.DICTATION, null))
    }

    @Test
    fun `standing follows statusForProvider, the endpoint standing on all three fields`() {
        val status = TranscriptionCredentialStatus(
            openai = VoiceCredentialEntry(configured = true, hint = "sk-…1234", source = "env", editable = false),
            elevenlabs = VoiceCredentialEntry(configured = true, hint = "el-…5678", source = "settings"),
            openaiCompatible = openAiCompatibleCredentialStatus(
                configured = compatible.configured,
                baseUrl = compatible.baseUrl,
                model = compatible.model,
                credential = VoiceCredentialEntry(editable = false),
                source = compatible.source,
                baseUrlEditable = false,
                modelEditable = false,
            ),
        )

        assertEquals(CredentialStanding(true, "sk-…1234", "env", false), credentialStanding(status, "openai"))
        assertEquals(CredentialStanding(true, "el-…5678", "settings", true), credentialStanding(status, "elevenlabs"))
        assertEquals(CredentialStanding(false, null, "none", true), credentialStanding(status, "groq"))
        assertEquals(CredentialStanding(false, null, "none", true), credentialStanding(status, "gemini-live"))
        // Locked on every field → not editable.
        assertEquals(CredentialStanding(false, null, "none", false), credentialStanding(status, "openai-compatible"))
        // The hub's own configured flag and source decide, with the key's hint.
        assertEquals(
            CredentialStanding(true, "k", "settings", true),
            credentialStanding(
                status.copy(
                    openaiCompatible = openAiCompatibleCredentialStatus(
                        configured = true,
                        source = "settings",
                        credential = VoiceCredentialEntry(configured = true, hint = "k", source = "settings"),
                    ),
                ),
                "openai-compatible",
            ),
        )
        assertNull(credentialStanding(status, "unknown"))
        assertNull(credentialStanding(null, "openai"))
    }

    @Test
    fun `max duration is a whole number of seconds inside the web range`() {
        assertEquals(60, parseVoiceMaxDuration("60"))
        assertEquals(7200, parseVoiceMaxDuration(" 7200 "))
        assertEquals(1800, parseVoiceMaxDuration("1800"))
        assertNull(parseVoiceMaxDuration("59"))
        assertNull(parseVoiceMaxDuration("7201"))
        assertNull(parseVoiceMaxDuration("1800.5"))
        assertNull(parseVoiceMaxDuration(""))
        assertNull(parseVoiceMaxDuration("abc"))
        assertEquals(60, VOICE_MAX_DURATION_MIN_SECONDS)
        assertEquals(7200, VOICE_MAX_DURATION_MAX_SECONDS)
        assertEquals(1800, VOICE_MAX_DURATION_DEFAULT_SECONDS)
    }

    @Test
    fun `a locale tag maps onto the app languages by its primary subtag`() {
        assertEquals(AppLanguage.SIMPLIFIED_CHINESE, appLanguageForLocaleTag("zh-Hans-CN"))
        assertEquals(AppLanguage.SIMPLIFIED_CHINESE, appLanguageForLocaleTag("zh"))
        assertEquals(AppLanguage.RUSSIAN, appLanguageForLocaleTag("ru-RU"))
        assertEquals(AppLanguage.JAPANESE, appLanguageForLocaleTag("ja-JP"))
        assertEquals(AppLanguage.ENGLISH, appLanguageForLocaleTag("en-GB"))
        assertEquals(AppLanguage.ENGLISH, appLanguageForLocaleTag("fr-FR"))
    }
}
