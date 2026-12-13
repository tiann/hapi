package app.hapi.companion.feature.files

import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyListState
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performScrollToIndex
import app.hapi.companion.ui.components.Text
import app.hapi.companion.ui.theme.HapiTheme
import kotlin.test.Test
import kotlin.test.assertEquals
import org.junit.Rule
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/**
 * The files page's lists across a remount — the wide workspace's third column
 * swaps the browser for a file viewer and back, which rebuilds every
 * `rememberLazyListState` — and the web's `hapi-dir-scroll-*` entry on both
 * sides of that swap: a list opens where it was left and records every stop.
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "w412dp-h900dp-xxhdpi")
class FilesListScrollRestoreTest {

    @get:Rule
    val compose = createComposeRule()

    @Test
    fun `a list opens where it was left and records every stop`() {
        val memory = FilesListScrollMemory()
        val keys = FilesListScrollKeys(memory, hubUrl = "https://hub.example:8443", sessionId = "sess-1")
        val browseKey = keys.key(FilesTab.DIRECTORIES)
        memory.write(browseKey, FileViewerScrollPosition(index = 120, offset = 0))

        var state: LazyListState? = null
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                val listState = rememberFilesListState(keys, browseKey)
                state = listState
                LazyColumn(state = listState, modifier = Modifier.fillMaxSize().testTag("rows")) {
                    items(300) { index -> Text("row $index") }
                }
            }
        }
        compose.waitForIdle()

        // The remount lands on the entry, not at the top.
        assertEquals(120, state?.firstVisibleItemIndex)
        compose.onNodeWithText("row 120").assertIsDisplayed()
        compose.onNodeWithText("row 0").assertDoesNotExist()

        // And where the reader stops next is remembered where it happened.
        compose.onNodeWithTag("rows").performScrollToIndex(200)
        compose.waitForIdle()
        assertEquals(200, memory.read(browseKey)?.index)
    }

    @Test
    fun `a page that keeps no places starts at the top`() {
        var state: LazyListState? = null
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                val listState = rememberFilesListState(keys = null, key = null)
                state = listState
                LazyColumn(state = listState, modifier = Modifier.fillMaxSize().testTag("rows")) {
                    items(300) { index -> Text("row $index") }
                }
            }
        }
        compose.waitForIdle()
        assertEquals(0, state?.firstVisibleItemIndex)
        compose.onNodeWithText("row 0").assertIsDisplayed()
    }
}
