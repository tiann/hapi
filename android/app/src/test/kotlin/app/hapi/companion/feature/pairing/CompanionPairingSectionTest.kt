package app.hapi.companion.feature.pairing

import android.app.Application
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.datastore.core.DataStore
import androidx.datastore.preferences.core.PreferenceDataStoreFactory
import androidx.datastore.preferences.core.Preferences
import androidx.test.core.app.ApplicationProvider
import app.hapi.companion.R
import app.hapi.companion.feature.settings.CodeWrapPrefs
import app.hapi.companion.feature.settings.SettingsBackupFile
import app.hapi.companion.feature.settings.SettingsBackupGateway
import app.hapi.companion.ui.theme.HapiTheme
import app.hapi.data.auth.CredentialStore
import app.hapi.data.auth.HubCredentials
import app.hapi.data.auth.InMemoryCredentialStore
import java.io.File
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.Json
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/**
 * P6k: Settings → General's pairing card (web `CompanionPairing.tsx`) — the
 * reveal gate that keeps the token off screen until asked for, the no-token
 * line a passkey-only sign-in gets, what the copy button hands the clipboard,
 * and the promise that none of it reaches `SettingsBackup`.
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "en-rUS-w412dp-h900dp", application = Application::class)
class CompanionPairingSectionTest {

    @get:Rule val compose = createComposeRule()
    @get:Rule val tmp = TemporaryFolder()

    private val app: Application get() = ApplicationProvider.getApplicationContext()

    private val hub = "https://hub.example:8443"
    private val token = "abc123:default"

    private val deepLink = "hapicompanion://bind?hub=https%3A%2F%2Fhub.example%3A8443&code=abc123%3Adefault"

    private fun mount(
        tokenState: CompanionPairingToken,
        hubUrl: String = hub,
        copy: (String) -> Boolean = { true },
    ) {
        compose.setContent {
            HapiTheme(darkTheme = false) {
                CompanionPairingContent(credential = tokenState, hubUrl = hubUrl, copy = copy)
            }
        }
    }

    @Test
    fun `the link and the QR stay hidden behind the reveal gate`() {
        mount(CompanionPairingToken.Known(token))

        compose.onNodeWithTag(COMPANION_TAG_REVEAL).assertIsDisplayed()
        compose.onNodeWithTag(COMPANION_TAG_LINK).assertDoesNotExist()
        compose.onNodeWithTag(COMPANION_TAG_QR).assertDoesNotExist()
        // Nothing of the token is on screen before the gate opens.
        compose.onNodeWithText(deepLink).assertDoesNotExist()
        assertTrue(compose.onAllNodesWithText(token).fetchSemanticsNodes().isEmpty(), "the raw token is on screen")

        compose.onNodeWithTag(COMPANION_TAG_REVEAL).performClick()
        compose.onNodeWithTag(COMPANION_TAG_QR).assertIsDisplayed()
        compose.onNodeWithTag(COMPANION_TAG_LINK).assertIsDisplayed()
        compose.onNodeWithText(deepLink).assertIsDisplayed()
        assertEquals(CompanionPairingLink.build(hub, token), deepLink)

        // …and closes again, so a card left open does not keep the token up.
        compose.onNodeWithTag(COMPANION_TAG_HIDE).performClick()
        compose.onNodeWithTag(COMPANION_TAG_LINK).assertDoesNotExist()
        compose.onNodeWithTag(COMPANION_TAG_REVEAL).assertIsDisplayed()
    }

    @Test
    fun `a passkey-only hub shows the no-token line instead of a card that cannot pair`() {
        mount(CompanionPairingToken.Known(credential = null))

        compose.onNodeWithTag(COMPANION_TAG_NO_TOKEN).assertIsDisplayed()
        compose.onNodeWithText(app.getString(R.string.settings_companion_no_token)).assertIsDisplayed()
        compose.onNodeWithTag(COMPANION_TAG_REVEAL).assertDoesNotExist()
        compose.onNodeWithTag(COMPANION_TAG_LINK).assertDoesNotExist()
        // The hub origin alone is not a pairing code.
        compose.onNodeWithText(hub).assertDoesNotExist()
    }

    @Test
    fun `an empty token is the same no-token case as a missing one`() {
        mount(CompanionPairingToken.Known("   "))
        compose.onNodeWithTag(COMPANION_TAG_NO_TOKEN).assertIsDisplayed()
        compose.onNodeWithTag(COMPANION_TAG_REVEAL).assertDoesNotExist()
    }

    @Test
    fun `while the store has not answered the card claims neither pairing state`() {
        mount(CompanionPairingToken.Loading)
        compose.onNodeWithTag(COMPANION_TAG_NO_TOKEN).assertDoesNotExist()
        compose.onNodeWithTag(COMPANION_TAG_REVEAL).assertDoesNotExist()
        compose.onNodeWithTag(COMPANION_TAG_LINK).assertDoesNotExist()
    }

    @Test
    fun `copy hands the clipboard the whole deeplink and says so`() {
        var copied: String? = null
        mount(CompanionPairingToken.Known(token), copy = { value -> copied = value; true })

        compose.onNodeWithTag(COMPANION_TAG_REVEAL).performClick()
        compose.onNodeWithTag(COMPANION_TAG_COPY).performClick()

        assertEquals(deepLink, copied)
        compose.onNodeWithText(app.getString(R.string.settings_companion_copied)).assertIsDisplayed()
    }

    @Test
    fun `a clipboard that refuses leaves the button saying Copy link`() {
        var copied: String? = null
        mount(CompanionPairingToken.Known(token), copy = { value -> copied = value; false })

        compose.onNodeWithTag(COMPANION_TAG_REVEAL).performClick()
        compose.onNodeWithTag(COMPANION_TAG_COPY).performClick()

        assertEquals(deepLink, copied)
        compose.onNodeWithText(app.getString(R.string.settings_companion_copy)).assertIsDisplayed()
    }

    @Test
    fun `nothing the card shows reaches the settings backup`() {
        val file = File(tmp.root, "settings.preferences_pb")
        val job = SupervisorJob()
        val scope = CoroutineScope(Dispatchers.IO + job)
        try {
            val dataStore: DataStore<Preferences> = PreferenceDataStoreFactory.create(scope = scope) { file }
            // A real preference, so the export below is a populated file rather than an empty one.
            runBlocking { CodeWrapPrefs(dataStore).setWrap(true) }
            val gateway = SettingsBackupGateway(hub, dataStore) { "2026-12-10T20:00:00Z" }
            val before = runBlocking { gateway.exportJson() }

            var copied: String? = null
            mount(CompanionPairingToken.Known(token), copy = { value -> copied = value; true })
            compose.onNodeWithTag(COMPANION_TAG_REVEAL).performClick()
            compose.onNodeWithTag(COMPANION_TAG_COPY).performClick()
            compose.waitForIdle()
            assertEquals(deepLink, copied)

            val after = runBlocking { gateway.exportJson() }
            // The card persisted nothing at all: the export is the same file it was before it was opened.
            assertEquals(before, after)
            assertEquals(setOf(CodeWrapPrefs.WRAP_KEY), runBlocking { dataStore.data.first().asMap().keys })

            // And the backup's allowlist never carries the credential, the link, or the pairing's own state.
            assertFalse(after.contains(token), "the access token is in the backup: $after")
            assertFalse(after.contains(deepLink), "the deeplink is in the backup: $after")
            assertFalse(after.contains("hapicompanion"), "the pairing scheme is in the backup: $after")
            assertFalse(after.contains("companion"), "a pairing key is in the backup: $after")
            assertFalse(after.contains("pairing"), "a pairing key is in the backup: $after")
            val backup = Json.decodeFromString(SettingsBackupFile.serializer(), after)
            assertTrue(backup.settings.isNotEmpty(), "the fixture export is empty, so the check proves nothing")
        } finally {
            runBlocking { job.cancelAndJoin() }
        }
    }

    @Test
    fun `the card's token comes from the hub's own stored credential`() {
        val store: CredentialStore = InMemoryCredentialStore()
        store.set(HubCredentials(hubUrl = hub, accessToken = token))
        assertEquals(CompanionPairingToken.Known(token), readCompanionPairingToken(store, hub))
        // Any spelling of the same origin hits the same credentials (the store normalizes).
        assertEquals(CompanionPairingToken.Known(token), readCompanionPairingToken(store, "https://hub.example:8443/"))
        // Passkey-only entries have no access credential: the no-credential line.
        store.set(HubCredentials(hubUrl = "https://other.example", passkeySession = "session"))
        assertEquals(
            CompanionPairingToken.Known(credential = null),
            readCompanionPairingToken(store, "https://other.example"),
        )
        // An unknown hub, and no hub at all.
        assertEquals(CompanionPairingToken.Known(credential = null), readCompanionPairingToken(store, "https://nope.example"))
        assertEquals(CompanionPairingToken.Known(credential = null), readCompanionPairingToken(store, "  "))
    }
}
