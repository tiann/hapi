package app.hapi.companion.feature.settings

import android.app.Application
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithText
import androidx.datastore.preferences.core.PreferenceDataStoreFactory
import androidx.datastore.preferences.core.edit
import androidx.test.core.app.ApplicationProvider
import app.hapi.companion.R
import app.hapi.companion.feature.sessions.SessionListOrderPrefs
import app.hapi.companion.feature.sessions.SessionListStatus
import app.hapi.companion.ui.theme.HapiTheme
import java.io.File
import kotlin.test.assertEquals
import kotlin.test.assertTrue
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.test.runTest
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/**
 * P6b: the Display page's "Active sessions only" switch is gone, as on the web
 * — the lens lives in the session list's own menu. The preference key is not
 * deleted with it: a pre-P6b install still has it stored, and both the list's
 * first read and the backup import fold it into the modern status.
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35], qualifiers = "en-rUS-w412dp-h900dp", application = Application::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
class DisplayActiveOnlyRemovalTest {
    @get:Rule val compose = createComposeRule()
    @get:Rule val tmp = TemporaryFolder()

    private val app = ApplicationProvider.getApplicationContext<Application>()

    @Test
    fun `the display page offers no active-sessions-only switch and keeps its removed strings out of the table`() {
        compose.setContent {
            HapiTheme(darkTheme = false) {
                SettingsDisplayContent(
                    settings = DisplaySettings(),
                    onSetSessionPreviewLimit = {},
                    onSetPinInProgressSessions = {},
                    onSetSessionListStatusMode = {},
                    onSetFontScale = {},
                    onSetHeaderMetadata = {},
                    onBack = {},
                )
            }
        }

        // The section still renders the preferences that stayed…
        compose.onNodeWithText(app.getString(R.string.settings_display_preview_limit)).assertExists()
        compose.onNodeWithText(app.getString(R.string.settings_display_pin_in_progress)).assertExists()
        // …and the removed switch's copy is gone from the resources, so no locale
        // can resurrect it.
        for (name in listOf("settings_display_active_only", "settings_display_active_only_description")) {
            assertEquals(0, app.resources.getIdentifier(name, "string", app.packageName), name)
        }
    }

    @Test
    fun `a display write leaves the legacy active-only key for the list to migrate`() = runTest {
        val file = File(tmp.root, "display-legacy.preferences_pb")
        val scope = CoroutineScope(Dispatchers.IO + SupervisorJob())
        try {
            val dataStore = PreferenceDataStoreFactory.create(scope = scope) { file }
            // An install from before P6b: the switch wrote the boolean.
            dataStore.edit { prefs -> prefs[DataStoreDisplayPrefs.SHOW_ACTIVE_ONLY_KEY] = true }

            // Every Display subpage setter writes the whole settings object; none of
            // them may overwrite or drop the legacy value before the list folds it in.
            DataStoreDisplayPrefs(dataStore).update { it.copy(compactRows = true) }
            assertTrue(dataStore.data.first()[DataStoreDisplayPrefs.SHOW_ACTIVE_ONLY_KEY] == true)
            assertEquals(SessionListStatus.Active, SessionListOrderPrefs(dataStore).status.first())

            // The list's own menu is the single writer now: the first status it saves
            // retires the legacy key (web's behaviour too).
            SessionListOrderPrefs(dataStore).setStatus(SessionListStatus.All)
            assertEquals(null, dataStore.data.first()[DataStoreDisplayPrefs.SHOW_ACTIVE_ONLY_KEY])
            assertEquals(SessionListStatus.All, SessionListOrderPrefs(dataStore).status.first())
        } finally {
            scope.coroutineContext[Job]?.cancelAndJoin()
        }
    }
}
