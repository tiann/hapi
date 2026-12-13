package app.hapi.companion.di

import androidx.datastore.core.DataStore
import androidx.datastore.preferences.core.Preferences
import androidx.datastore.preferences.core.edit
import androidx.datastore.preferences.core.emptyPreferences
import androidx.datastore.preferences.core.intPreferencesKey
import app.hapi.companion.feature.home.WidePaneSide
import app.hapi.companion.feature.home.clampWidePaneWidth
import java.io.IOException
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.catch
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.map

/**
 * The wide workspace's rail widths over the app-wide `hapi_prefs` DataStore —
 * the Android twin of the web's two localStorage keys `hapi-sidebar-width` and
 * `hapi-files-panel-width` (written by `useSidebarResize` when a drag ends).
 *
 * App-wide, not per hub or per session: the web has one width per rail for the
 * whole browser profile, and a rail dragged on one hub's session list stays that
 * wide on the next hub's.
 *
 * A width the finger never set is absent (null): the layout falls back to the
 * breakpoint's pair (`wideSidebarWidth` / `wideFilesPanelWidth`). A stored value
 * outside the rail's range — an old build's bounds, a hand-edited file — is
 * clamped on read, as the web clamps whatever `localStorage` answered.
 */
class WidePaneWidthPrefs(private val dataStore: DataStore<Preferences>) {

    /** Sidebar width in dp; null until someone drags the sidebar's handle. */
    val sidebarWidth: Flow<Int?> = dataStore.data
        .catch { error -> if (error is IOException) emit(emptyPreferences()) else throw error }
        .map { prefs -> prefs[SIDEBAR_KEY]?.let { clampWidePaneWidth(WidePaneSide.SIDEBAR, it) } }
        .distinctUntilChanged()

    /** Files-panel width in dp; null until someone drags the panel's handle. */
    val filesPanelWidth: Flow<Int?> = dataStore.data
        .catch { error -> if (error is IOException) emit(emptyPreferences()) else throw error }
        .map { prefs -> prefs[FILES_PANEL_KEY]?.let { clampWidePaneWidth(WidePaneSide.FILES_PANEL, it) } }
        .distinctUntilChanged()

    suspend fun setSidebarWidth(widthDp: Int) {
        val clamped = clampWidePaneWidth(WidePaneSide.SIDEBAR, widthDp)
        dataStore.edit { it[SIDEBAR_KEY] = clamped }
    }

    suspend fun setFilesPanelWidth(widthDp: Int) {
        val clamped = clampWidePaneWidth(WidePaneSide.FILES_PANEL, widthDp)
        dataStore.edit { it[FILES_PANEL_KEY] = clamped }
    }

    /** Record the width of whichever rail a drag ended on (the scaffold's one callback). */
    suspend fun setWidth(side: WidePaneSide, widthDp: Int) {
        when (side) {
            WidePaneSide.SIDEBAR -> setSidebarWidth(widthDp)
            WidePaneSide.FILES_PANEL -> setFilesPanelWidth(widthDp)
        }
    }

    companion object {
        val SIDEBAR_KEY: Preferences.Key<Int> = intPreferencesKey("wide_sidebar_width_dp")
        val FILES_PANEL_KEY: Preferences.Key<Int> = intPreferencesKey("wide_files_panel_width_dp")
    }
}
