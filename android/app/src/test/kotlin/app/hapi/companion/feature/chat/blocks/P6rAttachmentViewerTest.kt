package app.hapi.companion.feature.chat.blocks

import app.hapi.protocol.chat.ChatAttachment
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

/**
 * P6r F — a tapped picture opens the message's gallery, not itself: the viewer
 * pages through every image the message carries, opening on the one tapped
 * (web `MessageAttachments`' shared gallery). A message whose images the page
 * left out — a lazy preview that has not landed — falls back to the single
 * picture, because the rest of the list has no bytes to show.
 */
class P6rAttachmentViewerTest {

    private fun image(id: String, previewUrl: String? = "data:image/png;base64,AAAA", mime: String = "image/png") =
        ChatAttachment(
            id = id,
            filename = "$id.png",
            mimeType = mime,
            size = 12.0,
            path = "/uploads/$id.png",
            previewUrl = previewUrl,
            hasPreview = previewUrl == null,
        )

    @Test
    fun `the gallery is the message's images in the order the bubble shows them`() {
        val attachments = listOf(image("a"), image("b"), image("c"))
        val viewer = messageImageViewer(attachments, "b")!!
        assertEquals(listOf("a", "b", "c"), viewer.attachments.map { it.id })
        assertEquals(1, viewer.index)
        assertTrue(viewer.complete)
    }

    @Test
    fun `a file beside the pictures is not a page of the gallery`() {
        val files = ChatAttachment(
            id = "notes", filename = "notes.txt", mimeType = "text/plain", size = 3.0, path = "/uploads/notes.txt",
        )
        val viewer = messageImageViewer(listOf(image("a"), files, image("b")), "b")!!
        assertEquals(listOf("a", "b"), viewer.attachments.map { it.id })
        assertEquals(1, viewer.index)
        // Nothing of this message is an image: there is no gallery to open.
        assertNull(messageImageViewer(listOf(files), "notes"))
        assertNull(messageImageViewer(null, "a"))
    }

    @Test
    fun `an image the page left out makes the gallery incomplete`() {
        // `b` rides along lazily (`hasPreview`, no inline bytes yet).
        val viewer = messageImageViewer(listOf(image("a"), image("b", previewUrl = null)), "a")!!
        assertFalse(viewer.complete, "the viewer falls back to the one picture it was opened on")
        assertEquals(0, viewer.index)
    }

    @Test
    fun `a tapped image that is not in the message opens nothing of ours`() {
        assertNull(messageImageViewer(listOf(image("a")), "elsewhere"))
    }
}
