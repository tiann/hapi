package app.hapi.companion.feature.share

import android.app.Application
import androidx.compose.runtime.mutableStateOf
import androidx.compose.ui.test.assertIsEnabled
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import app.hapi.companion.ui.theme.HapiTheme
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull
import org.junit.Rule
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "en-rUS-w412dp-h900dp", application = Application::class)
class ShareNewSessionActionTest {
    @get:Rule val compose = createComposeRule()

    @Test
    fun `new session passes only batch ID and never marks a target before creation`() {
        val file = SharedFile(id = "file", sourceUri = "content://example/file", filename = "file.txt")
        val initial = PendingShare("batch-A", 0L, "Text to share", listOf(file))
        val batch = mutableStateOf(initial)
        val busy = mutableStateOf(false)
        val opened = mutableListOf<String>()
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                ShareNewSessionAction(batch.value, busy.value, opened::add)
            }
        }
        val action = compose.onNodeWithTag("share-new-session")
        compose.onNodeWithText("+ New session").assertExists()
        action.assertIsNotEnabled()
        compose.runOnIdle { batch.value = initial.copy(files = listOf(file.copy(status = SharedFileStatus.Ready))) }
        action.assertIsEnabled().performClick()
        compose.runOnIdle {
            assertEquals(listOf("batch-A"), opened)
            assertNull(batch.value.target)
            busy.value = true
        }
        action.assertIsNotEnabled()
        compose.runOnIdle {
            busy.value = false
            batch.value = batch.value.copy(target = ShareTarget("https://hub.example", "session"))
        }
        action.assertIsNotEnabled()
    }
}
