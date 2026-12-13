package app.hapi.companion.feature.files

import android.app.Application
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.ui.test.assertCountEquals
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.junit4.createEmptyComposeRule
import androidx.compose.ui.test.longClick
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performTouchInput
import androidx.test.core.app.ActivityScenario
import app.hapi.companion.R
import app.hapi.companion.ui.theme.HapiTheme
import app.hapi.protocol.wire.FileReadResponse
import app.hapi.protocol.wire.FileSearchResponse
import app.hapi.protocol.wire.GitCommandResponse
import app.hapi.protocol.wire.ListDirectoryResponse
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import org.junit.Assert.assertEquals
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/**
 * The long-press file-action menu is keyed by row identity, not path: a file
 * that is partially staged appears in both the staged and unstaged sections of
 * the Changes tab, and long-pressing one of the two rows must expand exactly
 * one menu (the pressed row's), never two.
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35], application = Application::class, qualifiers = "en-w412dp-h915dp-xxhdpi")
@GraphicsMode(GraphicsMode.Mode.NATIVE)
class FilesMenuIdentityTest {

    @get:Rule
    val compose = createEmptyComposeRule()

    private class StatusGateway(private val porcelain: String, private val numstat: String) : FilesGateway {
        override suspend fun gitStatus(sessionId: String): GitCommandResponse =
            GitCommandResponse(success = true, stdout = porcelain)

        override suspend fun gitDiffNumstat(sessionId: String, staged: Boolean): GitCommandResponse =
            GitCommandResponse(success = true, stdout = numstat)

        override suspend fun gitDiffFile(sessionId: String, path: String, staged: Boolean?): GitCommandResponse =
            GitCommandResponse(success = true, stdout = "")

        override suspend fun readFile(sessionId: String, path: String): FileReadResponse =
            FileReadResponse(success = true, content = "")

        override suspend fun searchFiles(sessionId: String, query: String, limit: Int): FileSearchResponse =
            FileSearchResponse(success = true, files = emptyList())

        override suspend fun listDirectory(sessionId: String, path: String?): ListDirectoryResponse =
            ListDirectoryResponse(success = true, entries = emptyList())
    }

    @Test
    fun partiallyStagedFileLongPressExpandsExactlyOneMenu() {
        // `both.txt` is modified in the index AND the worktree, so it lands in
        // both sections of the Changes tab.
        val porcelain = listOf(
            "# branch.head main",
            "1 MM N... 100644 100644 100644 eeeeeeee ffffffff both.txt",
        ).joinToString("\n")
        val numstat = "1\t0\tboth.txt"
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
        val viewModel = FilesViewModel(sessionId = "s1", gateway = StatusGateway(porcelain, numstat), scope = scope)

        ActivityScenario.launch(ComponentActivity::class.java).use { scenario ->
            scenario.onActivity { activity ->
                activity.setContent { HapiTheme { FilesScreen(viewModel = viewModel, onBack = {}, onOpenFile = { _, _ -> }) } }
            }
            try {
                compose.waitUntil(5_000) { viewModel.changes.value.status != null }
                compose.waitForIdle()

                fun string(id: Int): String {
                    var value = ""
                    scenario.onActivity { value = it.getString(id) }
                    return value
                }

                val rows = compose.onAllNodesWithText("both.txt")
                assertEquals("both.txt is listed once per section", 2, rows.fetchSemanticsNodes().size)

                // Long-press the staged (first) occurrence.
                rows[0].performTouchInput { longClick() }
                compose.waitForIdle()

                val menuTitle = string(R.string.files_menu_title)
                val copyPath = string(R.string.files_menu_copy_path)
                // Exactly one menu — the one anchored to the pressed row.
                compose.onAllNodesWithText(menuTitle).assertCountEquals(1)
                compose.onNodeWithText(copyPath).assertIsDisplayed()

                // Dismiss, then long-press the other occurrence: the single
                // menu moves there rather than a second one opening.
                compose.onNodeWithText(copyPath).performClick()
                compose.waitForIdle()
                compose.onAllNodesWithText(menuTitle).assertCountEquals(0)
                rows[1].performTouchInput { longClick() }
                compose.waitForIdle()
                compose.onAllNodesWithText(menuTitle).assertCountEquals(1)
            } finally {
                scope.cancel()
            }
        }
    }
}
