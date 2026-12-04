package app.hapi.companion.ui.components

import android.app.Application
import android.content.Context
import android.graphics.Bitmap
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsEnabled
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.test.core.app.ApplicationProvider
import app.hapi.companion.R
import app.hapi.companion.ui.theme.HapiTheme
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/**
 * The viewer documents multi-image galleries with paging, so a caller may
 * recompose with a different list while it is open. One that shrinks below
 * the page on screen must not crash the composition and must land on a page
 * that still exists (independent review: `images[index]` was clamped only on
 * first composition).
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35], application = Application::class, qualifiers = "en-w412dp-h915dp-xxhdpi")
@GraphicsMode(GraphicsMode.Mode.NATIVE)
class ZoomableImageViewerGalleryTest {

    @get:Rule
    val compose = createComposeRule()

    private val context: Context = ApplicationProvider.getApplicationContext()

    private fun image(name: String): ZoomableImage {
        val bitmap = Bitmap.createBitmap(200, 200, Bitmap.Config.ARGB_8888)
        return ZoomableImage(ZoomableImageContent.Decoded(bitmap.asImageBitmap()), name)
    }

    private fun nextLabel() = context.getString(R.string.files_image_viewer_next)
    private fun previousLabel() = context.getString(R.string.files_image_viewer_previous)

    @Test
    fun `a gallery that shrinks to one image below the current page shows it without crashing`() {
        var images by mutableStateOf(listOf(image("alpha.png"), image("beta.png")))
        compose.setContent {
            HapiTheme {
                ZoomableImageViewerDialog(images = images, onDismiss = {})
            }
        }
        compose.onNodeWithContentDescription(nextLabel()).performClick()
        compose.onNodeWithText("2 / 2").assertIsDisplayed()
        compose.onNodeWithText("beta.png").assertIsDisplayed()

        // The caller recomposes with one entry while page 2 is on screen.
        // Pre-fix: IndexOutOfBoundsException: Index: 1, Size: 1 in composition.
        images = images.take(1)
        compose.waitForIdle()

        // The remaining image shows, and — as for any single-image gallery —
        // the paging chrome is gone while Close stays.
        compose.onNodeWithText("alpha.png").assertIsDisplayed()
        compose.onNodeWithText("1 / 1").assertDoesNotExist()
        compose.onNodeWithContentDescription(previousLabel()).assertDoesNotExist()
        compose.onNodeWithContentDescription(context.getString(R.string.files_image_viewer_close))
            .assertIsDisplayed()
    }

    @Test
    fun `a gallery that shrinks but still pages clamps to its new last page`() {
        var images by mutableStateOf(listOf(image("a.png"), image("b.png"), image("c.png")))
        compose.setContent {
            HapiTheme {
                ZoomableImageViewerDialog(images = images, onDismiss = {})
            }
        }
        repeat(2) { compose.onNodeWithContentDescription(nextLabel()).performClick() }
        compose.onNodeWithText("3 / 3").assertIsDisplayed()
        compose.onNodeWithText("c.png").assertIsDisplayed()

        // Page 3 goes away while it is on screen: the viewer lands on the new
        // last page, and the counter and paging buttons agree with it.
        images = images.take(2)
        compose.waitForIdle()

        compose.onNodeWithText("2 / 2").assertIsDisplayed()
        compose.onNodeWithText("b.png").assertIsDisplayed()
        compose.onNodeWithContentDescription(previousLabel()).assertIsEnabled()
        compose.onNodeWithContentDescription(nextLabel()).assertIsNotEnabled()
    }
}
