package app.hapi.companion.ui.components

import android.app.Application
import android.content.Context
import android.graphics.Bitmap
import android.graphics.drawable.BitmapDrawable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsEnabled
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.click
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performTouchInput
import androidx.test.core.app.ApplicationProvider
import app.hapi.companion.R
import app.hapi.companion.ui.theme.HapiTheme
import coil.ImageLoader
import coil.decode.DataSource
import coil.fetch.DrawableResult
import coil.fetch.Fetcher
import coil.key.Keyer
import coil.request.ImageRequest
import coil.request.Options
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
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

    @Test
    fun `cached coil image preserves intrinsic hit-testing and uses updated onDismiss`() {
        val model = Any()
        val cachedBitmap = Bitmap.createBitmap(400, 100, Bitmap.Config.ARGB_8888)
        val loader = ImageLoader.Builder(context)
            .dispatcher(Dispatchers.Main.immediate)
            .components {
                add(Keyer<Any> { data, _ -> if (data === model) "test-cached-wide" else null })
                add(Fetcher.Factory<Any> { data, _: Options, _ ->
                    if (data !== model) return@Factory null
                    Fetcher {
                        DrawableResult(
                            drawable = BitmapDrawable(context.resources, cachedBitmap),
                            isSampled = false,
                            dataSource = DataSource.MEMORY_CACHE,
                        )
                    }
                })
            }
            .build()
        // Pre-warm Coil's memory cache so AsyncImagePainter resolves synchronously
        // during composition/onRemembered, mirroring tapping an already-loaded thumbnail.
        runBlocking {
            loader.execute(ImageRequest.Builder(context).data(model).build())
        }
        var dismissTarget by mutableStateOf("initial")
        val dismissedBy = mutableListOf<String>()
        val images = listOf(
            ZoomableImage(ZoomableImageContent.Loaded(model, loader), "wide.png"),
        )
        try {
            compose.setContent {
                HapiTheme {
                    val label = dismissTarget
                    ZoomableImageViewerDialog(
                        images = images,
                        onDismiss = { dismissedBy += label },
                    )
                }
            }
            compose.waitForIdle()

            // Recompose with a fresh onDismiss closure capturing updated state.
            dismissTarget = "updated"
            compose.waitForIdle()

            // Tapping the center of the fitted 4:1 image must NOT dismiss.
            // Pre-fix: LaunchedEffect(current) wiped intrinsic back to null after
            // Coil resolved the memory cache, turning image taps into backdrop closes.
            compose.onNodeWithTag("zoomable-canvas").performTouchInput {
                click(center)
            }
            compose.waitForIdle()
            assertTrue("tap on image center must not dismiss", dismissedBy.isEmpty())

            // Dragging away from the backdrop and back to start must NOT dismiss.
            compose.onNodeWithTag("zoomable-canvas").performTouchInput {
                val backdropPoint = Offset(center.x, top + 8f)
                down(backdropPoint)
                advanceEventTime(20)
                moveTo(Offset(center.x, top + 120f))
                advanceEventTime(20)
                moveTo(backdropPoint)
                advanceEventTime(20)
                up()
            }
            compose.waitForIdle()
            assertTrue("drag away and back from backdrop must not dismiss", dismissedBy.isEmpty())

            // Clean backdrop tap invokes the latest onDismiss callback.
            compose.onNodeWithTag("zoomable-canvas").performTouchInput {
                click(Offset(center.x, top + 8f))
            }
            compose.waitForIdle()
            assertEquals(listOf("updated"), dismissedBy)
            assertFalse("stale callback must not fire", "initial" in dismissedBy)
        } finally {
            loader.shutdown()
        }
    }
}
