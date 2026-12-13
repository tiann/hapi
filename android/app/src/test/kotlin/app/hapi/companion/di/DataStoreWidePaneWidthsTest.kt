package app.hapi.companion.di

import androidx.datastore.preferences.core.PreferenceDataStoreFactory
import java.io.File
import app.hapi.companion.feature.home.WidePaneSide
import app.hapi.companion.feature.home.WIDE_FILES_PANEL_RESIZE_MAX_DP
import app.hapi.companion.feature.home.WIDE_SIDEBAR_RESIZE_MAX_DP
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.test.runTest
import org.junit.Rule
import org.junit.rules.TemporaryFolder

/**
 * The two rail widths over a real temp-file Preferences DataStore (pure JVM):
 * the web's `hapi-sidebar-width` / `hapi-files-panel-width` twins, absent until
 * a drag ends, kept across a cold start, and clamped when what is stored is out
 * of the rail's range.
 */
class DataStoreWidePaneWidthsTest {

    @get:Rule
    val tmp = TemporaryFolder()

    private fun newScope(): CoroutineScope = CoroutineScope(Dispatchers.IO + SupervisorJob())

    private fun storeFile(name: String): File = File(tmp.root, "$name.preferences_pb")

    @Test
    fun `a width is absent until it is dragged, then survives a cold start`() = runTest {
        val file = storeFile("widths")

        val firstScope = newScope()
        try {
            val prefs = WidePaneWidthPrefs(PreferenceDataStoreFactory.create(scope = firstScope) { file })
            assertNull(prefs.sidebarWidth.first(), "an untouched rail keeps the breakpoint pair")
            assertNull(prefs.filesPanelWidth.first())

            prefs.setWidth(WidePaneSide.SIDEBAR, 420)
            prefs.setWidth(WidePaneSide.FILES_PANEL, 480)
            assertEquals(420, prefs.sidebarWidth.first())
            assertEquals(480, prefs.filesPanelWidth.first())
        } finally {
            firstScope.coroutineContext[Job]?.cancelAndJoin()
        }

        // "Second process": a fresh DataStore over the same file.
        val secondScope = newScope()
        try {
            val prefs = WidePaneWidthPrefs(PreferenceDataStoreFactory.create(scope = secondScope) { file })
            assertEquals(420, prefs.sidebarWidth.first())
            assertEquals(480, prefs.filesPanelWidth.first())
        } finally {
            secondScope.coroutineContext[Job]?.cancelAndJoin()
        }
    }

    @Test
    fun `a width outside the rail's range is clamped on the way in and out`() = runTest {
        val scope = newScope()
        try {
            val file = storeFile("clamped")
            val store = PreferenceDataStoreFactory.create(scope = scope) { file }
            val prefs = WidePaneWidthPrefs(store)

            // An old build's bounds, or a hand-edited file.
            prefs.setSidebarWidth(5000)
            prefs.setFilesPanelWidth(10)
            assertEquals(WIDE_SIDEBAR_RESIZE_MAX_DP, prefs.sidebarWidth.first())
            assertEquals(320, prefs.filesPanelWidth.first())
        } finally {
            scope.coroutineContext[Job]?.cancelAndJoin()
        }
    }
}
