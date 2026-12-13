package app.hapi.companion.feature.chat.share

import android.app.Application
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.net.Uri
import androidx.test.core.app.ApplicationProvider
import app.hapi.companion.feature.files.CreateDocumentNamed
import java.io.ByteArrayOutputStream
import kotlin.test.Test
import kotlin.test.assertContentEquals
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue
import kotlinx.coroutines.runBlocking
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config

/**
 * P6h — the shared turn's two escapes beside the system share panel, which the
 * web offers as `copyImageBlob` and `downloadBlob` (`ShareTurnDialog.tsx`).
 *
 * Android has no clipboard image bytes: the card is copied as a uri clip
 * ([ClipboardManager] + [android.content.ClipData.newUri]) pointing at the
 * attachment FileProvider. Saving is the Storage Access Framework's: the
 * picker returns a uri and [app.hapi.companion.feature.files.FileDownloads]
 * writes the PNG bytes to it, so a refused stream is the dialog's failure line
 * rather than a crash.
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35], application = Application::class)
class ShareTurnCardActionsTest {

    private val context = ApplicationProvider.getApplicationContext<Context>()

    private val cardUri: Uri = Uri.parse("content://run.hapi.companion.attachments/share_images/card.png")

    private fun clipboard(): ClipboardManager = context.getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager

    @Test
    fun `copying the card puts an image uri clip on the clipboard`() {
        assertTrue(ShareTurnCardActions.copyImage(context, cardUri, "Shared turn"))

        val clip = checkNotNull(clipboard().primaryClip) { "the card is on the clipboard" }
        assertEquals(1, clip.itemCount)
        assertEquals(cardUri, clip.getItemAt(0).uri)
        assertEquals("Shared turn", clip.description.label?.toString())
    }

    @Test
    fun `copying the code puts its source on the clipboard`() {
        // E: the preview's code action copies the block's own text, not the picture.
        assertTrue(ShareTurnCardActions.copyText(context, "val answer = 42", "Shared turn"))

        val clip = checkNotNull(clipboard().primaryClip) { "the code is on the clipboard" }
        assertEquals(1, clip.itemCount)
        assertEquals("val answer = 42", clip.getItemAt(0).text)
        assertEquals("Shared turn", clip.description.label?.toString())
    }

    @Test
    fun `empty code is not copied`() {
        assertFalse(ShareTurnCardActions.copyText(context, "", "Shared turn"))
    }

    @Test
    fun `the provider the card is served from is the attachment one`() {
        assertEquals("run.hapi.companion.attachments", ShareTurnCardActions.providerAuthority(context))
    }

    @Test
    fun `saving asks the system create-document picker for a png`() {
        // What the dialog hands `rememberLauncherForActivityResult`: the SAF contract, opened as
        // `image/png` under the same name the card file carries.
        val intent = CreateDocumentNamed().createIntent(context, "image/png" to "HAPI-Release notes-20261210103045.png")

        assertEquals(Intent.ACTION_CREATE_DOCUMENT, intent.action)
        assertEquals("image/png", intent.type)
        assertEquals("HAPI-Release notes-20261210103045.png", intent.getStringExtra(Intent.EXTRA_TITLE))
    }

    @Test
    fun `saving writes the card's bytes to the uri the picker returned`() = runBlocking {
        val written = ByteArrayOutputStream()
        shadowOf(context.contentResolver).registerOutputStream(cardUri, written)

        val ok = ShareTurnCardActions.savePng(context, cardUri, PNG_BYTES)

        assertTrue(ok, "a stream was there to write to")
        assertContentEquals(PNG_BYTES, written.toByteArray())
    }

    @Test
    fun `a refused stream is a failed save, not a crash`() = runBlocking {
        // Nothing registered for this uri: the resolver has no stream to hand over.
        val refused = Uri.parse("content://run.hapi.companion.attachments/share_images/missing.png")

        assertFalse(ShareTurnCardActions.savePng(context, refused, PNG_BYTES))
    }

    @Test
    fun `the saved bytes are the prepared PNG file`() = runBlocking {
        val png = java.io.File.createTempFile("card", ".png").apply { writeBytes(PNG_BYTES) }

        assertContentEquals(PNG_BYTES, ShareTurnCardActions.cardBytes(png))
        assertEquals(null, ShareTurnCardActions.cardBytes(java.io.File(png.parentFile, "gone.png")), "an unreadable file has no bytes")
    }

    private companion object {
        /** A PNG signature with four bytes after it: what the dialog writes with `ShareCardBitmap.writePng`. */
        val PNG_BYTES = byteArrayOf(
            0x89.toByte(), 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A,
            0x00, 0x00, 0x00, 0x0D,
        )
    }
}
