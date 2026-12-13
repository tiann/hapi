package app.hapi.companion.feature.chat

import androidx.activity.ComponentActivity
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.mutableStateOf
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.semantics.getOrNull
import androidx.compose.ui.test.SemanticsMatcher
import androidx.compose.ui.test.ComposeTimeoutException
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.onRoot
import androidx.compose.ui.test.printToString
import androidx.compose.ui.test.performClick
import app.hapi.companion.R
import app.hapi.companion.ui.components.IMAGE_VIEWER_METADATA_TAG
import app.hapi.companion.ui.markdown.Markdown
import app.hapi.companion.ui.markdown.MarkdownGalleryQueries
import app.hapi.companion.ui.theme.HapiTheme
import java.util.concurrent.atomic.AtomicInteger
import org.junit.Assert.assertEquals
import org.junit.Rule
import org.junit.Test

class MarkdownGalleryLifecycleTest {
    @get:Rule val compose = createAndroidComposeRule<ComponentActivity>()

    @Test fun plainColdRowHasNoMediaWorkAndWorkspaceGalleryOpensOnlyOnTap() {
        val reads = AtomicInteger()
        MarkdownGalleryQueries.reset()
        val markdown = mutableStateOf("A readable message without media")
        val media = ChatMedia(
            imageLoader = null,
            generatedImageUrl = { null },
            readWorkspaceImageContent = { path ->
                check(path == "shots/test.png") { path }
                reads.incrementAndGet()
                CHECKERBOARD_PNG
            },
        )
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                CompositionLocalProvider(LocalChatMedia provides media) { Markdown(markdown.value) }
            }
        }
        compose.onNodeWithText("A readable message without media").assertExists()
        assertEquals(0, reads.get())
        compose.runOnIdle { markdown.value = "![Preview fixture](shots/test.png)" }
        val label = compose.activity.getString(R.string.chat_markdown_image_open)
        val image = SemanticsMatcher("opened by the loaded bitmap action") {
            it.config.getOrNull(SemanticsActions.OnClick)?.label == label
        }
        try {
            compose.waitUntil(10_000) { compose.onAllNodes(image, useUnmergedTree = true).fetchSemanticsNodes().isNotEmpty() }
        } catch (failure: ComposeTimeoutException) {
            throw AssertionError("Workspace reads=${reads.get()}; ${compose.onRoot(useUnmergedTree = true).printToString()}", failure)
        }
        // One read for the inline image, no viewer-side work before the tap.
        compose.onNodeWithTag(IMAGE_VIEWER_METADATA_TAG, useUnmergedTree = true).assertDoesNotExist()
        assertEquals(1, reads.get())
        assertEquals(0L, MarkdownGalleryQueries.total())
        compose.onNode(image, useUnmergedTree = true).performClick()
        compose.onNodeWithTag(IMAGE_VIEWER_METADATA_TAG, useUnmergedTree = true).assertExists()
        assertEquals(1L, MarkdownGalleryQueries.total())
        assertEquals("Reuse the tapped image bytes rather than reading the same file again", 1, reads.get())
        compose.onNodeWithContentDescription(compose.activity.getString(R.string.files_image_viewer_close)).performClick()
        compose.onNodeWithTag(IMAGE_VIEWER_METADATA_TAG, useUnmergedTree = true).assertDoesNotExist()
    }

    companion object {
        private const val CHECKERBOARD_PNG = "iVBORw0KGgoAAAANSUhEUgAAACAAAAAYCAIAAAAUMWhjAAAANklEQVR4nGP4digMK1Ip2IgVkaqeYdSCUQuGgAXUMgiX+lELRi0YChZQyyBc6kctGLVgCFgAAEYG/L2nRBIBAAAAAElFTkSuQmCC"
    }
}
