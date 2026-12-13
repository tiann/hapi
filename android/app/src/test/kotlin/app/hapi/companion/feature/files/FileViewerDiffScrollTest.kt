package app.hapi.companion.feature.files

import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithText
import androidx.test.core.app.ApplicationProvider
import app.hapi.companion.ui.theme.HapiTheme
import app.hapi.protocol.git.DiffFile
import app.hapi.protocol.git.UnifiedDiffParser
import coil.ImageLoader
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNotNull
import org.junit.Rule
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/**
 * The diff body's own place (web `file.tsx` restores its scroller once the diff
 * has parsed; here the diff is a virtualized list of its own, so it keeps one
 * entry per file side — `hapi-file-scroll-<session>:<path>:<side>:diff`):
 * restored only when the diff is ready, and recorded from then on. The source
 * view's entry is its own and is not written while the diff is up.
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "w412dp-h900dp")
class FileViewerDiffScrollTest {

    @get:Rule
    val compose = createComposeRule()

    private val imageLoader by lazy { ImageLoader.Builder(ApplicationProvider.getApplicationContext()).build() }

    private fun diff(lineCount: Int): List<DiffFile> = UnifiedDiffParser.parse(
        buildString {
            appendLine("diff --git a/src/Main.kt b/src/Main.kt")
            appendLine("index 1111111..2222222 100644")
            appendLine("--- a/src/Main.kt")
            appendLine("+++ b/src/Main.kt")
            appendLine("@@ -0,0 +1,$lineCount @@")
            for (index in 0 until lineCount) appendLine("+line $index")
        },
    )

    private fun diffState(diff: DiffUiState) = FileViewerUiState(
        path = "src/Main.kt",
        fileName = "Main.kt",
        mode = ViewerMode.DIFF,
        staged = false,
        diff = diff,
        content = FileContentUiState.Text("line 0\n", "kt", isMarkdown = false),
    )

    @Test
    fun `the diff opens where it was left once it has parsed`() {
        val memory = FileViewerScrollMemory()
        val scrollKey = memory.key("sess-1", "src/Main.kt", staged = false)
        val stored = FileViewerScrollPosition(index = 150, offset = 0)
        memory.write(memory.diffKey("sess-1", "src/Main.kt", staged = false), stored)

        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                FileViewerBody(
                    state = diffState(DiffUiState.Ready(diff(300))),
                    imageLoader = imageLoader,
                    scrollKey = scrollKey,
                    scrollMemory = memory,
                )
            }
        }
        compose.waitForIdle()

        // The header is the list's first row: 150 rows in, it is out of sight.
        compose.onNodeWithText("src/Main.kt").assertDoesNotExist()
        compose.onNodeWithText("line 160", substring = true).assertIsDisplayed()
        // The place was recorded from where the list landed, not from the top.
        assertEquals(150, memory.read(memory.diffKey("sess-1", "src/Main.kt", staged = false))?.index)
    }

    @Test
    fun `nothing is restored or recorded until the diff has arrived`() {
        val memory = FileViewerScrollMemory()
        val scrollKey = memory.key("sess-1", "src/Main.kt", staged = false)
        memory.write(memory.diffKey("sess-1", "src/Main.kt", staged = false), FileViewerScrollPosition(150, 0))

        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                FileViewerBody(
                    state = diffState(DiffUiState.Loading),
                    imageLoader = imageLoader,
                    scrollKey = scrollKey,
                    scrollMemory = memory,
                )
            }
        }
        compose.waitForIdle()

        // Still loading: the stored place waits, untouched.
        assertEquals(150, memory.read(memory.diffKey("sess-1", "src/Main.kt", staged = false))?.index)
        compose.onNodeWithText("line 160", substring = true).assertDoesNotExist()
    }

    @Test
    fun `the source view keeps its own entry beside the diff's`() {
        val memory = FileViewerScrollMemory()
        val scrollKey = memory.key("sess-1", "src/Main.kt", staged = false)
        memory.write(scrollKey, FileViewerScrollPosition(index = 7, offset = 3))

        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                FileViewerBody(
                    state = diffState(DiffUiState.Ready(diff(40))),
                    imageLoader = imageLoader,
                    scrollKey = scrollKey,
                    scrollMemory = memory,
                )
            }
        }
        compose.waitForIdle()

        // Diff mode leaves the source view's place alone; the diff writes its own.
        assertEquals(FileViewerScrollPosition(7, 3), memory.read(scrollKey))
        assertNotNull(memory.read(memory.diffKey("sess-1", "src/Main.kt", staged = false)))
    }
}
