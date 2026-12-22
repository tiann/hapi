package app.hapi.companion.ui.components

import android.content.Intent
import android.net.Uri
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlinx.coroutines.runBlocking
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config

/** How a shared text leaves the app: inline while Binder can carry it, as a file beyond that. */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class TextShareIntentTest {
    private val context get() = RuntimeEnvironment.getApplication()

    @Test fun aShortTextTravelsInsideTheIntent() = runBlocking<Unit> {
        val intent = textShareIntent(context, "the answer")
        assertEquals(Intent.ACTION_SEND, intent.action)
        assertEquals("text/plain", intent.type)
        assertEquals("the answer", intent.getStringExtra(Intent.EXTRA_TEXT))
        assertNull(intent.getParcelableExtra<Uri>(Intent.EXTRA_STREAM))
    }

    @Test fun aTextTooLargeForBinderTravelsAsAFile() = runBlocking<Unit> {
        // One character past the limit already goes as a file.
        val text = "x".repeat(CLIPBOARD_TEXT_LIMIT + 1)
        val intent = textShareIntent(context, text)
        assertNull(intent.getStringExtra(Intent.EXTRA_TEXT), "oversized text must not ride in EXTRA_TEXT")
        val uri = assertNotNull(intent.getParcelableExtra<Uri>(Intent.EXTRA_STREAM))
        assertEquals(uri, intent.clipData?.getItemAt(0)?.uri)
        assertTrue(intent.flags and Intent.FLAG_GRANT_READ_URI_PERMISSION != 0)
        val carried = context.contentResolver.openInputStream(uri)!!.bufferedReader().use { it.readText() }
        assertEquals(text, carried)
    }

    @Test fun theLastInlineTextIsExactlyAtTheLimit() = runBlocking<Unit> {
        val atLimit = textShareIntent(context, "y".repeat(CLIPBOARD_TEXT_LIMIT))
        assertEquals(CLIPBOARD_TEXT_LIMIT, atLimit.getStringExtra(Intent.EXTRA_TEXT)!!.length)
        assertNull(atLimit.getParcelableExtra<Uri>(Intent.EXTRA_STREAM))
    }
}
