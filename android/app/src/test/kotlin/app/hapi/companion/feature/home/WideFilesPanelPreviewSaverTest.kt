package app.hapi.companion.feature.home

import androidx.compose.foundation.clickable
import androidx.compose.material3.Surface
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.SaverScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.test.junit4.StateRestorationTester
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import app.hapi.companion.ui.components.Text
import app.hapi.companion.ui.theme.HapiTheme
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull
import org.junit.Rule
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/**
 * The wide workspace's third column keeps the file it has open across a
 * recreation (web: the file *is* the route — `files` ⇄ `file` inside one
 * `<aside>` — so there is nothing to save there). [WideFilesPanelPreviewSaver]
 * is what `widePreview` is remembered with, `staged` being tri-state: the
 * column must land on the same side of the diff it was showing.
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "en")
class WideFilesPanelPreviewSaverTest {
    @get:Rule val compose = createComposeRule()

    private val saverScope = SaverScope { true }

    /** What the saver keeps of a value; null means "nothing kept", which the framework treats as no file. */
    private fun save(preview: WideFilesPanelPreview?): List<String>? =
        with(WideFilesPanelPreviewSaver) { saverScope.save(preview) } as List<String>?

    private fun restore(saved: List<String>): WideFilesPanelPreview? =
        WideFilesPanelPreviewSaver.restore(saved)

    @Test
    fun `the triple round-trips, staged side and all`() {
        for (staged in listOf<Boolean?>(null, true, false)) {
            val preview = WideFilesPanelPreview("session-1", "src/main/App.kt", staged)
            assertEquals(preview, restore(checkNotNull(save(preview))))
        }
    }

    @Test
    fun `no file keeps nothing instead of a preview of nothing`() {
        // A `listSaver` turns an empty list into null: nothing is written, so the
        // column comes back on its browser — the state's own default.
        assertNull(save(null))
        assertNull(restore(emptyList()))
    }

    @Test
    fun `a truncated save restores to no file rather than half a preview`() {
        assertNull(restore(listOf("session-1", "path")))
    }

    @Test
    fun `rememberSaveable with the saver brings the open file back`() {
        val restoration = StateRestorationTester(compose)
        val preview = WideFilesPanelPreview("session-1", "src/main/App.kt", staged = true)
        restoration.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                var state by rememberSaveable(stateSaver = WideFilesPanelPreviewSaver) {
                    mutableStateOf<WideFilesPanelPreview?>(null)
                }
                Surface {
                    // The column's browser; a tap opens a file in the same column.
                    Text(
                        text = state?.path ?: "browser",
                        modifier = Modifier
                            .testTag("column")
                            .clickable { state = preview },
                    )
                }
            }
        }
        compose.onNodeWithTag("column").performClick()
        compose.onNodeWithText("src/main/App.kt").assertExists()

        restoration.emulateSavedInstanceStateRestore()

        // After the recreation the column still shows the file, not its browser.
        compose.onNodeWithText("src/main/App.kt").assertExists()
        compose.onNodeWithText("browser").assertDoesNotExist()
    }
}
