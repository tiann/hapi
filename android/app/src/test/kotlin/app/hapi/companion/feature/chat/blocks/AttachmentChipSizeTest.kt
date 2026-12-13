package app.hapi.companion.feature.chat.blocks

import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.material3.Surface
import androidx.compose.ui.Modifier
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onAllNodesWithTag
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import app.hapi.companion.ui.theme.HapiTheme
import app.hapi.protocol.chat.ChatAttachment
import app.hapi.protocol.chat.UserTextBlock
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull
import kotlin.test.assertTrue
import org.junit.Rule
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/**
 * The message list's attachment chip says how big the file is, under its
 * filename (web `MessageAttachments.tsx`'s `formatFileSize`): whole bytes
 * below 1 KiB, one decimal of KiB and MiB above — the same three steps for an
 * image chip and for a plain file. A size that cannot be read is not
 * displayed at all, rather than a made-up "0 B".
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "en-rUS-w412dp-h915dp-xxhdpi")
class AttachmentChipSizeTest {
    @get:Rule
    val compose = createComposeRule()

    @Test
    fun `bytes below one KiB are whole bytes`() {
        assertEquals("0 B", formatAttachmentSize(0.0))
        assertEquals("1 B", formatAttachmentSize(1.0))
        assertEquals("999 B", formatAttachmentSize(999.0))
        assertEquals("1023 B", formatAttachmentSize(1023.0))
    }

    @Test
    fun `KiB keeps one decimal`() {
        assertEquals("1.0 KB", formatAttachmentSize(1024.0))
        assertEquals("1.5 KB", formatAttachmentSize(1536.0))
        assertEquals("100.0 KB", formatAttachmentSize(102_400.0))
        assertEquals("1024.0 KB", formatAttachmentSize(1024.0 * 1024 - 1))
    }

    @Test
    fun `MiB keeps one decimal and does not run on to GiB`() {
        assertEquals("1.0 MB", formatAttachmentSize(1024.0 * 1024))
        assertEquals("2.5 MB", formatAttachmentSize(2.5 * 1024 * 1024))
        assertEquals("2048.0 MB", formatAttachmentSize(2048.0 * 1024 * 1024))
    }

    @Test
    fun `an unreadable size says nothing`() {
        assertNull(formatAttachmentSize(null))
        assertNull(formatAttachmentSize(Double.NaN))
        assertNull(formatAttachmentSize(Double.POSITIVE_INFINITY))
        assertNull(formatAttachmentSize(-1.0))
    }

    @Test
    fun `the chip shows the size under the filename for a plain file`() {
        assertChip("build-log.txt", "text/plain", 12.0 * 1024, "12.0 KB")
    }

    @Test
    fun `an image without a preview falls back to the same chip and its size`() {
        // No `previewUrl` and no `hasPreview`: the chip is the image's whole row.
        assertChip("shot.png", "image/png", 2.5 * 1024 * 1024, "2.5 MB")
    }

    @Test
    fun `an unreadable size leaves the chip a filename alone`() {
        mount(bubble("trace.bin", "application/octet-stream", Double.NaN))
        compose.onNodeWithText("trace.bin").assertIsDisplayed()
        assertTrue(
            compose.onAllNodesWithTag("chat-attachment-size").fetchSemanticsNodes().isEmpty(),
            "an unreadable size must not draw a line",
        )
    }

    private fun assertChip(filename: String, mimeType: String, size: Double, expected: String) {
        mount(bubble(filename, mimeType, size))
        compose.onNodeWithText(filename).assertIsDisplayed()
        compose.onNodeWithTag("chat-attachment-size").assertIsDisplayed()
        compose.onNodeWithText(expected).assertIsDisplayed()
    }

    private fun mount(block: UserTextBlock) = compose.setContent {
        HapiTheme {
            Surface(Modifier.fillMaxSize()) { UserTextBlockView(block) }
        }
    }

    private fun bubble(filename: String, mimeType: String, size: Double) = UserTextBlock(
        id = "m-1",
        localId = "local-1",
        createdAt = 0,
        invokedAt = null,
        text = "here it is",
        attachments = listOf(
            ChatAttachment(
                id = "att-1",
                filename = filename,
                mimeType = mimeType,
                size = size,
                path = "/uploads/$filename",
            ),
        ),
        status = null,
        originalText = null,
        meta = null,
    )
}
