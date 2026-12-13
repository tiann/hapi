package app.hapi.companion.feature.settings

import android.app.Application
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.mutableStateOf
import androidx.compose.ui.platform.LocalUriHandler
import androidx.compose.ui.platform.UriHandler
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.test.SemanticsMatcher
import androidx.compose.ui.test.assert
import androidx.compose.ui.test.assertContentDescriptionEquals
import androidx.compose.ui.test.assertCountEquals
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import app.hapi.companion.ui.theme.HapiTheme
import app.hapi.protocol.wire.SqliteStorageUsageResponse
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlinx.coroutines.flow.MutableStateFlow
import org.junit.Rule
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "en-rUS-w412dp-h900dp", application = Application::class)
class StorageScreenTest {
    @get:Rule val compose = createComposeRule()

    @Test
    fun `weak network keeps last chart, but a forbidden response removes it`() {
        val use = SqliteStorageUsageResponse("/first/db.sqlite", 5L, 2L, 1L, 8L)
        val source = MutableStateFlow<StorageUiState>(StorageUiState.Loading)
        var refreshes = 0
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                StorageDashboard(rememberStoragePresentation(source), onRefresh = { refreshes++ }, onBack = {})
            }
        }
        compose.onNodeWithText("Refreshing…").assertIsNotEnabled()
        compose.onNodeWithTag("storage-pie").assertDoesNotExist()
        compose.runOnIdle { source.value = StorageUiState.Data(use) }
        compose.onNodeWithText("/first/db.sqlite").assertExists()
        compose.onNodeWithText("Refresh").performClick()
        compose.runOnIdle {
            assertEquals(1, refreshes)
            source.value = StorageUiState.Data(use, isRefreshing = true)
        }
        compose.onNodeWithTag("storage-pie").assertExists()
        compose.onNodeWithText("Refreshing…").assertIsNotEnabled()
        compose.runOnIdle { source.value = StorageUiState.Data(use, refreshError = "Offline") }
        compose.onNodeWithText("Unable to load storage usage").assertExists()
        compose.onNodeWithText("Offline").assertExists()
        compose.onNodeWithText("/first/db.sqlite").assertExists()
        compose.runOnIdle { source.value = StorageUiState.Error("403", isForbidden = true) }
        compose.onNodeWithTag("storage-pie").assertDoesNotExist()
        compose.onNodeWithText("/first/db.sqlite").assertDoesNotExist()
        compose.onNodeWithText("This dashboard is only available to the hub owner (default namespace).").assertExists()
    }

    @Test
    fun `changed source has no prior hub chart`() {
        val use = SqliteStorageUsageResponse("/first/db.sqlite", 5L, 2L, 1L, 8L)
        val first = MutableStateFlow<StorageUiState>(StorageUiState.Data(use))
        val second = MutableStateFlow<StorageUiState>(StorageUiState.Error("Offline", isForbidden = false))
        val source = mutableStateOf(first)
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                StorageDashboard(rememberStoragePresentation(source.value), onRefresh = {}, onBack = {})
            }
        }
        compose.onNodeWithTag("storage-pie").assertExists()
        compose.runOnIdle { source.value = second }
        compose.onNodeWithText("Offline").assertExists()
        compose.onNodeWithTag("storage-pie").assertDoesNotExist()
    }

    @Test
    fun `website row opens the canonical HAPI site`() {
        var target: String? = null
        val handler = object : UriHandler {
            override fun openUri(uri: String) { target = uri }
        }
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                CompositionLocalProvider(LocalUriHandler provides handler) { SettingsWebsiteRow() }
            }
        }
        compose.onNodeWithText("Website").assertExists()
        compose.onNodeWithText("hapi.run").assertExists()
        compose.onNodeWithTag("settings-about-website").performClick()
        compose.runOnIdle { assertEquals("https://hapi.run", target) }
    }

    // ------------------------------------------- the chart's a11y (P6w C) --

    /** 8 bytes: 5 + 2 + 1 — `62.5%`, `25%`, `12.5%`. */
    private val eightBytes = SqliteStorageUsageResponse("/db.sqlite", 5L, 2L, 1L, 8L)

    private fun showChart() {
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                StorageUsageCard(eightBytes)
            }
        }
    }

    @Test
    fun `the donut says what it is and every slice once`() {
        showChart()
        // One node: the title, then each slice by name and share (web `<title>` + `<desc>`).
        compose.onNodeWithTag("storage-pie").assertContentDescriptionEquals(
            "SQLite files. Database 62.5%, Write-ahead log 25%, Shared memory 12.5%",
        )
    }

    @Test
    fun `the readout in the middle is not read a second time`() {
        showChart()
        // The middle used to be three texts of its own, so a reader walking the card
        // heard the chosen slice's name, size and share twice — once in the picture,
        // once under it. Now the picture is a description only (no text of its own),
        // and the share is said exactly once, by the legend row.
        compose.onNodeWithTag("storage-pie")
            .assert(SemanticsMatcher.keyNotDefined(SemanticsProperties.Text))
        compose.onAllNodesWithText("62.5%").assertCountEquals(1)
        compose.onNodeWithTag("storage-share-database", useUnmergedTree = true).assertExists()
    }

    @Test
    fun `the legend is one group of choices and says which one is chosen`() {
        showChart()
        val state = SemanticsProperties.StateDescription
        compose.onAllNodes(SemanticsMatcher.keyIsDefined(SemanticsProperties.SelectableGroup), useUnmergedTree = true)
            .assertCountEquals(1)
        compose.onNodeWithTag("storage-legend-database")
            .assert(SemanticsMatcher.expectValue(state, "Selected"))
        compose.onNodeWithTag("storage-legend-wal")
            .assert(SemanticsMatcher.expectValue(state, "Not selected"))
        // Picking another row moves the state with the choice.
        compose.onNodeWithTag("storage-legend-wal").performClick()
        compose.onNodeWithTag("storage-legend-wal").assert(SemanticsMatcher.expectValue(state, "Selected"))
        compose.onNodeWithTag("storage-legend-database").assert(SemanticsMatcher.expectValue(state, "Not selected"))
        // The chart's description is the whole picture, not the chosen slice.
        compose.onNodeWithTag("storage-pie").assertContentDescriptionEquals(
            "SQLite files. Database 62.5%, Write-ahead log 25%, Shared memory 12.5%",
        )
    }
}
