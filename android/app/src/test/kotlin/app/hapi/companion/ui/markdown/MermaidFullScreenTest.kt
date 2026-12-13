package app.hapi.companion.ui.markdown

import android.graphics.Color as AndroidColor
import android.webkit.WebView
import androidx.compose.ui.graphics.asAndroidBitmap
import androidx.test.core.app.ApplicationProvider
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/**
 * P6t E — a rendered diagram opens full screen: the tap is offered only once
 * the document has reported its picture, and the capture handed to the zoomable
 * viewer is drawn at twice the diagram's laid-out size.
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35])
class MermaidFullScreenTest {

    @Test
    fun `a rendered diagram is the only one that opens full screen`() {
        assertTrue(mermaidFullScreenAvailable(MermaidRenderState.Rendered))
        assertFalse(mermaidFullScreenAvailable(MermaidRenderState.Loading))
        assertFalse(mermaidFullScreenAvailable(MermaidRenderState.Error("Parse error")))
    }

    @Test
    fun `the capture is twice the laid-out diagram`() {
        assertEquals(800 to 1200, mermaidCaptureSize(widthPx = 400, heightPx = 600))
        assertEquals(2, MERMAID_CAPTURE_SCALE)
        // A caller may ask for another scale; the diagram's own size is the input.
        assertEquals(1200 to 1800, mermaidCaptureSize(widthPx = 400, heightPx = 600, scale = 3))
    }

    @Test
    fun `a diagram with no laid-out area cannot be captured`() {
        assertNull(mermaidCaptureSize(widthPx = 0, heightPx = 600))
        assertNull(mermaidCaptureSize(widthPx = 400, heightPx = 0))
        assertNull(mermaidCaptureSize(widthPx = -1, heightPx = 600))
        assertNull(mermaidCaptureSize(widthPx = 400, heightPx = 600, scale = 0))
    }

    @Test
    fun `the bitmap is drawn at the capture size on the diagram's own ground`() {
        val view = WebView(ApplicationProvider.getApplicationContext())
        val bitmap = captureMermaidBitmap(
            view = view,
            widthPx = 120,
            heightPx = 80,
            background = AndroidColor.WHITE,
        )
        assertNotNull(bitmap)
        assertEquals(240, bitmap.width)
        assertEquals(160, bitmap.height)
        // The document is transparent: the ground the viewer shows is the card's.
        assertEquals(AndroidColor.WHITE, bitmap.asAndroidBitmap().getPixel(0, 0))
        view.destroy()
    }

    @Test
    fun `an empty view yields no bitmap rather than a broken one`() {
        val view = WebView(ApplicationProvider.getApplicationContext())
        assertNull(
            captureMermaidBitmap(view = view, widthPx = 0, heightPx = 0, background = AndroidColor.WHITE),
        )
        view.destroy()
    }
}
