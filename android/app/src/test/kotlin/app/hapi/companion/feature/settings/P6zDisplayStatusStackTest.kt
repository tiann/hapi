package app.hapi.companion.feature.settings

import android.app.Application
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsSelected
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import androidx.datastore.preferences.core.PreferenceDataStoreFactory
import androidx.datastore.preferences.core.edit
import androidx.test.core.app.ApplicationProvider
import app.hapi.companion.R
import app.hapi.companion.ui.theme.HapiTheme
import java.io.File
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.test.UnconfinedTestDispatcher
import kotlinx.coroutines.test.runTest
import org.junit.Rule
import org.junit.rules.TemporaryFolder
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/**
 * P6z A — Settings → Display's "Top status bar": `inline` (the default) or
 * `float`, stored and handed to Home.
 *
 * Three things are pinned: the enum's degradation (a junk stored value reads as
 * the default, never as a third state), the DataStore round-trip with the
 * `status_stack_mode` key, and the section itself — its title, its sentence,
 * both choices, and the write a tap makes.
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "en-rUS-w412dp-h1400dp")
class P6zDisplayStatusStackTest {

    @get:Rule
    val compose = createComposeRule()

    @get:Rule
    val tmp = TemporaryFolder()

    private val app get() = ApplicationProvider.getApplicationContext<Application>()

    private fun newScope(): CoroutineScope = CoroutineScope(Dispatchers.IO + SupervisorJob())

    private fun storeFile(name: String): File = File(tmp.root, "$name.preferences_pb")

    @Test
    fun `the default is in place and a junk value reads as it`() {
        assertEquals(StatusStackMode.INLINE, DisplaySettings().statusStackMode)
        assertEquals(StatusStackMode.INLINE, StatusStackMode.fromStorageKey(null))
        assertEquals(StatusStackMode.INLINE, StatusStackMode.fromStorageKey("sideways"))
        assertEquals(StatusStackMode.INLINE, StatusStackMode.fromStorageKey(""))
        assertEquals(StatusStackMode.FLOAT, StatusStackMode.fromStorageKey("float"))
        assertEquals(StatusStackMode.INLINE, StatusStackMode.fromStorageKey("inline"))
        // The stored words are the web's (`hapi-status-stack-mode`).
        assertEquals(listOf("inline", "float"), StatusStackMode.entries.map { it.storageKey })
    }

    @Test
    fun `the mode persists across a cold start and junk degrades to the default`() = runTest {
        val file = storeFile("status-stack")
        val firstScope = newScope()
        try {
            val dataStore = PreferenceDataStoreFactory.create(scope = firstScope) { file }
            val prefs = DataStoreDisplayPrefs(dataStore)
            assertEquals(StatusStackMode.INLINE, prefs.settings.first().statusStackMode)
            assertNull(dataStore.data.first()[DataStoreDisplayPrefs.STATUS_STACK_MODE_KEY], "nothing stored yet")

            prefs.update { it.copy(statusStackMode = StatusStackMode.FLOAT) }
            assertEquals(StatusStackMode.FLOAT, prefs.settings.first().statusStackMode)
            assertEquals("float", dataStore.data.first()[DataStoreDisplayPrefs.STATUS_STACK_MODE_KEY])
        } finally {
            firstScope.coroutineContext[Job]?.cancelAndJoin()
        }

        // "Second process": the same file, a fresh store.
        val secondScope = newScope()
        try {
            val prefs = DataStoreDisplayPrefs(PreferenceDataStoreFactory.create(scope = secondScope) { file })
            assertEquals(StatusStackMode.FLOAT, prefs.settings.first().statusStackMode)
        } finally {
            secondScope.coroutineContext[Job]?.cancelAndJoin()
        }

        // A value no version wrote is not a third mode: it is the default.
        val junkScope = newScope()
        try {
            val dataStore = PreferenceDataStoreFactory.create(scope = junkScope) { storeFile("status-stack-junk") }
            dataStore.edit { it[DataStoreDisplayPrefs.STATUS_STACK_MODE_KEY] = "hover" }
            assertEquals(StatusStackMode.INLINE, DataStoreDisplayPrefs(dataStore).settings.first().statusStackMode)
        } finally {
            junkScope.coroutineContext[Job]?.cancelAndJoin()
        }
    }

    @Test
    fun `the view model writes the mode through the prefs`() = runTest(UnconfinedTestDispatcher()) {
        val prefs = InMemoryDisplayPrefs()
        val viewModel = DisplayViewModel(prefs, backgroundScope)
        assertEquals(StatusStackMode.INLINE, viewModel.settings.value.statusStackMode)
        viewModel.setStatusStackMode(StatusStackMode.FLOAT)
        assertEquals(StatusStackMode.FLOAT, prefs.settings.first().statusStackMode)
        assertEquals(StatusStackMode.FLOAT, viewModel.settings.value.statusStackMode)
        viewModel.setStatusStackMode(StatusStackMode.INLINE)
        assertEquals(StatusStackMode.INLINE, prefs.settings.first().statusStackMode)
    }

    @Test
    fun `the section names the setting, explains both modes and writes the pick`() {
        var picked: StatusStackMode? = null
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                SettingsDisplayContent(
                    settings = DisplaySettings(),
                    onSetSessionPreviewLimit = {},
                    onSetPinInProgressSessions = {},
                    onSetSessionListStatusMode = {},
                    onSetFontScale = {},
                    onSetHeaderMetadata = {},
                    onBack = {},
                    onSetStatusStackMode = { picked = it },
                )
            }
        }
        val title = app.getString(R.string.settings_display_status_stack)
        val description = app.getString(R.string.settings_display_status_stack_description)
        val inline = app.getString(R.string.settings_display_status_stack_inline)
        val float = app.getString(R.string.settings_display_status_stack_float)

        compose.onNodeWithText(title).performScrollTo().assertIsDisplayed()
        compose.onNodeWithText(description).performScrollTo().assertIsDisplayed()
        // The title is the group's own label, not a second line above the choices.
        compose.onNodeWithText(inline).assertIsSelected()
        compose.onNodeWithText(float).performClick()
        assertEquals(StatusStackMode.FLOAT, picked)
    }

    @Test
    fun `the group reflects the stored mode rather than always starting in place`() {
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                SettingsDisplayContent(
                    settings = DisplaySettings(statusStackMode = StatusStackMode.FLOAT),
                    onSetSessionPreviewLimit = {},
                    onSetPinInProgressSessions = {},
                    onSetSessionListStatusMode = {},
                    onSetFontScale = {},
                    onSetHeaderMetadata = {},
                    onBack = {},
                )
            }
        }
        compose.onNodeWithText(app.getString(R.string.settings_display_status_stack_float)).assertIsSelected()
    }
}