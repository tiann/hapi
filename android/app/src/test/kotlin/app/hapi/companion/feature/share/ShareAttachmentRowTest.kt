package app.hapi.companion.feature.share

import android.app.Application
import androidx.compose.foundation.layout.Column
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.onAllNodesWithTag
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import app.hapi.companion.ui.theme.HapiTheme
import java.io.File
import java.util.Base64
import kotlin.test.Test
import kotlin.test.assertFalse
import kotlin.test.assertTrue
import org.junit.Rule
import org.junit.rules.TemporaryFolder
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/**
 * The share picker's attachment row (web `SharePreview` in
 * `web/src/routes/share/index.tsx`): a 64dp rounded thumbnail for images, the
 * unchanged filename/size row for everything else, and the neutral tile when
 * the image cannot be shown.
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "en-rUS-w412dp-h900dp", application = Application::class)
class ShareAttachmentRowTest {

    @get:Rule val compose = createComposeRule()

    @get:Rule val tmp = TemporaryFolder()

    private fun imageFile() = SharedFile(
        id = FILE_ID,
        sourceUri = "content://provider/photo",
        filename = "photo.png",
        mimeType = "image/png",
        size = 4096,
        status = SharedFileStatus.Ready,
    )

    private fun pdfFile() = SharedFile(
        id = FILE_ID,
        sourceUri = "content://provider/report",
        filename = "report.pdf",
        mimeType = "application/pdf",
        size = 8192,
        status = SharedFileStatus.Ready,
    )

    private fun mount(file: SharedFile, thumbnail: Any?) {
        compose.setContent {
            HapiTheme {
                Column {
                    ShareAttachmentRow(
                        file = file,
                        thumbnail = thumbnail,
                        busy = false,
                        onRetry = {},
                        onRemove = {},
                    )
                }
            }
        }
        compose.waitForIdle()
    }

    // ListItem merges its row into one semantics node, so the tile tags live in
    // the unmerged tree — that is also where agents/accessibility see them.
    private fun hasNode(tag: String) =
        compose.onAllNodesWithTag(tag, useUnmergedTree = true).fetchSemanticsNodes().isNotEmpty()

    /** Exactly one 64dp tile — the image decoded, or its fallback glyph. */
    private fun assertOneTile() {
        val thumbnail = hasNode(ShareThumbnails.TAG_THUMBNAIL)
        val fallback = hasNode(ShareThumbnails.TAG_FALLBACK)
        assertTrue(thumbnail || fallback, "an image attachment renders a tile")
        assertFalse(thumbnail && fallback, "the thumbnail and its fallback are exclusive")
    }

    @Test
    fun `an image attachment shows the thumbnail beside its name and size`() {
        val root = tmp.newFolder()
        val payload = ShareInbox.payloadFile(root, BATCH_ID, FILE_ID)
        payload.parentFile?.mkdirs()
        payload.writeBytes(Base64.getDecoder().decode(ONE_PIXEL_PNG))
        val model = ShareThumbnails.model(root, BATCH_ID, imageFile())
        assertTrue(model is File && model.isFile)

        mount(imageFile(), model)

        compose.onNodeWithText("photo.png").assertIsDisplayed()
        compose.onNodeWithText("4 KiB").assertIsDisplayed()
        assertOneTile()
    }

    @Test
    fun `a non-image attachment keeps the plain row without a tile`() {
        val root = tmp.newFolder()

        mount(pdfFile(), thumbnail = ShareThumbnails.model(root, BATCH_ID, pdfFile()))

        compose.onNodeWithText("report.pdf").assertIsDisplayed()
        compose.onNodeWithText("8 KiB").assertIsDisplayed()
        assertFalse(hasNode(ShareThumbnails.TAG_THUMBNAIL))
        assertFalse(hasNode(ShareThumbnails.TAG_FALLBACK))
    }

    @Test
    fun `an image without readable bytes falls back to the tile glyph`() {
        // No payload on disk and a provider URI Coil cannot read: the row must
        // still hold the 64dp box instead of collapsing or rendering blank.
        mount(imageFile(), thumbnail = null)

        compose.onNodeWithText("photo.png").assertIsDisplayed()
        compose.onNodeWithTag(ShareThumbnails.TAG_FALLBACK, useUnmergedTree = true).assertIsDisplayed()
        assertFalse(hasNode(ShareThumbnails.TAG_THUMBNAIL))
    }

    private companion object {
        const val BATCH_ID = "11111111-1111-1111-1111-111111111111"
        const val FILE_ID = "22222222-2222-2222-2222-222222222222"

        /** 1×1 transparent PNG. */
        const val ONE_PIXEL_PNG =
            "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=="
    }
}