package app.hapi.companion.feature.share

import java.io.ByteArrayInputStream
import java.io.File
import java.io.InputStream
import kotlin.test.Test
import kotlin.test.assertContentEquals
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertIs
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.runTest
import org.junit.Rule
import org.junit.rules.TemporaryFolder

/**
 * Thumbnail model resolution for the share picker (web `SharePreview`): images
 * get a Coil model, everything else keeps the plain row. The inbox's copied
 * payload is preferred because it is the durable byte source the chat uploads.
 */
class ShareThumbnailsTest {

    @get:Rule val tmp = TemporaryFolder()

    private class Reader(private val mime: String) : ShareFileReader {
        override fun details(uri: String, mimeTypeHint: String?): ShareFileDetails =
            ShareFileDetails("photo.png", mime, size = 4)
        override fun open(uri: String): InputStream = ByteArrayInputStream(byteArrayOf(1, 2, 3, 4))
    }

    private fun file(id: String = FILE_ID, mime: String = "image/png") = SharedFile(
        id = id,
        sourceUri = "content://provider/photo",
        filename = "photo.png",
        mimeType = mime,
        size = 4,
        status = SharedFileStatus.Ready,
    )

    @Test
    fun `image mime detection follows the web prefix check`() {
        assertTrue(ShareThumbnails.isImage(file(mime = "image/png")))
        assertTrue(ShareThumbnails.isImage(file(mime = "image/heic")))
        assertFalse(ShareThumbnails.isImage(file(mime = "application/pdf")))
        assertFalse(ShareThumbnails.isImage(file(mime = "application/octet-stream")))
    }

    @Test
    fun `non-images resolve no model so the row keeps its plain layout`() {
        val root = tmp.newFolder()
        assertNull(ShareThumbnails.model(root, BATCH_ID, file(mime = "application/pdf")))
        assertNull(ShareThumbnails.model(root, BATCH_ID, file(mime = "text/plain")))
        // Even a payload sitting on disk is not a thumbnail for a non-image.
        ShareInbox.payloadFile(root, BATCH_ID, FILE_ID).parentFile?.mkdirs()
        ShareInbox.payloadFile(root, BATCH_ID, FILE_ID).writeBytes(byteArrayOf(1))
        assertNull(ShareThumbnails.model(root, BATCH_ID, file(mime = "application/zip")))
    }

    @Test
    fun `the copied payload wins once it exists`() {
        val root = tmp.newFolder()
        val payload = ShareInbox.payloadFile(root, BATCH_ID, FILE_ID)
        payload.parentFile?.mkdirs()
        payload.writeBytes(byteArrayOf(9, 8, 7))

        assertEquals(payload, ShareThumbnails.model(root, BATCH_ID, file()))
    }

    @Test
    fun `a still-copying image offers the provider uri instead`() {
        val root = tmp.newFolder()
        // No payload yet (copy in flight or failed): Coil may still reach the
        // grant, and an unreadable URI lands on the fallback tile.
        assertEquals("content://provider/photo", ShareThumbnails.model(root, BATCH_ID, file()))
    }

    @Test
    fun `the thumbnail path matches the inbox's own payload layout`() = runTest {
        val root = tmp.newFolder()
        val reader = Reader("image/png")
        val inbox = ShareInbox(root, reader, backgroundScope, StandardTestDispatcher(testScheduler))
        val batchId = inbox.receive(SharedInput("", listOf("content://provider/photo")))
        testScheduler.runCurrent()
        val shared = inbox.batches.value.single().files.single()

        // Same file the inbox would hand to the uploader — the thumbnail reads
        // the bytes that will actually be sent.
        assertEquals(inbox.file(batchId, shared.id), ShareInbox.payloadFile(root, batchId, shared.id))
        assertContentEquals(byteArrayOf(1, 2, 3, 4), inbox.file(batchId, shared.id).readBytes())
        val model = ShareThumbnails.model(root, batchId, shared)
        assertIs<File>(model)
        assertContentEquals(byteArrayOf(1, 2, 3, 4), model.readBytes())

        inbox.discard(batchId)
        assertFalse(inbox.file(batchId, shared.id).exists())
        // Discarded payload: the resolver falls back to the provider URI.
        assertEquals("content://provider/photo", ShareThumbnails.model(root, batchId, shared))
    }

    private companion object {
        const val BATCH_ID = "11111111-1111-1111-1111-111111111111"
        const val FILE_ID = "22222222-2222-2222-2222-222222222222"
    }
}