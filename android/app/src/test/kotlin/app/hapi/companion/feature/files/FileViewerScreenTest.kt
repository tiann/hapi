package app.hapi.companion.feature.files

import android.app.Application
import android.content.ClipboardManager
import android.content.Context
import android.net.Uri
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.runtime.mutableStateOf
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.test.assertTextEquals
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.test.core.app.ApplicationProvider
import app.hapi.companion.ui.components.Text
import app.hapi.companion.ui.theme.HapiTheme
import coil.ImageLoader
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue
import org.junit.Rule
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "en-rUS-w412dp-h900dp", application = Application::class)
class FileViewerScreenTest {
    @get:Rule val compose = createComposeRule()

    @Test
    fun `file and markdown preview both copy all eighty-one lines including final newline`() {
        val source = (1..81).joinToString(separator = "\n", postfix = "\n") { "Line $it 内容" }
        val preview = mutableStateOf(false)
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                FileTextContent(FileContentUiState.Text(source, "md", isMarkdown = true), "readme.md", preview.value, htmlPreview = false)
            }
        }
        val clipboard = checkNotNull(ApplicationProvider.getApplicationContext<Context>().getSystemService(ClipboardManager::class.java))
        compose.onNodeWithContentDescription("Copy file content").performClick()
        compose.runOnIdle {
            assertEquals(source, clipboard.primaryClip?.getItemAt(0)?.text?.toString())
            clipboard.clearPrimaryClip()
            preview.value = true
        }
        compose.onNodeWithContentDescription("Copy file content").performClick()
        compose.runOnIdle { assertEquals(source, clipboard.primaryClip?.getItemAt(0)?.text?.toString()) }
    }

    @Test
    fun `file copy limit follows decoded UTF-8 and hides action on large source`() {
        val boundary = "界".repeat(333_333) + "x"
        assertTrue(isCopyableFileText(boundary))
        assertFalse(isCopyableFileText("$boundary!"))
        assertFalse(isCopyableFileText(""))
        val oversized = ("界".repeat(50) + "\n").repeat(7_000)
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                FileTextContent(FileContentUiState.Text(oversized, "txt", isMarkdown = false), "large.txt", false, false)
            }
        }
        compose.onNodeWithTag("file-content-header").assertExists()
        compose.onNodeWithTag("file-copy-content").assertDoesNotExist()
        compose.onNodeWithContentDescription("Enable word wrap").assertExists()
    }

    @Test
    fun `diff error remains expandable when file body is present`() {
        val detail = "reason ".repeat(35) + "end of reason"
        val error = "Diff unavailable: $detail"
        val source = "A file with no usable Git diff."
        val imageLoader = ImageLoader.Builder(ApplicationProvider.getApplicationContext()).build()
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                FileViewerBody(
                    FileViewerUiState(
                        path = "readme.md", fileName = "readme.md", mode = ViewerMode.FILE, staged = false,
                        diff = DiffUiState.Failed(detail), content = FileContentUiState.Text(source, "md", isMarkdown = true),
                    ),
                    imageLoader,
                )
            }
        }
        val warning = compose.onNodeWithTag("file-diff-error")
        warning.assertTextEquals(error.take(160).trimEnd() + "…")
        compose.onNodeWithText(source).assertExists()
        warning.performClick().assertTextEquals(error)
        warning.performClick().assertTextEquals(error.take(160).trimEnd() + "…")
    }

    @Test
    fun `missing path keeps a usable back action`() {
        var backs = 0
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) { MissingFileViewerScreen(onBack = { backs++ }) }
        }
        compose.onNodeWithText("No file path provided.").assertExists()
        compose.onNodeWithContentDescription("Back").performClick()
        compose.runOnIdle { assertEquals(1, backs) }
    }

    @Test
    fun `HTML actions wait for constrained resource preparation`() {
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                FileTextContent(
                    FileContentUiState.Text("<img src='picture.png'>", "html", isMarkdown = false, isHtml = true),
                    "index.html", markdownPreview = false, htmlPreview = true,
                    htmlDocument = FileViewerViewModel.HtmlPreviewUiState.Loading,
                )
            }
        }
        compose.onNodeWithText("Loading file…").assertExists()
        compose.onNodeWithText("Fullscreen").assertDoesNotExist()
        compose.onNodeWithText("Open in new window").assertDoesNotExist()
    }

    @Test
    fun `workspace loader accepts only its synthetic URI and preserves escaped source`() {
        val source = "../图%20像.png"
        val uri = Uri.Builder().scheme("hapi-file-preview").authority("workspace").appendQueryParameter("src", source).build()
        assertEquals(source, workspacePreviewImageSource(uri))
        assertNull(workspacePreviewImageSource(Uri.parse("https://elsewhere.example/image.png")))
        assertNull(workspacePreviewImageSource(Uri.parse("hapi-file-preview://another/some-image?src=image.png")))
    }

    @Test
    fun `fullscreen and new window each open a native isolated preview surface`() {
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                HtmlFilePreview("<h1>Doc</h1>", "index.html", Modifier.fillMaxSize()) { text, modifier ->
                    Text(text, modifier.testTag("preview-document"))
                }
            }
        }
        compose.onNodeWithText("Fullscreen").performClick()
        compose.onNodeWithTag("file-html-fullscreen").assertExists()
        compose.onNodeWithTag("file-html-close").performClick()
        compose.onNodeWithTag("file-html-fullscreen").assertDoesNotExist()
        compose.onNodeWithText("Open in new window").performClick()
        compose.onNodeWithTag("file-html-window").assertExists()
        compose.onNodeWithText("index.html").assertExists()
        compose.onNodeWithTag("file-html-close").performClick()
        compose.onNodeWithTag("file-html-window").assertDoesNotExist()
    }

    @Test
    fun `a remembered file opens at the line it was left on`() {
        // Web `preserves the file preview scroll position across route remounts`:
        // the source is virtualized in 80-line chunks, so chunk 6 is far below
        // the fold once the saved position is applied.
        val imageLoader = ImageLoader.Builder(ApplicationProvider.getApplicationContext()).build()
        val source = (1..800).joinToString("\n") { "line $it" }
        val memory = FileViewerScrollMemory()
        val key = memory.key("sess-1", "src/big.kt", staged = false)
        memory.write(key, FileViewerScrollPosition(index = 6, offset = 0))
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                FileViewerBody(
                    FileViewerUiState(
                        path = "src/big.kt",
                        fileName = "big.kt",
                        mode = ViewerMode.FILE,
                        staged = false,
                        content = FileContentUiState.Text(source, "kt", isMarkdown = false),
                    ),
                    imageLoader,
                    scrollKey = key,
                    scrollMemory = memory,
                )
            }
        }
        // The header row lives at the top of the list: off screen, never composed.
        compose.onNodeWithTag("file-content-header").assertDoesNotExist()
        compose.runOnIdle { assertEquals(6, memory.read(key)?.index) }
    }

    @Test
    fun `a file with nothing remembered starts at the top`() {
        val imageLoader = ImageLoader.Builder(ApplicationProvider.getApplicationContext()).build()
        val source = (1..800).joinToString("\n") { "line $it" }
        val memory = FileViewerScrollMemory()
        val key = memory.key("sess-1", "src/big.kt", staged = false)
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                FileViewerBody(
                    FileViewerUiState(
                        path = "src/big.kt",
                        fileName = "big.kt",
                        mode = ViewerMode.FILE,
                        staged = false,
                        content = FileContentUiState.Text(source, "kt", isMarkdown = false),
                    ),
                    imageLoader,
                    scrollKey = key,
                    scrollMemory = memory,
                )
            }
        }
        compose.onNodeWithTag("file-content-header").assertExists()
        compose.runOnIdle { assertEquals(0, memory.read(key)?.index) }
    }
}
