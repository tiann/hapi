package app.hapi.companion.di

import android.app.Application
import coil.ImageLoader
import coil.decode.GifDecoder
import coil.decode.ImageDecoderDecoder
import coil.decode.SvgDecoder
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

/**
 * P6w B — GIF and animated WebP on the app's two Coil loaders.
 *
 * The hub's loader and the files viewer's own one used to register `SvgDecoder`
 * and nothing else, so a GIF (or an animated WebP) decoded as its first frame:
 * the web's `<img>` animates it, the app froze it. Coil's animated decoders are
 * now registered on both — `ImageDecoderDecoder` (the `ImageDecoder`-backed one,
 * GIF + animated WebP, API 28 and up) and `GifDecoder` (the `Movie`-backed one)
 * under it, because 26 and 27 have no `ImageDecoder` at all.
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35], application = Application::class)
class AnimatedImagesTest {

    @Test
    fun `image decoder needs API 28`() {
        assertFalse(AnimatedImages.usesImageDecoder(26))
        assertFalse(AnimatedImages.usesImageDecoder(27))
        assertTrue(AnimatedImages.usesImageDecoder(28))
        assertTrue(AnimatedImages.usesImageDecoder(36))
        assertEquals(28, AnimatedImages.IMAGE_DECODER_API)
    }

    @Test
    fun `26 and 27 fall back to the movie based gif decoder`() {
        assertTrue(AnimatedImages.decoderFactory(26) is GifDecoder.Factory)
        assertTrue(AnimatedImages.decoderFactory(27) is GifDecoder.Factory)
    }

    @Test
    fun `28 and up use the animated image decoder, which animates webp too`() {
        assertTrue(AnimatedImages.decoderFactory(28) is ImageDecoderDecoder.Factory)
        assertTrue(AnimatedImages.decoderFactory(35) is ImageDecoderDecoder.Factory)
    }

    @Test
    fun `the running build picks one of the two`() {
        val factory = AnimatedImages.decoderFactory()
        assertTrue(factory is ImageDecoderDecoder.Factory || factory is GifDecoder.Factory)
    }

    @Test
    fun `the loader registers the animated decoder next to the svg one`() {
        // The wiring HubGraph does, minus the authed client: a decoder for animations
        // and a decoder for documents, both asked before BitmapFactory gets a turn.
        val loader: ImageLoader = ImageLoader.Builder(org.robolectric.RuntimeEnvironment.getApplication())
            .components {
                add(SvgDecoder.Factory())
                add(AnimatedImages.decoderFactory())
            }
            .build()
        try {
            val factories = loader.components.decoderFactories
            assertTrue(factories.any { it is SvgDecoder.Factory }, "factories=$factories")
            assertTrue(
                factories.any { it is ImageDecoderDecoder.Factory || it is GifDecoder.Factory },
                "factories=$factories",
            )
        } finally {
            loader.shutdown()
        }
    }
}
